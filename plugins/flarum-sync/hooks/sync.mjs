import { Buffer } from 'node:buffer';
import { digest, isAllowedProject, readConfig } from './config.mjs';
import { publishTurn, readToken } from './flarum.mjs';
import { currentPrompt, renderTurn } from './message.mjs';

const INPUT_LIMIT = 8 * 1024 * 1024;

async function readHookEvent() {
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > INPUT_LIMIT) throw new Error('The Codex Stop payload exceeds 8 MiB.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/u, ''));
  } catch {
    throw new Error('The Codex Stop payload is invalid JSON.');
  }
}

async function deliver(outbox, config, session, limit) {
  const token = readToken();
  let delivered = 0;
  while (delivered < limit) {
    const turn = outbox.claim(session);
    if (!turn) break;
    let id;
    try {
      id = await publishTurn(turn, config, token);
    } catch (error) {
      outbox.markFailure(turn, error);
      throw error;
    }
    // A local write failure after success keeps the reservation for reconciliation.
    outbox.markSent(turn, id);
    delivered += 1;
  }
  return delivered;
}

async function withOutbox(config, run) {
  const { Outbox } = await import('./outbox.mjs');
  const outbox = new Outbox(config.destination);
  try {
    return await run(outbox);
  } finally {
    outbox.close();
  }
}

async function runHook() {
  const config = readConfig();
  if (!config) return {};
  const event = await readHookEvent();
  if (event?.hook_event_name !== 'Stop' || !isAllowedProject(event.cwd, config.projects)) return {};
  const reply = event.last_assistant_message;
  if (typeof reply !== 'string' || !reply.trim()) return {};
  if (typeof event.session_id !== 'string' || !event.session_id ||
      typeof event.turn_id !== 'string' || !event.turn_id) {
    throw new Error('The Stop payload lacks a stable session ID or turn ID.');
  }
  const prompt = config.includeUserPrompt ? await currentPrompt(event.transcript_path, event.turn_id) : null;
  const session = digest(event.session_id).slice(0, 20);
  const marker = digest([event.session_id, event.turn_id]).slice(0, 24);
  await withOutbox(config, async (outbox) => {
    outbox.enqueue(session, marker, renderTurn(marker, reply, prompt));
    // Bound hook latency while making room for a previously rejected delivery.
    await deliver(outbox, config, session, 2);
  });
  return {};
}

async function runCommand(args) {
  const [command, marker, resolution] = args;
  const config = readConfig();
  if (!config) throw new Error('Turn on enabled in the local configuration first.');
  await withOutbox(config, async (outbox) => {
    if (command === 'status' && args.length === 1) {
      process.stdout.write(`${JSON.stringify(outbox.pending(), null, 2)}\n`);
    } else if (command === 'flush' && args.length === 1) {
      const count = await deliver(outbox, config, null, Number.POSITIVE_INFINITY);
      process.stdout.write(`Delivered ${count} queued turn(s).\n`);
    } else if (command === 'reconcile' && args.length === 3 && /^[a-f0-9]{24}$/u.test(marker) &&
        (resolution === 'retry' || /^[1-9]\d*$/u.test(resolution))) {
      outbox.reconcile(marker, resolution);
      process.stdout.write('Delivery state updated.\n');
    } else {
      throw new Error('Usage: sync.mjs status | flush | reconcile <marker> <discussion-id|retry>');
    }
  });
}

function operatorMessage(error) {
  // System errors may include paths. Return a generic signal for those and
  // only print messages that this plugin authored, never raw inputs or HTTP bodies.
  if (error.constructor === Error && !error.code) return error.message;
  return 'A local or runtime error interrupted the hook. Check configuration, Node.js, and the outbox.';
}

const args = process.argv.slice(2);
if (args.length) {
  try {
    await runCommand(args);
  } catch (error) {
    process.stderr.write(`Flarum Sync: ${operatorMessage(error)}\n`);
    process.exitCode = 1;
  }
} else {
  let output;
  try {
    output = await runHook();
  } catch (error) {
    output = { systemMessage: `Flarum Sync: ${operatorMessage(error)}` };
  }
  // Stop consumes JSON. Warnings are advisory and never ask Codex to continue.
  process.stdout.write(`${JSON.stringify(output)}\n`);
}
