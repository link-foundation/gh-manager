import { it } from 'test-anywhere';
import assert from 'node:assert/strict';
import { createRestClient } from '../src/github/rest.js';
import { ProtectionApi } from '../src/protection/api.js';
import { createProtectionManager } from '../src/protection/manager.js';
import { protectionApi, repository } from './fixtures/protection-api.js';

it('distinguishes upgrade, denial, throttling and outages on organization discovery and write', async () => {
  for (const method of ['GET', 'POST']) {
    for (const [status, message, code] of [
      [403, 'Upgrade to GitHub Team', 1],
      [422, 'Upgrade to GitHub Team', 1],
      [403, 'Resource not accessible', 3],
      [403, 'API rate limit exceeded', 1],
      [429, 'Too many requests', 1],
      [503, 'Service unavailable', 1],
    ]) {
      const api = protectionApi({
        reject: (call) =>
          call.path === '/orgs/acme/rulesets' && call.method === method
            ? { status, message }
            : null,
      });
      const result = await createProtectionManager(api).protect(
        { org: 'acme' },
        {
          organizationOnly: code === 3,
          confirm: () => true,
        }
      );
      assert.equal(result.organization.exitCode, code);
      assert.equal(
        result.organization.reason.includes('admin:org'),
        code === 3
      );
      assert.equal(
        !!result.organization.rateLimited,
        status === 429 || message.includes('rate')
      );
      assert.equal(
        api.calls.some((call) => call.path.startsWith('/repos/')),
        false
      );
    }
  }
});

it('aborts stalled transport and body reads even with uncooperative adapters', async () => {
  for (const body of [true, false]) {
    let signal;
    const rest = createRestClient({
      token: 'fake',
      fetch: (_url, request) => {
        signal = request.signal;
        const stall = () => new Promise(() => {});
        return body ? { ok: true, json: stall } : stall();
      },
    });
    const api = new ProtectionApi({ rest, requestTimeout: 20 });
    await assert.rejects(api.send('/repos/acme/one'), /Timed out/);
    assert.equal(signal.aborted, true);
  }
});

it('bounds a stalled effective read even for single-read verification', async () => {
  const api = protectionApi();
  const send = api.rest.send;
  api.rest.send = (path, options) =>
    path.includes('/rules/branches/')
      ? new Promise(() => {})
      : send(path, options);
  const result = await createProtectionManager({
    ...api,
    verificationTimeout: 0,
  }).protect({ repo: { owner: 'acme', name: 'one' } }, { defaultBranch: true });
  assert.equal(result.repositories[0].exitCode, 6);
  assert.equal(
    api.calls.filter(
      (call) => call.method === 'POST' && call.path !== '/graphql'
    ).length,
    1
  );
});

it('stops a cancelled bulk operation before a second write', async () => {
  const controller = new AbortController();
  const api = protectionApi({
    repositories: [repository('one'), repository('two')],
    reject({ method }) {
      if (method === 'POST') {
        controller.abort();
      }
    },
  });
  const manager = createProtectionManager({
    ...api,
    signal: controller.signal,
  });
  const result = await manager.protect(
    { org: 'acme' },
    { perRepository: true, confirm: () => true }
  );
  assert.equal(result.repositories[0].rulesetWrite.outcome, 'unknown');
  assert.equal(result.repositories[1].action, 'skipped');
  assert.equal(api.calls.filter((call) => call.method === 'POST').length, 1);
});

it('rejects repeated full pages and conflicting IDs, allowing multiples of 100', async () => {
  for (const mode of ['repeat', 'conflict', 'valid']) {
    let page = 0;
    const rest = {
      hasToken: true,
      send() {
        page++;
        assert.ok(page <= 3);
        const offset = mode === 'repeat' ? 0 : (page - 1) * 100;
        const body = Array.from({ length: page === 3 ? 0 : 100 }, (_, i) => ({
          id: i + offset,
        }));
        if (mode === 'conflict' && page === 2) {
          body[0] = { id: 1, name: 'different' };
        }
        return { ok: true, body };
      },
    };
    const result = new ProtectionApi({ rest }).pages('/rulesets');
    if (mode === 'valid') {
      assert.equal((await result).length, 200);
      assert.equal(page, 3);
    } else {
      await assert.rejects(result, /Repeated|Duplicate/);
      assert.equal(page, 2);
    }
  }
});
