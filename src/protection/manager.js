import { CliError, EXIT_CODES } from '../exit-codes.js';
import { repoPath } from '../github/rest.js';
import { verifyHistory, blocksPush, verificationError } from './history.js';
import {
  defaultRef,
  planCleanup,
  applyCleanup,
  recheckCleanup,
} from './migration.js';
import { ownedBy, saveRuleset } from './mutations.js';
import { ruleSatisfied } from './scoped.js';
import { ProtectionApi } from './api.js';
import { classicProtected, planClassic } from './classic.js';
import {
  protectionPolicy,
  rulesetBody,
  rulesetProtects,
  sameValue,
  updateRuleset,
} from './policy.js';

function validateTarget(target) {
  const selections = [target?.org, target?.user, target?.repo].filter(Boolean);
  const valid = (part) =>
    typeof part === 'string' &&
    /^[A-Za-z0-9._-]+$/.test(part) &&
    !['.', '..'].includes(part);
  if (
    selections.length !== 1 ||
    (target.repo
      ? !valid(target.repo.owner) || !valid(target.repo.name)
      : !valid(target.org ?? target.user))
  ) {
    throw new CliError(
      'Protect exactly one repository, --org <organization>, or --user <login>.',
      EXIT_CODES.USAGE
    );
  }
}

function failure(error) {
  return {
    action: 'failed',
    ...(error.rateLimited ? { rateLimited: true } : {}),
    ...(error.capability ? { capability: error.capability } : {}),
    reason: error.message,
    exitCode: error.exitCode ?? EXIT_CODES.FAILURE,
  };
}

class ProtectionManager {
  constructor(options) {
    this.api = new ProtectionApi(options);
  }

  async rulesetPlan(scope, policy) {
    const existing = await this.api.rulesets(scope);
    const named = existing.find(
      (rule) => rule.name === policy.name && ownedBy(rule, scope)
    );
    const protectedBy = existing.find((rule) =>
      rulesetProtects(rule, policy, Boolean(scope.org))
    );
    const snapshot = policy.defaultBranch ? { rulesets: existing } : {};
    if (protectedBy) {
      return {
        ...snapshot,
        action: 'already protected',
        route: 'ruleset',
        scope,
        id: protectedBy.id,
        ...(policy.defaultBranch
          ? {
              after: rulesetBody(
                { ...policy, name: protectedBy.name },
                Boolean(scope.org)
              ),
            }
          : {}),
      };
    }
    return {
      ...snapshot,
      action: named ? 'update' : 'create',
      route: 'ruleset',
      scope,
      ...(named ? { id: named.id, before: named } : {}),
      after: named
        ? updateRuleset(named, policy, Boolean(scope.org))
        : rulesetBody(policy, Boolean(scope.org)),
    };
  }

  async repositoryPlan(metadata, policy) {
    const entry = {
      repository: metadata.full_name,
      repo: { owner: metadata.owner.login, name: metadata.name },
      fork: Boolean(metadata.fork),
      default_branch: metadata.default_branch,
    };
    if (metadata.archived) {
      return {
        ...entry,
        action: 'skipped',
        reason: 'archived repository (read-only)',
      };
    }
    try {
      return {
        ...entry,
        ...(await this.rulesetPlan({ repo: entry.repo }, policy)),
      };
    } catch (error) {
      if (!error.unavailable || policy.defaultBranch) {
        return { ...entry, ...failure(error) };
      }
      return this.classicPlan(entry, policy, error.message);
    }
  }

  async classicPlan(entry, policy, reason) {
    entry = {
      repository: entry.repository,
      repo: entry.repo,
      fork: entry.fork,
      default_branch: entry.default_branch,
    };
    try {
      const branches = await planClassic(this.api, entry.repo, policy);
      return {
        ...entry,
        route: 'classic',
        reason,
        branches,
        action:
          branches.length === 0
            ? 'skipped'
            : branches.every((branch) => branch.action === 'already protected')
              ? 'already protected'
              : 'update',
        limitation:
          'Classic protection covers current branches only; rerun to protect future branches.',
        ...(branches.length === 0
          ? {
              reason: `${reason} No branches exist; classic protection cannot cover future branches.`,
            }
          : {}),
      };
    } catch (error) {
      return {
        ...entry,
        ...failure(error),
        reason: `${reason} Classic fallback failed: ${error.message}`,
      };
    }
  }

  async fallbackPlan(plan, reason) {
    const repositories = [];
    for (const metadata of plan.inventory) {
      repositories.push(await this.repositoryPlan(metadata, plan.policy));
    }
    return {
      ...plan,
      organization: undefined,
      repositories,
      fallbackReason: reason,
    };
  }

  async plan(target, options = {}) {
    validateCleanup(options);
    const plan = await this.planProtection(
      globalThis.structuredClone(target),
      options
    );
    if (plan.inventoryFailed) {
      return plan;
    }
    if (options.cleanupClassic && plan.organization?.action !== 'failed') {
      return planCleanup(
        this,
        plan,
        options.savedPlan,
        options.includeLiveBranches
      );
    }
    if (plan.policy.defaultBranch) {
      for (const entry of plan.repositories) {
        if (!['create', 'update'].includes(entry.action)) {
          continue;
        }
        try {
          entry.reviewedRef = await defaultRef(this.api, entry.repo);
          if (
            entry.reviewedRef &&
            entry.reviewedRef.name !== entry.default_branch
          ) {
            throw verificationError('Default branch changed during review.');
          }
          if (blocksPush(entry.reviewedRef?.branchProtectionRule)) {
            throw verificationError(
              'Classic protection may block ordinary pushes. Review --cleanup-classic.'
            );
          }
        } catch (error) {
          Object.assign(entry, failure(error));
        }
      }
    }
    return plan;
  }

  async inventory(target) {
    return (await this.api.repositories(target)).map((repo) => ({
      id: repo.id,
      name: repo.name,
      full_name: repo.full_name,
      owner: { login: repo.owner.login },
      archived: Boolean(repo.archived),
      fork: Boolean(repo.fork),
      default_branch: repo.default_branch,
    }));
  }

  async recheckEntry(entry) {
    if (entry.backup) {
      await recheckCleanup(this.api, entry);
    } else if (
      !sameValue(entry.reviewedRef, await defaultRef(this.api, entry.repo))
    ) {
      throw verificationError(
        'Default branch or classic protection changed after review.'
      );
    }
  }

  async recheckOrganization(plan) {
    for (const entry of plan.repositories) {
      if (entry.action !== 'skipped') {
        await this.recheckEntry(entry);
      }
    }
    const ordered = (list) =>
      list.sort((a, b) => a.full_name.localeCompare(b.full_name));
    if (
      !sameValue(
        ordered(await this.inventory(plan.target)),
        ordered([...plan.inventory])
      )
    ) {
      throw verificationError(
        'Organization repository inventory changed during confirmation. Review again.'
      );
    }
  }

  async planProtection(target, options) {
    validateTarget(target);
    const policy = globalThis.structuredClone(
      protectionPolicy(options, target)
    );
    let inventory;
    try {
      inventory = await this.inventory(target);
    } catch (error) {
      const saved = options.savedPlan;
      if (
        !options.cleanupClassic ||
        !sameValue(saved?.target, target) ||
        !saved?.repositories?.length
      ) {
        throw error;
      }
      // A failed list cannot establish that even one approved target is safe.
      return {
        target,
        policy,
        inventory: [],
        repositories: saved.repositories.map(({ repository }) => ({
          repository,
          ...failure(error),
        })),
        inventoryFailed: true,
      };
    }
    if (inventory.length === 0 && !target.org && !options.savedPlan) {
      throw new CliError(
        'No owned repositories were found for this target.',
        EXIT_CODES.NO_MATCHES
      );
    }
    const plan = { target, policy, inventory, repositories: [] };
    if (!target.org || options.perRepository) {
      return this.fallbackPlan(plan);
    }
    return this.organizationPlan(plan, options);
  }

  async organizationPlan(plan, options) {
    const { target, policy, inventory } = plan;
    try {
      const organization = await this.rulesetPlan({ org: target.org }, policy);
      return {
        ...plan,
        organization,
        repositories: inventory.map((repo) => ({
          repository: repo.full_name,
          repo: { owner: repo.owner.login, name: repo.name },
          fork: Boolean(repo.fork),
          default_branch: repo.default_branch,
          action: repo.archived ? 'skipped' : organization.action,
          route: 'organization ruleset',
          ...(repo.archived
            ? { reason: 'archived repository (read-only)' }
            : {}),
        })),
      };
    } catch (error) {
      if (
        options.organizationOnly ||
        policy.defaultBranch ||
        error.capability ||
        error.rateLimited ||
        error.status >= 500
      ) {
        return this.organizationFailure(plan, error);
      }
      if (!error.unavailable) {
        throw error;
      }
      return this.fallbackPlan(plan, error.message);
    }
  }

  organizationFailure(plan, error) {
    return {
      ...plan,
      organization: { ...plan.organization, ...failure(error) },
      repositories: plan.inventory.map((repo) => ({
        repository: repo.full_name,
        action: 'skipped',
        reason: repo.archived
          ? 'archived repository (read-only)'
          : 'organization policy unavailable',
      })),
    };
  }

  organizationFailureWithInventory(plan) {
    plan.organization = {
      action: 'failed',
      reason:
        'Organization migration stopped before writing because repository review failed.',
      exitCode: plan.repositories.find((item) => item.action === 'failed')
        .exitCode,
    };
    for (const entry of plan.repositories) {
      if (!['failed', 'skipped'].includes(entry.action)) {
        Object.assign(entry, {
          action: 'skipped',
          reason: plan.organization.reason,
        });
      }
    }
    return plan;
  }

  async approve(plan, options) {
    // Keep the approved request private, even when display code holds a reference.
    const reviewed = () => globalThis.structuredClone(plan);
    await options.onPlan?.(reviewed());
    const changes =
      plan.repositories.some((entry) =>
        ['create', 'update'].includes(entry.action)
      ) || ['create', 'update'].includes(plan.organization?.action);
    const update =
      plan.organization?.action === 'update' ||
      plan.repositories.some((entry) => entry.action === 'update');
    if (
      plan.cleanupClassic ||
      (changes && (plan.target.org || plan.target.user || update))
    ) {
      if (!options.confirm || !(await options.confirm(reviewed()))) {
        throw new CliError(
          'Aborted: protection changes require confirmation or --yes.',
          EXIT_CODES.ABORTED
        );
      }
    }
  }

  async writeRuleset(entry) {
    const base = this.api.base(entry.scope);
    if (entry.after.conditions.ref_name.include.includes('~DEFAULT_BRANCH')) {
      const current = await this.api.rulesets(entry.scope);
      if (!sameValue(current, entry.backup?.rulesets ?? entry.rulesets)) {
        throw new CliError(
          'Rulesets changed since review. Check for equivalent policies and review again.'
        );
      }
    }
    if (entry.action === 'update') {
      const current = await this.api.send(`${base}/${entry.id}`);
      if (!sameValue(current, entry.before)) {
        throw new CliError(
          'The current ruleset differs from the reviewed plan; rerun to review its diff.'
        );
      }
    }
    return saveRuleset(this.api, entry, entry.scope, entry.id);
  }

  verifyRuleset(entry, id) {
    const defaultBranch =
      entry.after.conditions.ref_name.include.includes('~DEFAULT_BRANCH');
    return this.api.verify(
      (signal) =>
        this.api.send(`${this.api.base(entry.scope)}/${id}`, { signal }),
      (value) =>
        value?.id === id &&
        value.name === entry.after.name &&
        rulesetProtects(
          value,
          { rules: entry.after.rules, defaultBranch },
          Boolean(entry.scope.org)
        ),
      defaultBranch
        ? 'the active default-branch history ruleset'
        : 'the active all-branch ruleset'
    );
  }

  async verifyBranch(entry, policy) {
    const branch = entry.default_branch;
    if (!branch) {
      throw new CliError(
        'Cannot verify without a default branch.',
        EXIT_CODES.VERIFICATION_FAILED
      );
    }
    const path = `${repoPath(entry.repo)}/rules/branches/${encodeURIComponent(branch)}`;
    await this.api.verify(
      (signal) => this.api.pages(path, signal),
      (rules) => policy.rules.every((wanted) => ruleSatisfied(rules, wanted)),
      `effective rules on ${entry.repository}/${branch}`
    );
    return {
      verifiedBranch: branch,
      branchVerification:
        'Default branch sample only. Other branches were not probed.',
    };
  }

  async verifyRepository(entry, policy) {
    const base = repoPath(entry.repo);
    const metadata = await this.api.send(base);
    const branch = metadata.default_branch;
    // The effective rules endpoint also accepts nonexistent refs.
    const head =
      branch &&
      (await this.api.send(
        `${base}/branches/${encodeURIComponent(branch)}`,
        {},
        true
      ));
    if (!head) {
      const sample = await this.api.send(`${base}/branches?per_page=1`);
      if (Array.isArray(sample) && sample.length === 0) {
        return {
          branchVerification:
            'No branches exist; ruleset verified for future branches.',
        };
      }
    }
    if (!head || head.name !== branch) {
      throw new CliError(
        'The default branch is missing or was renamed. Recheck repository metadata.',
        EXIT_CODES.VERIFICATION_FAILED
      );
    }
    const evidence = await this.verifyBranch(
      { ...entry, default_branch: branch },
      policy
    );
    if ((await this.api.send(base)).default_branch !== branch) {
      throw verificationError(
        'The default branch changed during verification. Rerun protection.'
      );
    }
    return evidence;
  }

  async applyClassic(entry) {
    for (const branch of entry.branches) {
      if (branch.action !== 'already protected') {
        const current = await this.api.send(branch.path, {}, true);
        if (!sameValue(current, branch.before)) {
          throw new CliError(
            `Branch ${branch.branch} protection differs from the reviewed plan; rerun to review it.`
          );
        }
        await this.api.send(branch.path, { method: 'PUT', body: branch.after });
      }
      await this.api.verify(
        (signal) => this.api.send(branch.path, { signal }),
        classicProtected,
        `classic protection on ${branch.branch}`
      );
    }
    return {
      ...entry,
      changed: entry.action !== 'already protected',
      verified: true,
    };
  }

  async applyHistory(entry, plan) {
    const replacement = plan.organization ?? { ...entry };
    const changed = replacement.action !== 'already protected';
    if (!plan.organization && changed) {
      await this.recheckEntry(entry);
      const metadata = plan.inventory.find(
        (item) => item.full_name === entry.repository
      );
      const [current] = await this.inventory({ repo: entry.repo });
      if (!sameValue(metadata, current)) {
        throw verificationError(
          'Repository identity, archive status or default branch changed after review.'
        );
      }
      replacement.id = await this.writeRuleset(entry);
    }
    entry.changed = changed;
    entry.id = replacement.id;
    if (plan.cleanupClassic) {
      return applyCleanup(this, entry, replacement);
    }
    await this.verifyRuleset(replacement, replacement.id);

    const ref = await defaultRef(this.api, entry.repo);
    if (!ref) {
      return {
        ...entry,
        branchVerification:
          'No branches exist. Only the dynamic ruleset was verified.',
      };
    }
    const evidence = await verifyHistory(this, entry, replacement, ref);
    if (!sameValue(ref, await defaultRef(this.api, entry.repo))) {
      throw verificationError(
        'The default branch or its classic protection changed during verification.'
      );
    }
    if (blocksPush(ref.branchProtectionRule)) {
      throw verificationError(
        `Classic protection ${ref.branchProtectionRule.pattern} may block ordinary pushes. Review --cleanup-classic.`
      );
    }
    return {
      ...entry,
      ...evidence,
      verified: true,
      ordinaryPushesAllowed: true,
    };
  }

  async applyRepository(entry, plan, options) {
    if (['failed', 'skipped'].includes(entry.action)) {
      return { ...entry, changed: false };
    }
    if (plan.policy.defaultBranch) {
      return this.applyHistory(entry, plan);
    }
    if (entry.route === 'classic') {
      return this.applyClassic(entry);
    }
    if (entry.action === 'already protected') {
      return {
        ...entry,
        changed: false,
        verified: true,
        ...(await this.verifyRepository(entry, plan.policy)),
      };
    }
    let id;
    try {
      id = await this.writeRuleset(entry);
    } catch (error) {
      if (!error.unavailable) {
        throw error;
      }
      const fallback = await this.classicPlan(
        entry,
        plan.policy,
        error.message
      );
      await this.approve(
        { ...plan, organization: undefined, repositories: [fallback] },
        options
      );
      if (fallback.action === 'failed') {
        return fallback;
      }
      return fallback.action === 'skipped'
        ? fallback
        : this.applyClassic(fallback);
    }
    await this.verifyRuleset(entry, id);
    return {
      ...entry,
      id,
      changed: true,
      verified: true,
      ...(await this.verifyRepository(entry, plan.policy)),
    };
  }

  async applyOrganization(plan, options) {
    let id;
    try {
      if (plan.policy.defaultBranch) {
        await this.recheckOrganization(plan);
      }
      id = await this.writeRuleset(plan.organization);
    } catch (error) {
      if (
        options.organizationOnly ||
        plan.policy.defaultBranch ||
        error.capability ||
        error.rateLimited ||
        error.status >= 500 ||
        plan.organization?.rulesetWrite?.outcome === 'unknown'
      ) {
        return this.organizationFailure(plan, error);
      }
      if (!error.unavailable) {
        throw error;
      }
      const fallback = await this.fallbackPlan(plan, error.message);
      await this.approve(fallback, options);
      return fallback;
    }
    try {
      await this.verifyRuleset(plan.organization, id);
    } catch (error) {
      const failed = this.organizationFailure(plan, error);
      Object.assign(failed.organization, { id, changed: true });
      return failed;
    }
    return {
      ...plan,
      organization: { ...plan.organization, id, changed: true, verified: true },
    };
  }

  async protect(target, options = {}) {
    if (options.cleanupClassic && !options.dryRun && !options.savedPlan) {
      throw new CliError(
        'Save --dry-run --json as a backup, review approvedIds and supply --plan for cleanup.',
        EXIT_CODES.USAGE
      );
    }
    const plan = await this.plan(target, options);
    if (options.dryRun) {
      await options.onPlan?.(globalThis.structuredClone(plan));
      return { ...plan, dryRun: true };
    }
    if (plan.inventoryFailed || plan.organization?.action === 'failed') {
      return plan;
    }
    return this.applyPlan(plan, options);
  }

  async applyPlan(plan, options) {
    if (
      plan.policy.defaultBranch &&
      plan.organization &&
      plan.repositories.some((item) => item.action === 'failed')
    ) {
      return this.organizationFailureWithInventory(plan);
    }
    if (
      plan.cleanupClassic &&
      plan.repositories.some((entry) => entry.action === 'failed')
    ) {
      for (const entry of plan.repositories) {
        if (!['failed', 'skipped'].includes(entry.action)) {
          Object.assign(entry, {
            action: 'skipped',
            reason: 'Incomplete reviewed inventory.',
          });
        }
      }
      return plan;
    }
    await this.approve(plan, options);
    if (plan.organization && plan.organization.action !== 'already protected') {
      plan = await this.applyOrganization(plan, options);
      if (plan.organization?.action === 'failed') {
        return plan;
      }
    }
    return this.applyRepositories(plan, options);
  }

  async applyRepositories(plan, options) {
    const repositories = [];
    for (const entry of plan.repositories) {
      if (this.api.signal?.aborted) {
        repositories.push({
          ...entry,
          action: 'skipped',
          reason: 'Protection operation cancelled.',
          exitCode: EXIT_CODES.ABORTED,
        });
        continue;
      }
      try {
        repositories.push(
          plan.organization &&
            !plan.policy.defaultBranch &&
            entry.action !== 'skipped'
            ? {
                ...entry,
                changed: plan.organization.changed ?? false,
                verified: true,
                ...(await this.verifyRepository(entry, plan.policy)),
              }
            : await this.applyRepository(entry, plan, options)
        );
      } catch (error) {
        if (
          error.exitCode === EXIT_CODES.ABORTED &&
          !this.api.signal?.aborted
        ) {
          throw error;
        }
        repositories.push({ ...entry, ...failure(error) });
      }
    }
    return { ...plan, repositories };
  }
}

/** Plan and apply branch protections; bulk runs and updates need confirm. */
export function createProtectionManager(options) {
  return new ProtectionManager(options);
}

function validateCleanup(options) {
  if (options.includeLiveBranches && !options.cleanupClassic) {
    throw new CliError(
      '--include-live-branches requires --cleanup-classic.',
      EXIT_CODES.USAGE
    );
  }
  if (options.cleanupClassic && !options.defaultBranch) {
    throw new CliError(
      '--cleanup-classic requires --default-branch.',
      EXIT_CODES.USAGE
    );
  }
}
