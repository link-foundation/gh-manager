import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'test-anywhere';
import { runCommand } from './fixtures/cli-runner.js';
import {
  protectionApi,
  protectionRuleset,
  repository,
} from './fixtures/protection-api.js';

const policy = 'examples/default-branch-history.json';
const org = ['--org', 'acme', '--organization-only'];
const writes = (api) =>
  api.calls.filter((call) => call.method !== 'GET' && call.path !== '/graphql');
const run = (api, ...args) =>
  runCommand(
    ['protect', '--default-branch', '--json', '--timeout', '0', ...args],
    { github: api }
  );

describe('default-branch history protection', () => {
  it('uses one organization policy for new repositories and follows renamed defaults', async () => {
    const api = protectionApi();
    const first = await runCommand(['protect', ...org, '--from', policy], {
      github: api,
    });
    expect(first.code).toBe(0);
    expect(writes(api)[0].body).toEqual(
      JSON.parse(readFileSync(policy, 'utf8'))
    );
    api.repositories[0].default_branch = 'release/main';
    api.repositories.push(repository('new'));
    const again = await run(api, ...org);
    expect(again.code).toBe(0);
    expect(writes(api).length).toBe(1);
    const entries = JSON.parse(again.output).repositories;
    expect(entries.map((item) => item.verifiedBranch)).toEqual([
      'release/main',
      'main',
    ]);
    expect(
      entries.every(
        (item) => item.ordinaryPushesAllowed && item.excludedBranchSample
      )
    ).toBe(true);
  });

  it('distinguishes plan requirements from denials at listing and write time', async () => {
    for (const method of ['GET', 'POST']) {
      for (const plan of [true, false]) {
        const api = protectionApi({
          reject: (call) =>
            call.path === '/orgs/acme/rulesets' && call.method === method
              ? {
                  status: 403,
                  message: plan ? 'Upgrade to GitHub Team' : 'Forbidden',
                }
              : null,
        });
        const result = await run(api, ...org);
        const failure = JSON.parse(result.output).organization;
        expect(result.code).toBe(plan ? 1 : 3);
        expect(failure.capability).toBe(
          plan ? 'organization-rulesets' : undefined
        );
        expect(failure.reason.includes('admin:org')).toBe(!plan);
        expect(api.calls.some((call) => call.path.startsWith('/repos/'))).toBe(
          false
        );
      }
    }
  });

  it('never creates repository copies for an organization upgrade 403 even on the legacy route', async () => {
    const api = protectionApi({
      reject: ({ path }) =>
        path.startsWith('/orgs/acme/rulesets')
          ? { status: 403, message: 'Upgrade to GitHub Team' }
          : null,
    });
    const result = await runCommand(['protect', '--org', 'acme', '--yes'], {
      github: api,
    });
    expect(result.code).toBe(1);
    expect(writes(api)).toEqual([]);
  });

  it('narrows a local all-branch policy only after showing the diff', async () => {
    const api = protectionApi({
      rulesets: { '/repos/acme/one/rulesets': [protectionRuleset()] },
    });
    const args = ['--org', 'acme', '--per-repository'];
    const preview = await run(api, ...args, '--dry-run');
    expect(writes(api).length).toBe(0);
    const entry = JSON.parse(preview.output).repositories[0];
    expect(entry.before.conditions.ref_name.include).toEqual(['~ALL']);
    expect(entry.after.conditions.ref_name.include).toEqual([
      '~DEFAULT_BRANCH',
    ]);
    const result = await run(api, ...args);
    expect(result.code).toBe(0);
    expect(result.asked[0]).toContain('~ALL');
    expect(writes(api).map((call) => call.path)).toEqual([
      '/repos/acme/one/rulesets/7',
    ]);
  });

  it('refuses wider coverage, classic fallback and unrelated restrictions', async () => {
    for (const options of [
      { leak: true },
      { unverified: true },
      {
        reject: ({ path }) =>
          path.includes('/rulesets')
            ? { status: 403, message: 'Forbidden' }
            : null,
      },
      {
        rulesets: {
          '/repos/acme/one/rulesets': [
            protectionRuleset({ rules: [{ type: 'pull_request' }] }),
          ],
        },
      },
      {
        rulesets: {
          '/repos/acme/one/rulesets': [
            protectionRuleset({ name: 'other', rules: [{ type: 'update' }] }),
          ],
        },
      },
    ]) {
      const api = protectionApi(options);
      const result = await run(api, 'acme/one');
      expect(result.code).not.toBe(0);
      expect(writes(api).some((call) => call.method === 'PUT')).toBe(false);
    }
  });
});
