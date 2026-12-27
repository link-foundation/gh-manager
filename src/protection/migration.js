import { CliError, EXIT_CODES } from '../exit-codes.js';
import {
  blocksPush,
  classicFields,
  verificationError,
  verifyHistory,
} from './history.js';
import { sameValue } from './policy.js';

const allowances = [
  'pushAllowances',
  'reviewDismissalAllowances',
  'bypassForcePushAllowances',
  'bypassPullRequestAllowances',
];

const inventoryQuery = `
  query ClassicInventory($owner:String!, $name:String!, $cursor:String) {
    repository(owner:$owner, name:$name) {
      id isArchived defaultBranchRef { name branchProtectionRule { ${classicFields} } }
      branchProtectionRules(first:50, after:$cursor) {
        totalCount pageInfo { hasNextPage endCursor }
        nodes {
          ${classicFields}
          allowsDeletions allowsForcePushes blocksCreations isAdminEnforced
          dismissesStaleReviews lockAllowsFetchAndMerge requireLastPushApproval
          requiredApprovingReviewCount requiresCodeOwnerReviews
          requiredDeploymentEnvironments requiresStrictStatusChecks
          restrictsReviewDismissals requiredStatusCheckContexts
          requiredStatusChecks { context app { id } }
          matchingRefs(first:1) { totalCount nodes { name } }
          ${allowances.map((key) => `${key}(first:1) { totalCount }`).join('\n')}
        }
      }
    }
  }`;

async function collectPages(read) {
  const nodes = [];
  const cursors = new Set();
  let cursor = null;
  for (;;) {
    const page = await read(cursor);
    if (
      !Array.isArray(page?.nodes) ||
      typeof page.pageInfo?.hasNextPage !== 'boolean'
    ) {
      throw verificationError('Incomplete classic protection inventory.');
    }
    nodes.push(...page.nodes);
    if (!page.pageInfo.hasNextPage) {
      if (
        nodes.length !== page.totalCount ||
        nodes.some((node) => !node?.id) ||
        new Set(nodes.map((node) => node.id)).size !== nodes.length
      ) {
        throw verificationError(
          'Classic protection inventory changed during pagination.'
        );
      }
      return nodes.sort((a, b) => a.id.localeCompare(b.id));
    }
    cursor = page.pageInfo.endCursor;
    if (!cursor || cursors.has(cursor)) {
      throw verificationError('Invalid classic protection cursor.');
    }
    cursors.add(cursor);
  }
}

async function backUpActors(api, rule) {
  for (const key of allowances) {
    const count = rule[key]?.totalCount;
    if (!Number.isInteger(count)) {
      throw verificationError(`Unreadable ${key} for classic rule ${rule.id}.`);
    }
    if (count) {
      const actors = await collectPages(async (cursor) => {
        const data = await api.graphql(
          `
          query ClassicActors($id:ID!, $cursor:String) {
            node(id:$id) { ... on BranchProtectionRule {
              ${key}(first:100, after:$cursor) {
                totalCount pageInfo { hasNextPage endCursor }
                nodes { id actor { __typename ... on Node { id } } }
              }
            } }
          }`,
          { id: rule.id, cursor }
        );
        return data.node?.[key];
      });
      if (count !== actors.length || actors.some((node) => !node.actor?.id)) {
        throw verificationError('Missing classic protection allowance actor.');
      }
      rule[key].nodes = actors;
    }
  }
}

async function inventory(api, repo) {
  let repository;
  const classic = await collectPages(async (cursor) => {
    const data = await api.graphql(inventoryQuery, { ...repo, cursor });
    const current = data.repository;
    if (
      !current?.id ||
      current.isArchived !== false ||
      !current.defaultBranchRef?.name ||
      !('branchProtectionRule' in current.defaultBranchRef)
    ) {
      throw verificationError(
        'Cannot migrate an archived, empty or unreadable repository.'
      );
    }
    if (
      repository &&
      (repository.id !== current.id ||
        !sameValue(repository.defaultBranchRef, current.defaultBranchRef))
    ) {
      throw verificationError(
        'Repository or default branch changed during inventory.'
      );
    }
    repository = current;
    return current.branchProtectionRules;
  });
  for (const rule of classic) {
    await backUpActors(api, rule);
  }
  return {
    repositoryId: repository.id,
    ref: repository.defaultBranchRef,
    classic,
  };
}

// Only literal default or obsolete push allowlists are candidates. A second
// restriction in the same classic rule cannot be preserved by deleting it.
function candidate(rule, branch) {
  const matches = rule.matchingRefs;
  const literal = rule.pattern && !/[?*[\\]/.test(rule.pattern);
  const relevant =
    matches?.totalCount === 0 ||
    (matches?.totalCount === 1 &&
      matches.nodes[0]?.name === branch &&
      rule.pattern === branch);
  return (
    literal &&
    relevant &&
    rule.restrictsPushes === true &&
    !blocksPush({ ...rule, restrictsPushes: false }) &&
    rule.blocksCreations === false &&
    rule.restrictsReviewDismissals === false &&
    allowances.every((key) => rule[key].totalCount === 0)
  );
}

function stale() {
  return new CliError(
    'Migration inventory or replacement differs from the reviewed plan. Save and review a fresh dry run.'
  );
}

function compareInventory(before, current, removed) {
  const remaining = before.classic.filter((rule) => !removed.includes(rule.id));
  if (
    current.repositoryId !== before.repositoryId ||
    current.ref.name !== before.ref.name ||
    !sameValue(remaining, current.classic)
  ) {
    throw stale();
  }
}

function validateReplacement(reviewed, current) {
  if (
    !reviewed?.after ||
    !sameValue(reviewed.after, current.after) ||
    !sameValue(reviewed.scope, current.scope) ||
    (reviewed.id !== undefined && reviewed.id !== current.id)
  ) {
    throw stale();
  }
  if (
    current.action !== 'already protected' &&
    (current.action !== reviewed.action ||
      !sameValue(current.before, reviewed.before))
  ) {
    throw stale();
  }
}

function otherRulesets(rulesets, replacement) {
  return rulesets
    .filter((rule) => rule.id !== replacement.id)
    .sort((a, b) => a.id - b.id);
}

function checkReview(entry, reviewed, replacement) {
  const { backup, approvedIds } = reviewed ?? {};
  if (
    !backup ||
    !Array.isArray(approvedIds) ||
    new Set(approvedIds).size !== approvedIds.length ||
    approvedIds.some(
      (id) =>
        !backup.classic.some(
          (rule) => rule.id === id && candidate(rule, backup.ref.name)
        )
    )
  ) {
    throw new CliError(
      'Only eligible classic IDs in the reviewed backup can be approved.',
      EXIT_CODES.USAGE
    );
  }
  if (entry.scope) {
    validateReplacement(reviewed, entry);
  }
  const gone = approvedIds.filter(
    (id) => !entry.backup.classic.some((rule) => rule.id === id)
  );
  compareInventory(backup, entry.backup, gone);
  if (
    !sameValue(
      otherRulesets(backup.rulesets, replacement),
      otherRulesets(entry.backup.rulesets, replacement)
    )
  ) {
    throw stale();
  }
  entry.approvedIds = [...approvedIds];
  entry.alreadyAbsentIds = gone;
}

export async function planCleanup(manager, plan, saved) {
  if (saved) {
    if (
      !saved.dryRun ||
      !saved.cleanupClassic ||
      !sameValue(saved.target, plan.target) ||
      !sameValue(saved.policy, plan.policy) ||
      Boolean(saved.organization) !== Boolean(plan.organization)
    ) {
      throw stale();
    }
    if (plan.organization) {
      validateReplacement(saved.organization, plan.organization);
    }
  }
  plan.cleanupClassic = true;
  plan.warning =
    'Workflows gating pushes on github.ref_protected alone may still refuse ordinary pushes under history-only protection.';
  for (const entry of plan.repositories) {
    if (['skipped', 'failed'].includes(entry.action)) {
      continue;
    }
    try {
      const backup = await inventory(manager.api, entry.repo);
      backup.rulesets = await manager.api.rulesets({ repo: entry.repo });
      entry.backup = backup;
      entry.candidateIds = backup.classic
        .filter((rule) => candidate(rule, backup.ref.name))
        .map((rule) => rule.id);
      entry.approvedIds = [];
      if (saved) {
        const reviewed = saved.repositories.find(
          (item) => item.repository === entry.repository
        );
        checkReview(entry, reviewed, plan.organization ?? entry);
      }
    } catch (error) {
      Object.assign(entry, {
        action: 'failed',
        reason: error.message,
        exitCode: error.exitCode ?? EXIT_CODES.FAILURE,
      });
    }
  }
  return plan;
}

async function checkCoverage(manager, entry, replacement, removed) {
  const { api } = manager;
  await manager.verifyRuleset(replacement, replacement.id);
  const before = entry.backup;
  const evidence = await verifyHistory(manager, entry, replacement, before.ref);
  const rulesets = await api.rulesets({ repo: entry.repo });
  if (
    !sameValue(
      otherRulesets(before.rulesets, replacement),
      otherRulesets(rulesets, replacement)
    )
  ) {
    throw stale();
  }
  const current = await inventory(api, entry.repo);
  compareInventory(before, current, removed);
  return { evidence, ref: current.ref };
}

export async function applyCleanup(manager, entry, replacement) {
  const api = manager.api;
  const removed = [];
  entry.deletedIds = removed;
  const pending = entry.approvedIds.filter(
    (id) => !entry.alreadyAbsentIds.includes(id)
  );
  let state = await checkCoverage(manager, entry, replacement, removed);
  for (const id of pending) {
    if (
      !entry.backup.classic.some(
        (rule) => rule.id === id && candidate(rule, state.ref.name)
      )
    ) {
      throw stale();
    }
    const data = await api.graphql(
      `
      mutation DeleteReviewedClassic($id:ID!) {
        deleteBranchProtectionRule(input:{branchProtectionRuleId:$id, clientMutationId:$id}) {
          clientMutationId
        }
      }`,
      { id }
    );
    if (data.deleteBranchProtectionRule?.clientMutationId !== id) {
      throw verificationError(`GitHub did not acknowledge deletion of ${id}.`);
    }
    removed.push(id);
    entry.changed = true;
    state = await checkCoverage(manager, entry, replacement, removed);
  }
  if (blocksPush(state.ref.branchProtectionRule)) {
    throw verificationError(
      'Remaining classic protection may block ordinary pushes.'
    );
  }
  return {
    ...entry,
    ...state.evidence,
    verified: true,
    ordinaryPushesAllowed: true,
  };
}
