import { pages } from '../github/discovery.js';
import { repoPath } from '../github/rest.js';
import { workflowSource } from '../secrets/workflows.js';
import { observeGuard, workflowGuards } from './secret-guards.js';
import { isWorkflowFile } from './workflows.js';

// Only keep names, and never interpret a hidden or partial inventory as empty.
async function inventory(rest, path) {
  try {
    let total;
    const secrets = await pages(
      {
        request: async (url) => {
          const body = await rest.request(url);
          if (total !== undefined && body.total_count !== total) {
            throw new Error('Secret inventory changed');
          }
          total ??= body.total_count;
          return body;
        },
      },
      path,
      'secrets'
    );
    if (total !== undefined && total !== secrets.length) {
      return null;
    }
    const names = new Set(secrets.map((item) => item.name.toUpperCase()));
    return names.size === secrets.length && !names.has('') ? names : null;
  } catch {
    return null;
  }
}

async function secretState(ctx, definition, signal) {
  const { rest, repo, metadata, cache } = ctx;
  const { name, job } = definition;
  const base = repoPath(repo);
  const scopes = {};
  async function inspect(scope, path) {
    if (!cache.has(path)) {
      cache.set(path, await inventory(rest, path));
    }
    const names = cache.get(path);
    scopes[scope] = names
      ? names.has(name)
        ? 'present'
        : 'missing'
      : 'inaccessible';
  }
  const environment = job.environment?.name ?? job.environment;
  if (environment) {
    if (
      typeof environment !== 'string' ||
      environment.includes('${{') ||
      /^\.{1,2}$/.test(environment)
    ) {
      scopes.environment = 'inaccessible';
    } else {
      await inspect(
        'environment',
        `${base}/environments/${encodeURIComponent(environment)}/secrets`
      );
    }
  }
  await inspect('repository', `${base}/actions/secrets`);
  if (metadata.owner?.type !== 'User') {
    await inspect('inherited', `${base}/actions/organization-secrets`);
    if (
      scopes.inherited !== 'present' &&
      scopes.repository !== 'present' &&
      scopes.environment !== 'present'
    ) {
      await inspect(
        'organization',
        `/orgs/${encodeURIComponent(repo.owner)}/actions/secrets`
      );
    }
  }
  return { scopes, current: classify(scopes, signal) };
}

function classify(scopes, signal) {
  const effective = [scopes.environment, scopes.repository, scopes.inherited];
  let current = 'missing';
  if (effective.includes('present')) {
    current =
      signal === 'rejected'
        ? 'present-but-rejected'
        : 'present-but-unavailable';
  } else if (
    effective.includes('inaccessible') ||
    (scopes.organization && scopes.organization !== 'missing')
  ) {
    current = 'inaccessible';
  }
  return current;
}

async function branchTip({ rest, repo, base, metadata }) {
  const { sha } = await rest.request(
    `${repoPath(repo)}/commits/${encodeURIComponent(metadata.default_branch)}`
  );
  const tip = { sha, commitUrl: `${base}/commit/${sha}` };
  try {
    const checks = await rest.request(
      `${repoPath(repo)}/commits/${sha}/check-runs?per_page=1`
    );
    tip.checkRuns = checks.total_count;
  } catch {
    tip.checkRuns = null;
  }
  return tip;
}

async function observations(
  { repo, runs, rest, base },
  path,
  run,
  matches,
  jobs
) {
  const source = await workflowSource(
    rest,
    repo,
    path.split('/').at(-1),
    run.head_sha
  );
  const definitions = workflowGuards(source);
  if (!definitions.length) {
    return [];
  }
  jobs ??= await runs.jobs(repo, run.id);
  return definitions.flatMap((definition) => {
    const observed = observeGuard(definition, { jobs, run, base, matches });
    return observed ? [{ definition, observed }] : [];
  });
}

// A neighboring PR in time can be unrelated. Require the merge and PR head
// SHAs, the same workflow, YAML job key and guarded secret at both revisions.
async function previousChecks(ctx, path, run) {
  const { rest, repo, runs } = ctx;
  const pulls = await pages(
    rest,
    `${repoPath(repo)}/commits/${run.head_sha}/pulls`
  );
  const merged = pulls.filter(
    (pr) => pr.merge_commit_sha === run.head_sha && pr.head?.sha
  );
  if (merged.length !== 1) {
    return [];
  }
  const [pr] = merged;
  const [previous] = await runs.list(repo, {
    workflow: path,
    event: 'pull_request',
    headSha: pr.head.sha,
    limit: 1,
  });
  if (previous?.event !== 'pull_request' || previous.head_sha !== pr.head.sha) {
    return [];
  }
  const checks = await observations(ctx, path, previous, []);
  for (const check of checks) {
    check.observed.pullNumber = pr.number;
  }
  return checks;
}

function finding({ name, workflow, line, current, defaultRun: run }) {
  return {
    setting: 'actions-secret',
    context: name,
    current,
    required: 'available and accepted',
    fixable: false,
    resolved: false,
    reason: `After verifying configuration and access for ${name}, rerun only the affected job ${run.jobUrl}.`,
    evidence: [
      {
        kind: 'file',
        file: workflow,
        line,
        text: `Actions secret guard for ${name}`,
      },
      {
        kind: 'log',
        runId: run.runId,
        runUrl: run.runUrl,
        jobId: run.jobId,
        job: run.job,
        sha: run.sha,
        source: 'job-log',
        line: run.logLine,
        text: run.signal,
      },
    ],
  };
}

async function correlateRun(ctx, { path, run, jobs }) {
  const { entry, failures, log } = ctx;
  const matches = failures.find((f) => f.runId === run.id)?.matches;
  const checks = await observations(ctx, path, run, matches, jobs);
  if (!checks.length) {
    return;
  }
  log?.debug(
    `doctor: comparing ${checks.length} Actions secret guard(s) for run ${run.id}`
  );
  ctx.tip ??= await branchTip(ctx).catch(() => null);
  const previous = await previousChecks(ctx, path, run).catch(() => []);
  for (const { definition, observed } of checks) {
    const { key, name, line } = definition;
    const related = previous.filter(
      (p) => p.definition.key === key && p.definition.name === name
    );
    const detail = {
      workflow: path,
      line,
      name,
      jobKey: key,
      defaultRun: observed,
      tip: ctx.tip,
      pullRequest: related.length === 1 ? related[0].observed : undefined,
    };
    if (observed.signal) {
      Object.assign(
        detail,
        await secretState(ctx, definition, observed.signal)
      );
      entry.findings.push(finding(detail));
    }
    entry.actionsSecrets.push(detail);
  }
}

export async function correlateSecrets(ctx) {
  const { entry, latest, metadata } = ctx;
  entry.actionsSecrets = [];
  ctx.cache = new Map();
  ctx.base = `https://github.com/${entry.repository}`;
  for (const item of latest) {
    const { run, path } = item;
    if (
      !run.head_sha ||
      run.head_branch !== metadata.default_branch ||
      run.event === 'pull_request' ||
      !isWorkflowFile(path)
    ) {
      continue;
    }
    try {
      await correlateRun(ctx, item);
    } catch {
      entry.errors.push({
        source: 'actions-secrets',
        runId: run.id,
        error: `Cannot read workflow or job evidence for run ${run.id}.`,
      });
    }
  }
}
