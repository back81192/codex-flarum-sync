export function readToken() {
  const token = process.env.FLARUM_API_TOKEN?.trim();
  if (!token || /[\s;,\u0000-\u001f\u007f]/u.test(token)) {
    throw new Error('Set FLARUM_API_TOKEN to a Flarum REST token in the Codex process environment.');
  }
  return token;
}

function requestFor(turn, config) {
  if (turn.discussion_id) {
    return ['posts', {
      type: 'posts',
      attributes: { content: turn.content },
      relationships: { discussion: { data: { type: 'discussions', id: turn.discussion_id } } },
    }];
  }
  return ['discussions', {
    type: 'discussions',
    attributes: { title: `Codex session ${turn.session}`, content: turn.content },
    relationships: { tags: { data: config.tagIds.map((id) => ({ type: 'tags', id })) } },
  }];
}

export async function publishTurn(turn, config, token) {
  const [endpoint, data] = requestFor(turn, config);
  const author = config.userId ? `; userId=${config.userId}` : '';
  let response;
  try {
    response = await fetch(new URL(`api/${endpoint}`, config.url), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/vnd.api+json',
        Authorization: `Token ${token}${author}`,
      },
      body: JSON.stringify({ data }),
      // A redirect can go elsewhere, and a network timeout can occur after Flarum commits.
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    throw new Error('Flarum did not confirm delivery. Check the forum before retrying.');
  }
  if (!response.ok) {
    const error = new Error(`Flarum returned HTTP ${response.status}.`);
    error.rejected = [400, 401, 403, 404, 405, 413, 415, 422, 429].includes(response.status);
    throw error;
  }

  // A broken 2xx response is ambiguous, just like a timeout. Never log the response body.
  const result = await response.json().catch(() => null);
  const id = result?.data?.id;
  if (result?.data?.type !== endpoint || typeof id !== 'string' || !/^[1-9]\d*$/u.test(id)) {
    throw new Error('Flarum returned an unexpected success response. Check the forum before retrying.');
  }
  return turn.discussion_id ?? id;
}
