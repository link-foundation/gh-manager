import { describe, expect, it } from 'test-anywhere';
import { createProtectionManager } from '../src/protection/manager.js';
import {
  protectionApi,
  protectionRuleset,
  repository,
} from './fixtures/protection-api.js';

const repo = { owner: 'acme', name: 'one' };
const check = {
  type: 'required_status_checks',
  parameters: {
    required_status_checks: [{ context: 'test', integration_id: 42 }],
    strict_required_status_checks_policy: true,
  },
};

describe('effective protection evidence', () => {
  it('rejects missing contexts, wrong apps, weaker parameters and inactive rules on the default branch', async () => {
    for (const override of [
      { required_status_checks: [] },
      { required_status_checks: [{ context: 'test', integration_id: 7 }] },
      { strict_required_status_checks_policy: false },
      { enforcement: 'evaluate' },
    ]) {
      const calls = [];
      const rest = {
        hasToken: true,
        async send(path) {
          calls.push(path);
          const body = path.includes('/rules/')
            ? [
                {
                  ...check,
                  enforcement: override.enforcement,
                  parameters: { ...check.parameters, ...override },
                },
              ]
            : [{ name: 'aaa' }, { name: 'main' }];
          return { ok: true, body };
        },
      };
      const service = createProtectionManager({ rest, verificationTimeout: 0 });
      let failure;
      try {
        await service.verifyBranch(
          { repo, repository: 'acme/one', default_branch: 'main' },
          { rules: [check] }
        );
      } catch (error) {
        failure = error;
      }
      expect(failure?.exitCode).toBe(6);
      expect(calls.length).toBe(1);
      expect(calls[0]).toContain('/rules/branches/main');
    }
  });

  it('reads later pages of effective rules without paging through refs', async () => {
    const other = Array.from({ length: 100 }, () => ({
      type: 'required_signatures',
    }));
    const api = protectionApi({
      rulesets: {
        '/repos/acme/one/rulesets': [
          protectionRuleset({ rules: [...other, check] }),
        ],
      },
    });
    const manager = createProtectionManager({
      rest: api.rest,
      verificationTimeout: 0,
    });
    const result = await manager.verifyBranch(
      { repo, default_branch: 'main' },
      { rules: [check] }
    );
    expect(result.verifiedBranch).toBe('main');
    expect(api.calls.length).toBe(2);
    expect(api.calls[1].path).toContain(
      'rules/branches/main?per_page=100&page=2'
    );
  });

  it('samples the current default even for an existing policy and hundreds of branches', async () => {
    const api = protectionApi({
      branches: Array.from({ length: 230 }, (_, i) => ({ name: `aaa-${i}` })),
      rulesets: { '/repos/acme/one/rulesets': [protectionRuleset()] },
    });
    const result = await createProtectionManager(api).protect(
      { user: 'acme' },
      {
        onPlan() {
          api.repositories[0] = repository('one', {
            default_branch: 'release/new',
          });
        },
      }
    );
    expect(result.inventory[0].default_branch).toBe('main');
    expect(result.repositories[0].verifiedBranch).toBe('release/new');
    expect(result.repositories[0].branchVerification).toContain('sample');
    expect(
      api.calls.some(({ path }) =>
        path.includes('/rules/branches/release%2Fnew')
      )
    ).toBe(true);
    expect(api.calls.some(({ path }) => path.includes('/branches?'))).toBe(
      false
    );
  });
});
