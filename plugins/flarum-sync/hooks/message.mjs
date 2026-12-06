import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

// Match a current-turn boundary before reading a user event. Never fall back to
// the preceding turn, raw model inputs, or tool messages if the format changes.
export async function currentPrompt(path, turnId) {
  if (typeof path !== 'string' || !path) return null;
  const input = createReadStream(path, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let current = false;
  const messages = [];
  try {
    for await (const line of lines) {
      let item;
      try {
        item = JSON.parse(line);
      } catch {
        continue;
      }
      const data = item?.payload;
      if (item?.type === 'turn_context' ||
          (item?.type === 'event_msg' && ['task_started', 'turn_started'].includes(data?.type))) {
        if (current && typeof data?.turn_id === 'string' && data.turn_id !== turnId) break;
        if (data?.turn_id === turnId) current = true;
      }
      if (current && item?.type === 'event_msg' && data?.type === 'user_message' &&
          typeof data.message === 'string' && data.message.trim()) {
        messages.push(data.message);
      }
      if (current && item?.type === 'event_msg' && data?.turn_id === turnId &&
          ['task_complete', 'turn_complete', 'turn_aborted'].includes(data.type)) break;
    }
  } catch {
    return null;
  } finally {
    lines.close();
    input.destroy();
  }
  return messages.length ? messages.join('\n\n') : null;
}

function literalBlock(value, limit) {
  // Keep Markdown supplied by the conversation inert, including mentions,
  // inline images, and any line that might terminate our enclosing code block.
  const text = value.replace(/\r\n?/gu, '\n').replace(/^([ \t]{0,3})(`{4,})/gmu, '$1\u200b$2');
  const bytes = Buffer.from(text);
  let body = text;
  if (bytes.length > limit) {
    const suffix = '\n[Truncated by Flarum Sync]';
    let end = limit - Buffer.byteLength(suffix);
    while ((bytes[end] & 0xc0) === 0x80) end -= 1;
    body = bytes.subarray(0, end).toString('utf8') + suffix;
  }
  return `\`\`\`\`text\n${body}\n\`\`\`\``;
}

export function renderTurn(marker, answer, prompt) {
  const sections = [`**Codex turn** · \`${marker}\``];
  if (prompt) sections.push('**User**', literalBlock(prompt, 12_000));
  sections.push('**Assistant**', literalBlock(answer, prompt ? 35_000 : 47_000));
  return sections.join('\n\n');
}
