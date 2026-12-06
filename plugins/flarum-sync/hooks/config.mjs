import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export const configPath = resolve(process.env.CODEX_FLARUM_CONFIG ??
  join(homedir(), '.codex-flarum-sync', 'config.json'));

export function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function directory(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) {
    throw new Error('Configure absolute paths under projects.');
  }
  const realPath = realpathSync(path);
  if (!statSync(realPath).isDirectory()) throw new Error('A project path is not a directory.');
  return realPath;
}

export function readConfig() {
  let raw;
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf8').replace(/^\uFEFF/u, ''));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('The local configuration is unreadable or invalid JSON.');
  }
  if (raw?.enabled !== true) return null;

  let url;
  try {
    url = new URL(raw.forumUrl);
  } catch {
    throw new Error('Configure a valid forumUrl.');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTPS forum URL without credentials, query, or fragment.');
  }
  url.pathname = url.pathname.replace(/\/+$/u, '') + '/';

  const isId = (value) => typeof value === 'string' && /^[1-9]\d*$/u.test(value);
  if (!Array.isArray(raw.tagIds) || !raw.tagIds.length || !raw.tagIds.every(isId)) {
    throw new Error('Configure at least one numeric Flarum tag ID as a string.');
  }
  const tagIds = [...new Set(raw.tagIds)].sort();
  const userId = raw.flarumUserId ?? null;
  if (userId !== null && !isId(userId)) throw new Error('flarumUserId must be a numeric string or null.');
  if (!Array.isArray(raw.projects) || !raw.projects.length) {
    throw new Error('Configure at least one allowed project directory.');
  }
  return {
    url,
    userId,
    tagIds,
    projects: raw.projects.map(directory),
    includeUserPrompt: raw.includeUserPrompt === true,
    // Work queued for an old forum or set of tags must never be sent to the new target.
    destination: digest([url.href, tagIds, userId]),
  };
}

export function isAllowedProject(cwd, projects) {
  let actual;
  try {
    actual = directory(cwd);
  } catch {
    return false;
  }
  return projects.some((project) => {
    const path = relative(project, actual);
    return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
  });
}
