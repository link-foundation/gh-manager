import { protectionApi } from './protection-api.js';
import { createProtectionManager } from '../../src/protection/manager.js';

export const cleanup = {
  defaultBranch: true,
  cleanupClassic: true,
  confirm: () => true,
};

export const target = { repo: { owner: 'acme', name: 'one' } };
export const path = '/repos/acme/one/rulesets';
export function classic(pattern, extra = {}) {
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

export function migration(options = {}) {
  const patterns = options.patterns ?? [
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
      const name = variables.name ?? variables.id.split('-')[0];
      const rows = options.refs?.get(name) ?? patterns;
      if (query.includes('mutation')) {
        const { id } = variables;
        if (options.denyDelete === id) {
          return denied;
        }
        const index = rows.findIndex((item) => item.id === id);
        if (index < 0) {
          throw new Error('Unexpected deletion');
        }
        rows.splice(index, 1);
        deleted.push(id);
        return {
          data: { deleteBranchProtectionRule: { clientMutationId: id } },
        };
      }
      if (options.denyRead) {
        return { ...denied, data: { repository: null } };
      }
      const offset = Number(variables.cursor);
      const nodes = rows.slice(offset, offset + 2);
      return {
        data: {
          repository: {
            id: options.repoId ?? `id-${repo.name}`,
            isArchived: repo.archived,
            defaultBranchRef: {
              name: repo.default_branch,
              branchProtectionRule:
                rows.find((item) => item.pattern === repo.default_branch) ??
                null,
            },
            branchProtectionRules: {
              nodes,
              totalCount: rows.length,
              pageInfo: {
                hasNextPage: offset + 2 < rows.length,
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
  async function review(ids = ['id-main'], extra = {}) {
    const plan = await manager.protect(target, {
      ...cleanup,
      ...extra,
      dryRun: true,
    });
    plan.repositories[0].approvedIds = ids;
    return plan;
  }
  const apply = (savedPlan, extra) =>
    manager.protect(target, { ...cleanup, savedPlan, ...extra });
  const writes = () =>
    api.calls.filter((call) =>
      call.path === '/graphql'
        ? call.body.query.includes('mutation')
        : call.method !== 'GET'
    );
  return { api, patterns, deleted, manager, review, apply, writes };
}
