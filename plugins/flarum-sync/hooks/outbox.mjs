import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { configPath } from './config.mjs';

export class Outbox {
  constructor(destination) {
    this.destination = destination;
    const directory = dirname(configPath);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const previousMask = process.umask(0o077);
    try {
      this.db = new DatabaseSync(join(directory, 'outbox.sqlite'));
      this.db.exec(`
        PRAGMA busy_timeout = 2500;
        PRAGMA secure_delete = ON;
        CREATE TABLE IF NOT EXISTS discussions (
          destination TEXT NOT NULL,
          session TEXT NOT NULL,
          discussion_id TEXT NOT NULL,
          PRIMARY KEY (destination, session)
        );
        CREATE TABLE IF NOT EXISTS turns (
          id INTEGER PRIMARY KEY,
          destination TEXT NOT NULL,
          session TEXT NOT NULL,
          marker TEXT NOT NULL,
          content TEXT,
          status TEXT NOT NULL DEFAULT 'queued',
          updated_at INTEGER NOT NULL,
          issue TEXT,
          UNIQUE (destination, marker)
        );
        CREATE INDEX IF NOT EXISTS turns_by_session ON turns (destination, session, id);
      `);
    } catch (error) {
      this.db?.close();
      throw error;
    } finally {
      process.umask(previousMask);
    }
  }

  close() {
    this.db.close();
  }

  atomic(action) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  enqueue(session, marker, content) {
    this.db.prepare(`
      INSERT INTO turns (destination, session, marker, content, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (destination, marker) DO NOTHING
    `).run(this.destination, session, marker, content, Date.now());
  }

  claim(session) {
    return this.atomic(() => {
      // Reserve a single turn before posting. The reservation survives a crash
      // between Flarum accepting a POST and us recording its receipt.
      const candidate = this.db.prepare(`
        SELECT turn.id, turn.session, turn.content, discussion.discussion_id
        FROM turns AS turn
        LEFT JOIN discussions AS discussion USING (destination, session)
        WHERE turn.destination = ? AND turn.status = 'queued'
          AND (? IS NULL OR turn.session = ?)
          AND NOT EXISTS (
            SELECT 1 FROM turns AS earlier
            WHERE earlier.destination = turn.destination AND earlier.session = turn.session
              AND earlier.id < turn.id AND earlier.status != 'sent'
          )
        ORDER BY turn.id LIMIT 1
      `).get(this.destination, session, session);
      if (!candidate) return null;
      this.db.prepare("UPDATE turns SET status = 'sending', updated_at = ?, issue = NULL WHERE id = ?")
        .run(Date.now(), candidate.id);
      return candidate;
    });
  }

  markSent(turn, discussionId) {
    this.atomic(() => this.complete(turn, discussionId));
  }

  complete(turn, discussionId) {
    const existing = this.db.prepare('SELECT discussion_id FROM discussions WHERE destination = ? AND session = ?')
      .get(this.destination, turn.session);
    if (existing && existing.discussion_id !== discussionId) {
      throw new Error('The discussion ID differs from the existing session mapping.');
    }
    this.db.prepare('INSERT OR IGNORE INTO discussions VALUES (?, ?, ?)')
      .run(this.destination, turn.session, discussionId);
    this.db.prepare("UPDATE turns SET status = 'sent', content = NULL, updated_at = ?, issue = NULL WHERE id = ?")
      .run(Date.now(), turn.id);
  }

  markFailure(turn, error) {
    this.db.prepare('UPDATE turns SET status = ?, updated_at = ?, issue = ? WHERE id = ?')
      .run(error.rejected ? 'queued' : 'uncertain', Date.now(), error.message, turn.id);
  }

  pending() {
    return this.db.prepare(`
      SELECT marker, status, issue, updated_at, discussion_id
      FROM turns LEFT JOIN discussions USING (destination, session)
      WHERE destination = ? AND status != 'sent' ORDER BY id
    `).all(this.destination);
  }

  reconcile(marker, resolution) {
    this.atomic(() => {
      const turn = this.db.prepare(`
        SELECT id, session, status, updated_at FROM turns WHERE destination = ? AND marker = ?
      `).get(this.destination, marker);
      if (!turn || !['sending', 'uncertain'].includes(turn.status)) {
        throw new Error('There is no ambiguous delivery with that marker.');
      }
      if (turn.status === 'sending' && Date.now() - turn.updated_at < 60_000) {
        throw new Error('This delivery may still be active. Wait one minute and check Flarum.');
      }
      if (resolution === 'retry') {
        this.db.prepare("UPDATE turns SET status = 'queued', updated_at = ?, issue = NULL WHERE id = ?")
          .run(Date.now(), turn.id);
      } else {
        this.complete(turn, resolution);
      }
    });
  }
}
