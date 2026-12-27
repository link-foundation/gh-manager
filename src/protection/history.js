import { CliError, EXIT_CODES } from '../exit-codes.js';
import { repoPath } from '../github/rest.js';
import { activeRule, ruleSatisfied } from './scoped.js';

const pushRestrictions = [
  'restrictsPushes',
  'requiresStatusChecks',
  'requiresApprovingReviews',
  'requiresCommitSignatures',
  'requiresLinearHistory',
  'requiresDeployments',
  'requiresConversationResolution',
  'lockBranch',
];

export const classicFields = `id pattern ${pushRestrictions.join(' ')}`;

export function blocksPush(rule) {
  return rule && pushRestrictions.some((key) => rule[key] !== false);
}

export function verificationError(message) {
  return new CliError(message, EXIT_CODES.VERIFICATION_FAILED);
}

// The branch rules API also evaluates hypothetical refs, even in a one-branch repository.
export async function verifyHistory(manager, entry, replacement, ref) {
  const branch = requiredBranch(ref);
  const base = `${repoPath(entry.repo)}/rules/branches`;
  const rules = await manager.api.verify(
    (signal) =>
      manager.api.pages(`${base}/${encodeURIComponent(branch)}`, signal),
    (items) => {
      const own = items.filter((rule) => rule.ruleset_id === replacement.id);
      return replacement.after.rules.every((wanted) =>
        ruleSatisfied(own, wanted)
      );
    },
    `ruleset ${replacement.id} on ${entry.repository}/${branch}`
  );
  const blockers = rules
    .filter(activeRule)
    .filter(
      (rule) =>
        !replacement.after.rules.some((wanted) => wanted.type === rule.type)
    );
  if (blockers.length) {
    throw verificationError(
      `Additional effective restrictions on ${branch}: ${blockers.map((rule) => rule.type).join(', ')}. Ordinary pushes cannot be confirmed.`
    );
  }
  const other =
    branch === 'gh-manager-probe' ? 'gh-manager-other' : 'gh-manager-probe';
  const sample = await manager.api.verify(
    (signal) => manager.api.pages(`${base}/${other}`, signal),
    (items) =>
      !items.some(
        (rule) => activeRule(rule) && rule.ruleset_id === replacement.id
      ),
    `that ruleset ${replacement.id} excludes non-default ref ${other}`
  );
  const remainingRulesets = [];
  for (const rule of sample.filter(activeRule)) {
    const known = (
      entry.backup?.rulesets ??
      entry.rulesets ??
      replacement.rulesets ??
      []
    ).find((item) => item.id === rule.ruleset_id);
    remainingRulesets.push({
      id: rule.ruleset_id,
      type: rule.type,
      source: rule.ruleset_source ?? known?.source,
      sourceType: rule.ruleset_source_type ?? known?.source_type,
      name: known?.name,
    });
  }
  return {
    ...(remainingRulesets.length
      ? {
          remainingRulesets,
          aggregateCoverage: 'partial',
          warnings: [
            `Other active rules still cover ${other}: ${remainingRulesets.map((rule) => `${rule.source ?? 'ruleset'} #${rule.id} ${rule.type}`).join(', ')}.`,
          ],
        }
      : {}),
    verifiedBranch: branch,
    excludedBranchSample: other,
    branchVerification:
      'Default branch and one synthetic non-default sample verified.',
  };
}

function requiredBranch(ref) {
  const branch = ref?.name;
  if (!branch) {
    throw verificationError(
      'No default branch to verify. Classic protections were retained.'
    );
  }
  return branch;
}
