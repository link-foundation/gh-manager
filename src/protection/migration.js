import { CliError, EXIT_CODES } from '../exit-codes.js';
import {
  blocksPush,
  classicFields,
  verificationError,
  verifyHistory,
} from './history.js';
import { checkEffective, literal } from './evidence.js';
import { denied } from './mutations.js';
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
  let total;
  for (;;) {
    const page = await read(cursor);
    if (
      !Array.isArray(page?.nodes) ||
      typeof page.pageInfo?.hasNextPage !== 'boolean'
    ) {
      throw verificationError('Incomplete classic protection inventory.');
    }
    total ??= page.totalCount;
    if (
      page.totalCount !== total ||
      !Number.isSafeInteger(total) ||
      (page.pageInfo.hasNextPage &&
        (!page.nodes.length || nodes.length + page.nodes.length >= total))
    ) {
      throw verificationError('Inconsistent classic inventory count.');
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
      typeof current?.id !== 'string' ||
      !current.id ||
      current.isArchived !== false ||
      typeof current.defaultBranchRef?.name !== 'string' ||
      !current.defaultBranchRef.name ||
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
  checkEffective(repository.defaultBranchRef, classic);
  for (const rule of classic) {
    await backUpActors(api, rule);
  }
  return {
    repositoryId: repository.id,
    ref: repository.defaultBranchRef,
    classic,
  };
}

// A second restriction cannot be preserved by deleting the whole rule.
function candidate(rule, branch, includeLive) {
  const matches = rule.matchingRefs;
  return (
    literal(rule.pattern) &&
    (matches.totalCount === 0 ||
      (matches.totalCount === 1 &&
        matches.nodes[0]?.name === rule.pattern &&
        (branch === rule.pattern || includeLive))) &&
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
    (!removed.includes(before.ref.branchProtectionRule?.id) &&
      !sameValue(
        before.ref.branchProtectionRule,
        current.ref.branchProtectionRule
      )) ||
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

function checkReview(entry, reviewed, replacement, includeLive) {
  const { backup, approvedIds } = reviewed ?? {};
  if (
    !backup ||
    !Array.isArray(approvedIds) ||
    new Set(approvedIds).size !== approvedIds.length ||
    approvedIds.some(
      (id) =>
        !backup.classic.some(
          (rule) =>
            rule.id === id && candidate(rule, backup.ref.name, includeLive)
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

function markFailed(entry, error) {
  Object.assign(entry, {
    action: 'failed',
    reason: error.message,
    exitCode: error.exitCode ?? EXIT_CODES.FAILURE,
  });
}

function compareRepositories(plan, saved) {
  const pending = new Map(
    saved.repositories.map((entry) => [entry.repository, entry])
  );
  if (pending.size !== saved.repositories.length) {
    throw stale();
  }
  for (const entry of plan.repositories) {
    const prior = pending.get(entry.repository);
    pending.delete(entry.repository);
    const current = plan.inventory.find(
      (repo) => repo.full_name === entry.repository
    );
    const reviewed = saved.inventory.find(
      (repo) => repo.full_name === entry.repository
    );
    if (
      !prior ||
      !reviewed ||
      current.id !== reviewed.id ||
      current.archived !== reviewed.archived ||
      (current.archived && prior.action !== 'skipped')
    ) {
      markFailed(
        entry,
        verificationError(
          'Repository identity or archive status differs from review.'
        )
      );
    }
  }
  for (const { repository } of pending.values()) {
    const missing = { repository };
    markFailed(
      missing,
      verificationError(
        'Reviewed repository is missing, transferred or no longer accessible.'
      )
    );
    plan.repositories.push(missing);
  }
}

function describeCleanup(entry, includeLive) {
  const { backup, approvedIds } = entry;
  entry.candidates = backup.classic
    .filter((rule) => candidate(rule, backup.ref.name, includeLive))
    .map((rule) => ({
      id: rule.id,
      branch: rule.pattern,
      live: rule.matchingRefs.totalCount === 1,
      loss: [
        'push restriction',
        ...(rule.allowsDeletions === false ? ['deletion protection'] : []),
        ...(rule.allowsForcePushes === false ? ['force-push protection'] : []),
      ],
    }));
  entry.candidateIds = entry.candidates.map((rule) => rule.id);
  entry.retainedIds = backup.classic
    .filter((rule) => !approvedIds.includes(rule.id))
    .map((rule) => rule.id);
  const blocker = backup.ref.branchProtectionRule;
  if (blocksPush(blocker) && !approvedIds.includes(blocker.id)) {
    entry.blockers = [blocker.id];
    entry.reason = `Classic protection ${blocker.id} on ${backup.ref.name} may block ordinary pushes unless explicitly approved for removal.`;
  }
}

export async function planCleanup(manager, plan, saved, includeLive = false) {
  if (saved) {
    if (
      !saved.dryRun ||
      !saved.cleanupClassic ||
      Boolean(saved.includeLiveBranches) !== includeLive ||
      !sameValue(saved.target, plan.target) ||
      !sameValue(saved.policy, plan.policy) ||
      Boolean(saved.organization) !== Boolean(plan.organization)
    ) {
      throw stale();
    }
    compareRepositories(plan, saved);
    if (plan.organization) {
      validateReplacement(saved.organization, plan.organization);
    }
  }
  plan.cleanupClassic = true;
  plan.includeLiveBranches = includeLive;
  plan.warning =
    'Workflows gating pushes on github.ref_protected alone may still refuse ordinary pushes under history-only protection.';
  for (const entry of plan.repositories) {
    if (['skipped', 'failed'].includes(entry.action)) {
      continue;
    }
    try {
      const backup = await inventory(manager.api, entry.repo);
      if (backup.ref.name !== entry.default_branch) {
        throw stale();
      }
      backup.rulesets =
        entry.rulesets ?? (await manager.api.rulesets({ repo: entry.repo }));
      delete entry.rulesets;
      entry.backup = backup;
      entry.approvedIds = [];
      if (saved) {
        const reviewed = saved.repositories.find(
          (item) => item.repository === entry.repository
        );
        checkReview(entry, reviewed, plan.organization ?? entry, includeLive);
      }
      describeCleanup(entry, includeLive);
      if (saved && entry.blockers) {
        throw verificationError(entry.reason);
      }
    } catch (error) {
      markFailed(entry, error);
    }
  }
  return plan;
}

export async function recheckCleanup(api, entry) {
  const rules = await api.rulesets({ repo: entry.repo });
  if (!sameValue(entry.backup.rulesets, rules)) {
    throw stale();
  }
  compareInventory(entry.backup, await inventory(api, entry.repo), []);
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
    if (!entry.candidateIds.includes(id)) {
      throw stale();
    }
    const attempt = {
      method: 'deleteBranchProtectionRule',
      target: entry.repository,
      id,
      outcome: 'unknown',
    };
    (entry.classicWrites ??= []).push(attempt);
    try {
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
        throw verificationError(
          `GitHub did not acknowledge deletion of ${id}.`
        );
      }
      attempt.outcome = 'acknowledged';
    } catch (error) {
      if (denied(error)) {
        attempt.outcome = 'rejected';
        throw error;
      }
      const current = await inventory(api, entry.repo).catch(() => null);
      if (
        current?.repositoryId === entry.backup.repositoryId &&
        !current.classic.some((rule) => rule.id === id)
      ) {
        attempt.outcome = 'reconciled';
        removed.push(id);
        entry.changed = true;
        throw verificationError(
          `Deletion of ${id} reconciled as absent after lost acknowledgement. Resume the reviewed plan to verify coverage.`
        );
      }
      entry.unknownIds = [id];
      throw verificationError(
        `Unknown outcome deleting ${id}. Check the inventory before resuming.`
      );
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
