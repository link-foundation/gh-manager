import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'test-anywhere';
import { createProtectionManager } from '../src/protection/manager.js';
import { runCommand } from './fixtures/cli-runner.js';
import {
  protectionApi,
  protectionRuleset,
  repository,
} from './fixtures/protection-api.js';

const target = { repo: { owner: 'acme', name: 'one' } };
const cleanup = {
  defaultBranch: true,
  cleanupClassic: true,
  confirm: () => true,
};
const path = '/repos/acme/one/rulesets';

function classic(pattern, extra = {}) {
  const nodes = pattern === 'main' ? [{ name: pattern }] : [];
  return {
    id: `id-${pattern}`,
    pattern,
    restrictsPushes: true,
    requiresStatusChecks: false,
    requiresApprovingReviews: false,
    requiresCommitSignatures: false,
    requiresLinearHistory: false,
    requiresDeployments: false,
    requiresConversationResolution: false,
    lockBranch: false,
    blocksCreations: false,
    restrictsReviewDismissals: false,
    matchingRefs: { totalCount: nodes.length, nodes },
    pushAllowances: { totalCount: 0 },
    bypassForcePushAllowances: { totalCount: 0 },
    reviewDismissalAllowances: { totalCount: 0 },
    bypassPullRequestAllowances: { totalCount: 0 },
    ...extra,
  };
}

function migration(options = {}) {
  const patterns = [
    classic('main'),
    classic('master'),
    classic('release/*'),
    classic('other', { requiresStatusChecks: true }),
  ];
  const deleted = [];
  const denied = {
    errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible' }],
  };
  const api = protectionApi({
    ...options,
    graphql({ query, variables }, repo) {
      if (query.includes('mutation')) {
        const { id } = variables;
        if (options.denyDelete === id) {
          return denied;
        }
        const index = patterns.findIndex((item) => item.id === id);
        if (index < 0) {
          throw new Error('Unexpected deletion');
        }
        patterns.splice(index, 1);
        deleted.push(id);
        return {
          data: { deleteBranchProtectionRule: { clientMutationId: id } },
        };
      }
      if (options.denyRead) {
        return { ...denied, data: { repository: null } };
      }
      const offset = Number(variables.cursor);
      const nodes = patterns.slice(offset, offset + 2);
      return {
        data: {
          repository: {
            id: 'repo1',
            isArchived: repo.archived,
            defaultBranchRef: {
              name: repo.default_branch,
              branchProtectionRule:
                patterns.find((item) => item.pattern === repo.default_branch) ??
                null,
            },
            branchProtectionRules: {
              nodes,
              totalCount: patterns.length,
              pageInfo: {
                hasNextPage: offset + 2 < patterns.length,
                endCursor: String(offset + 2),
              },
            },
          },
        },
      };
    },
  });
  const manager = createProtectionManager({
    rest: api.rest,
    verificationTimeout: 0,
  });
  async function review(ids = ['id-main']) {
    const plan = await manager.protect(target, { ...cleanup, dryRun: true });
    plan.repositories[0].approvedIds = ids;
    return plan;
  }
  const apply = (savedPlan, extra) =>
    manager.protect(target, { ...cleanup, savedPlan, ...extra });
  return { api, patterns, deleted, manager, review, apply };
}

describe('reviewed migration of classic protection', () => {
  it('backs up stale patterns and local, tag and inherited rules, then deletes only reviewed IDs', async () => {
    const sets = [
      protectionRuleset({ id: 1, name: 'tags', target: 'tag' }),
      protectionRuleset({
        id: 2,
        name: 'inherited',
        source: 'acme',
        source_type: 'Organization',
      }),
    ];
    const { api, review, apply, deleted } = migration({
      rulesets: { [path]: sets },
    });
    const saved = await review();
    const [entry] = saved.repositories;
    expect(entry.backup.classic.length).toBe(4);
    expect(entry.backup.rulesets).toEqual(sets);
    expect(entry.candidateIds).toEqual(['id-main', 'id-master']);
    expect(saved.warning).toContain('github.ref_protected');
    const result = await apply(saved);
    expect(result.repositories[0].verified).toBe(true);
    expect(deleted).toEqual(['id-main']);
    expect(api.rulesets.get(path).slice(0, 2)).toEqual(sets);
    const firstDelete = api.calls.findIndex((call) =>
      call.body?.query?.includes('mutation')
    );
    expect(
      api.calls
        .slice(0, firstDelete)
        .some((call) => call.path.includes('/rules/branches/main'))
    ).toBe(true);
    const resumed = await apply(saved);
    expect(resumed.repositories[0].alreadyAbsentIds).toEqual(deleted);
    expect(resumed.repositories[0].changed).toBe(false);
    expect(deleted.length).toBe(1);
  });

  it('requires the backup even with --yes, then accepts explicit approvals through the CLI', async () => {
    const { api, deleted } = migration();
    const command = (...args) =>
      runCommand(
        [
          'protect',
          'acme/one',
          '--cleanup-classic',
          '--default-branch',
          '--json',
          '--yes',
          ...args,
        ],
        { github: api }
      );
    expect((await command()).code).toBe(2);
    const saved = JSON.parse((await command('--dry-run')).output);
    expect(saved.repositories[0].approvedIds).toEqual([]);
    const dir = mkdtempSync(join(tmpdir(), 'review-'));
    try {
      const file = join(dir, 'approved.json');
      saved.repositories[0].approvedIds = ['id-main', 'id-master'];
      writeFileSync(file, JSON.stringify(saved));
      const applied = await command('--plan', file);
      expect(applied.code).toBe(0);
      expect(JSON.parse(applied.output).repositories[0].deletedIds).toEqual([
        'id-main',
        'id-master',
      ]);
      expect(deleted.length).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stops for edits and default renames between approval and deletion', async () => {
    for (const rename of [true, false]) {
      const { patterns, deleted, api, review, apply } = migration();
      const saved = await review();
      const result = await apply(saved, {
        confirm: () => {
          if (rename) {
            api.repositories[0].default_branch = 'trunk';
          } else {
            patterns[0].isAdminEnforced = true;
          }
          return true;
        },
      });
      expect(result.repositories[0].action).toBe('failed');
      expect(deleted).toEqual([]);
    }
  });

  it('never deletes with incomplete coverage, partial GraphQL errors or unapproved restrictions', async () => {
    for (const options of [
      { denyRead: true },
      { unverified: true },
      { leak: true },
      { invalid: true },
    ]) {
      const { deleted, apply, review } = migration(options);
      const saved = await review(options.invalid ? ['id-other'] : undefined);
      const result = await apply(saved);
      expect(result.repositories[0].action).toBe('failed');
      expect(deleted.length).toBe(0);
    }
  });

  it('does not let a confirmation callback add a stale rule to approvedIds', async () => {
    const { review, apply, deleted } = migration();
    await apply(await review(), {
      confirm(plan) {
        plan.repositories[0].approvedIds.push('id-master');
        return true;
      },
    });
    expect(deleted).toEqual(['id-main']);
  });

  it('resumes after a mutation denial without deleting a second time', async () => {
    const options = { denyDelete: 'id-master' };
    const { review, apply, deleted } = migration(options);
    const saved = await review(['id-main', 'id-master']);
    const first = await apply(saved);
    expect(first.repositories[0].exitCode).toBe(3);
    expect(first.repositories[0].deletedIds).toEqual(['id-main']);
    options.denyDelete = null;
    const again = await apply(saved);
    expect(again.repositories[0].ordinaryPushesAllowed).toBe(true);
    expect(deleted).toEqual(['id-main', 'id-master']);
  });

  it('verifies the organization replacement per repository and skips archives', async () => {
    const { manager, deleted } = migration({
      repositories: [repository('one'), repository('old', { archived: true })],
    });
    const org = { org: 'acme' };
    const savedPlan = await manager.protect(org, { ...cleanup, dryRun: true });
    savedPlan.repositories[0].approvedIds = ['id-main'];
    const result = await manager.protect(org, { ...cleanup, savedPlan });
    expect(result.repositories[0].verifiedBranch).toBe('main');
    expect(result.repositories[1].reason).toContain('archived');
    expect(deleted).toEqual(['id-main']);
  });
});
