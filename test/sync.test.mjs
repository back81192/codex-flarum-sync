import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../plugins/flarum-sync/hooks/sync.mjs', import.meta.url));

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'flarum-sync-test-'));
  const project = join(root, 'project');
  await mkdir(project);
  const requests = [];
  const responses = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { data } = JSON.parse(Buffer.concat(chunks));
    requests.push({ url: request.url, authorization: request.headers.authorization, data });
    const status = responses.shift() ?? 201;
    response.writeHead(status, { 'Content-Type': 'application/vnd.api+json' });
    response.end(JSON.stringify({ data: { type: data.type, id: '42' } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((done) => server.close(done));
    await rm(root, { recursive: true, force: true });
  });
  const path = join(root, 'config.json');
  const config = {
    enabled: true,
    forumUrl: `http://127.0.0.1:${server.address().port}/forum`,
    projects: [project],
    tagIds: ['12'],
    flarumUserId: '3',
  };
  async function configure(overrides = {}) {
    await writeFile(path, JSON.stringify({ ...config, ...overrides }));
  }
  await configure();

  async function run(args, input = undefined) {
    const child = spawn(process.execPath, [script, ...args], {
      env: { ...process.env, CODEX_FLARUM_CONFIG: path, FLARUM_API_TOKEN: 'synthetic-token' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (data) => { stdout += data; });
    child.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
    child.stdin.on('error', (error) => { if (error.code !== 'EPIPE') throw error; });
    child.stdin.end(input);
    const [code] = await once(child, 'close');
    assert.equal(code, 0, stderr);
    return stdout.trim();
  }
  async function stop(turnId, extras = {}) {
    return JSON.parse(await run([], JSON.stringify({
      hook_event_name: 'Stop', cwd: project, session_id: 'synthetic-session',
      turn_id: turnId, last_assistant_message: `你好 ${turnId}`,
      ...extras,
    })));
  }
  return { root, requests, responses, configure, run, stop };
}

test('creates one discussion and appends a reply, with destination and turn deduplication', async (t) => {
  const { requests, stop } = await fixture(t);
  assert.deepEqual(await stop('first'), {});
  assert.deepEqual(await stop('first', { stop_hook_active: true }), {});
  assert.deepEqual(await stop('second'), {});
  assert.deepEqual(requests.map((request) => request.url), ['/forum/api/discussions', '/forum/api/posts']);
  assert.equal(requests[0].authorization, 'Token synthetic-token; userId=3');
  assert.deepEqual(requests[0].data.relationships.tags.data, [{ id: '12', type: 'tags' }]);
  assert.deepEqual(requests[1].data.relationships.discussion.data, { id: '42', type: 'discussions' });
  assert.match(requests[1].data.attributes.content, /你好 second/u);
});

test('is opt-in and ignores out-of-scope or incomplete events', async (t) => {
  const { root, requests, configure, stop } = await fixture(t);
  const similarPath = join(root, 'project-other');
  await mkdir(similarPath);
  assert.deepEqual(await stop('outside', { cwd: similarPath }), {});
  assert.deepEqual(await stop('empty', { last_assistant_message: ' ' }), {});
  assert.deepEqual(await stop('not-stop', { hook_event_name: 'SessionEnd' }), {});
  await configure({ enabled: false });
  assert.deepEqual(await stop('disabled'), {});
  assert.equal(requests.length, 0);
});

test('optionally extracts only the matching turn prompt and bounds post size', async (t) => {
  const { root, requests, configure, stop } = await fixture(t);
  const transcript = join(root, 'transcript.jsonl');
  const event = (type, fields) => ({ type: 'event_msg', payload: { type, ...fields } });
  await writeFile(transcript, [
    event('task_started', { turn_id: 'old' }),
    event('user_message', { message: 'PRIVATE OLD PROMPT' }),
    event('task_started', { turn_id: 'new' }),
    event('user_message', { message: 'Matching prompt\n````\nNext line' }),
    { type: 'response_item', payload: { type: 'function_call_output', output: 'PRIVATE TOOL RESULT' } },
    event('task_started', { turn_id: 'future' }),
    event('user_message', { message: 'PRIVATE FUTURE PROMPT' }),
  ].map((item) => JSON.stringify(item)).join('\n'));
  await configure({ includeUserPrompt: true });
  await stop('new', { transcript_path: transcript, last_assistant_message: '测试🧪'.repeat(10_000) });
  const content = requests[0].data.attributes.content;
  assert.match(content, /Matching prompt\n\u200b````/u);
  assert.doesNotMatch(content, /PRIVATE|\uFFFD/u);
  assert.match(content, /Truncated/u);
  assert.ok(Buffer.byteLength(content) < 48_000);
  await stop('unknown', { transcript_path: transcript });
  assert.doesNotMatch(requests[1].data.attributes.content, /\*\*User\*\*/u);
});

test('queues explicit rejections and requires reconciliation after an ambiguous write', async (t) => {
  const { requests, responses, run, stop } = await fixture(t);
  responses.push(429, 201, 503);
  assert.match((await stop('first')).systemMessage, /429/u);
  assert.match((await stop('second')).systemMessage, /503/u);
  await stop('third');
  assert.equal(requests.length, 3);
  const [uncertain, queued] = JSON.parse(await run(['status']));
  assert.equal(uncertain.status, 'uncertain');
  assert.equal(queued.status, 'queued');
  await run(['reconcile', uncertain.marker, '42']);
  assert.equal(await run(['flush']), 'Delivered 1 queued turn(s).');
  assert.equal(requests.length, 4);
  assert.match(requests[3].data.attributes.content, /third/u);
});

test('serializes concurrent deliveries for the same session', async (t) => {
  const { requests, run, stop } = await fixture(t);
  await Promise.all([stop('same'), stop('same'), stop('another')]);
  await run(['flush']);
  assert.deepEqual(requests.map((request) => request.url), ['/forum/api/discussions', '/forum/api/posts']);
});
