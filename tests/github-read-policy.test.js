import { describe, it } from 'test-anywhere';
import assert from 'node:assert/strict';
import { createRestClient } from '../src/github/rest.js';
import { createRunManager } from '../src/github/runs.js';

const response = (body, status = 200, headers) =>
  new globalThis.Response(body, { status, headers });
const timeout = () => {
  throw new TypeError('private transport details', {
    cause: { code: 'UND_ERR_CONNECT_TIMEOUT' },
  });
};

describe('bounded GitHub reads', () => {
  it('distinguishes invalid JSON, no content, empty writes and missing records', async () => {
    const rest = createRestClient({
      fetch: async (url) =>
        url.endsWith('/broken')
          ? response('{"secret":"private",')
          : response(null, Number(url.split('/').pop())),
    });
    for (const path of ['/broken', '/200']) {
      await assert.rejects(
        rest.request(path, { allowNotFound: true }),
        (e) =>
          e.status === 200 &&
          e.code === 'INVALID_JSON' &&
          !String(e).includes('private')
      );
    }
    for (const status of [204, 205, 404]) {
      assert.equal(
        await rest.request(`/${status}`, { allowNotFound: true }),
        null
      );
    }
    assert.equal(await rest.request('/201', { method: 'POST' }), null);
    await assert.rejects(rest.request('/404'), { status: 404 });
  });

  for (const failure of [
    timeout,
    () => response('{"status":'),
    () => response(null, 503),
  ]) {
    it('recovers a transient GET with one opt-in retry', async () => {
      let calls = 0;
      const client = createRestClient({
        readRetries: 1,
        fetch: async () =>
          ++calls === 1 ? failure() : response('{"status":"queued"}'),
      });
      assert.equal((await client.request('/run')).status, 'queued');
      assert.equal(calls, 2);
    });
  }

  it('sanitizes network failures and never retries writes or default reads', async () => {
    for (const method of ['GET', 'POST', 'PUT', 'DELETE', 'PATCH']) {
      let calls = 0;
      const client = createRestClient({
        readRetries: method === 'GET' ? undefined : 2,
        fetch: async () => {
          calls++;
          timeout();
        },
      });
      await assert.rejects(
        client.request('/run', { method }),
        (e) =>
          e.code === 'UND_ERR_CONNECT_TIMEOUT' &&
          !e.cause &&
          !String(e).includes('private')
      );
      assert.equal(calls, 1);
    }
    assert.throws(() => createRestClient({ readRetries: Infinity }));
  });

  it('does not multiply job retries, leak arbitrary codes or retry access errors', async () => {
    for (const status of [0, 401, 403, 404, 503]) {
      let calls = 0;
      const rest = createRestClient({
        readRetries: 1,
        fetch: async () => {
          calls++;
          if (!status) {
            throw new Error('private', { cause: { code: 'private' } });
          }
          return response('broken', status);
        },
      });
      await assert.rejects(
        createRunManager({ rest }).job('acme/one', 1),
        (e) => e.status === status && !JSON.stringify(e).includes('private')
      );
      assert.equal(calls, status === 503 ? 2 : 1);
    }
  });

  it('cancels pending backoff and refuses an already aborted request', async () => {
    let calls = 0;
    const controller = new AbortController();
    const rest = createRestClient({
      readRetries: 2,
      fetch: async () => {
        calls++;
        setTimeout(() => controller.abort(), 1);
        timeout();
      },
    });
    const request = () => rest.request('/run', { signal: controller.signal });
    await assert.rejects(request(), { name: 'AbortError' });
    await assert.rejects(request(), { name: 'AbortError' });
    assert.equal(calls, 1);
  });
});
