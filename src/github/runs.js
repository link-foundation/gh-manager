import { CliError, EXIT_CODES } from '../exit-codes.js';
import { repoPath } from './rest.js';
import { repoSlug } from './repo.js';
import {
  pages,
  repositoryTarget,
  expressions,
  matchingLines,
} from './discovery.js';
import { createRepoManager } from './repos.js';
import { expiredRun, unavailableLogs, validateRetentionDays } from './logs.js';
import { runProgress } from './progress.js';
import { observe } from './polling.js';
import { failureReport } from './failure-report.js';
import { retryJobRead } from './job-reader.js';
import { discoverJobs, JobsUnavailableError } from './jobs.js';

function runTarget(run, repo) {
  const url = String(run).match(
    /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/actions\/runs\/(\d+)\/?$/
  );
  const id = Number(url ? url[3] : run);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new CliError(
      'Supply a positive run ID or GitHub Actions run URL.',
      EXIT_CODES.USAGE
    );
  }
  return { id, repo: repositoryTarget(url ? `${url[1]}/${url[2]}` : repo) };
}

/** Stable Actions discovery service. Log results contain matched, redacted lines. */
export function createRunManager({ rest, log, now = Date.now, sleep } = {}) {
  const manager = {
    list: (target, options) => listRuns(rest, log, target, options),
    get(target, id, onResponse) {
      return observe(
        rest,
        `${repoPath(repositoryTarget(target))}/actions/runs/${id}`,
        onResponse
      );
    },
    jobs(target, id, options = {}) {
      validateJobIds(id, options.attempt);
      return discoverJobs({
        ...options,
        rest: jobClient(rest, options),
        repo: repositoryTarget(target),
        id,
        sleep,
        log,
        now,
      });
    },
    job(target, id) {
      return retryJobRead(
        () =>
          rest.request(
            `${repoPath(repositoryTarget(target))}/actions/jobs/${id}`
          ),
        { sleep, log, rest }
      );
    },
    progress(target, id, options) {
      validateJobIds(id);
      return runProgress(manager, rest, repositoryTarget(target), id, options);
    },
    jobLog(target, id) {
      const path = `${repoPath(repositoryTarget(target))}/actions/jobs/${id}/logs`;
      log?.debug(`runs API: GET ${path}`);
      return rest.text(path);
    },
    async logs(run, { repo, grep = [], failedOnly = false, onJobs } = {}) {
      expressions(grep);
      const target = runTarget(run, repo);
      const runUrl = `https://github.com/${repoSlug(target.repo)}/actions/runs/${target.id}`;
      const lines = [];
      const location = {
        repository: repoSlug(target.repo),
        runId: target.id,
        runUrl,
      };
      let jobs = null;
      try {
        jobs = await manager.jobs(target.repo, target.id);
      } catch (error) {
        if (error instanceof JobsUnavailableError) {
          return [{ ...location, ...error.evidence, url: runUrl }];
        }
        const unavailable = unavailableLogs(error.status, error.path);
        if (!unavailable) {
          throw error;
        }
        return [{ ...location, ...unavailable, url: runUrl }];
      } finally {
        onJobs?.(jobs);
      }
      for (const job of jobs) {
        if (failedOnly && job.conclusion !== 'failure') {
          continue;
        }
        const source = await manager.jobLog(target.repo, job.id);
        if (typeof source !== 'string') {
          lines.push({
            ...location,
            ...source,
            url: runUrl,
            jobId: job.id,
            job: job.name,
          });
          continue;
        }
        for (const line of matchingLines(source, grep)) {
          lines.push({
            repository: repoSlug(target.repo),
            runId: target.id,
            runUrl,
            jobId: job.id,
            job: job.name,
            jobAttempt: job.run_attempt ?? null,
            sha: job.head_sha ?? null,
            source: 'job-log',
            ...line,
          });
        }
      }
      return lines;
    },
    async failuresForRepository(target, options = {}) {
      const { grep = [], onRun } = options;
      const {
        target: repo,
        branch,
        workflows,
      } = await repositoryWorkflows(rest, target, {
        branch: options.branch,
        includeWorkflow: options.includeWorkflow,
        log,
      });
      const findings = [];
      for (const workflow of workflows) {
        try {
          const finding = await workflowFailure(manager, repo, workflow, {
            branch,
            grep,
            retentionDays: Infinity,
            now,
            failedOnly: true,
            onRun,
          });
          if (finding) {
            findings.push(finding);
          }
        } catch (error) {
          findings.push({
            repository: repoSlug(repo),
            workflow: workflow.path,
            status: 'unknown',
            reason: 'workflow-error',
            error: error.message,
          });
        }
      }
      return findings;
    },
    async failures(options) {
      return (await scanFailures(manager, { rest, log, now }, options))
        .findings;
    },
    async failureReport(options) {
      const { findings, repos } = await scanFailures(
        manager,
        { rest, log, now },
        options
      );
      return failureReport(findings, repos);
    },
  };
  return manager;
}

async function repositoryWorkflows(
  rest,
  spec,
  { branch, includeWorkflow, log }
) {
  const target = repositoryTarget(spec);
  branch ??= (await rest.request(repoPath(target))).default_branch;
  if (!branch) {
    throw new CliError('GitHub did not return a default branch.');
  }
  const workflows = await pages(
    rest,
    `${repoPath(target)}/actions/workflows`,
    'workflows'
  );
  const unique = new Map();
  for (const workflow of workflows) {
    if (includeWorkflow && !includeWorkflow(workflow.path)) {
      log?.debug(`runs: skipping workflow ${workflow.path}`);
      continue;
    }
    unique.set(workflow.id ?? workflow.path, workflow);
  }
  return { target, branch, workflows: unique.values() };
}

// GitHub-generated workflows have display paths but no workflow filename.
function workflowSelector({ path, id }) {
  if (path && !path.startsWith('dynamic/')) {
    return path;
  }
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new CliError('GitHub did not return a workflow ID.');
  }
  return String(id);
}

async function workflowFailure(manager, target, workflow, options) {
  const { branch, grep, retentionDays, now, failedOnly } = options;
  const [latest] = await manager.list(target, {
    workflow: workflowSelector(workflow),
    branch,
    limit: 1,
  });
  if (!latest) {
    return null;
  }
  if (latest.conclusion !== 'failure') {
    options.onRun?.(latest, workflow.path);
    return null;
  }
  const location = {
    repository: repoSlug(target),
    workflow: workflow.path,
    runId: latest.id,
    runUrl: latest.html_url,
    runAttempt: latest.run_attempt,
    sha: latest.head_sha,
  };
  if (expiredRun(latest, retentionDays, now)) {
    return {
      ...location,
      status: 'unknown',
      reason: 'logs-expired',
      matches: [],
    };
  }
  const results = await manager.logs(latest.id, {
    repo: target,
    grep,
    failedOnly,
    onJobs: (jobs) => options.onRun?.(latest, workflow.path, jobs),
  });
  const missing = results.filter((entry) => entry.status);
  const matches = results.filter((entry) => !entry.status);
  if (!missing.length && !matches.length) {
    return null;
  }
  return {
    ...location,
    status: missing.length ? 'unknown' : 'failure',
    ...(missing.length
      ? {
          reason: missing[0].status,
          unavailableLogs: missing,
          ...(missing[0].status === 'infrastructure-unavailable'
            ? { nextAction: missing[0].nextAction, error: missing[0].reason }
            : {}),
        }
      : {}),
    matches,
  };
}

async function scanFailures(
  manager,
  { rest, log, now },
  {
    org,
    grep = [],
    includeArchived = false,
    includeForks = false,
    retentionDays = 90,
  } = {}
) {
  expressions(grep);
  validateRetentionDays(retentionDays);
  const findings = [];
  const repos = await createRepoManager({ rest, log }).list({
    org,
    includeArchived,
    includeForks,
  });
  for (const [index, repo] of repos.entries()) {
    log?.progress?.(
      `${index}/${repos.length} repositories: scanning ${repo.full_name}`
    );
    try {
      const { target, branch, workflows } = await repositoryWorkflows(
        rest,
        repo.full_name,
        { branch: repo.default_branch }
      );
      for (const workflow of workflows) {
        try {
          const finding = await workflowFailure(manager, target, workflow, {
            branch,
            grep,
            retentionDays,
            now,
          });
          if (finding) {
            findings.push(finding);
          }
        } catch (error) {
          findings.push({
            repository: repo.full_name,
            workflow: workflow.path,
            status: 'unknown',
            reason: 'repository-error',
            error: error.message,
          });
        }
      }
    } catch (error) {
      findings.push({
        repository: repo.full_name,
        status: 'unknown',
        reason: 'repository-error',
        error: error.message,
      });
    }
  }
  const errors = new Set(
    findings.filter((entry) => entry.error).map((entry) => entry.repository)
  ).size;
  log?.progress?.(
    `${repos.length}/${repos.length} repositories complete; ${errors} repository error(s).`
  );
  return { findings, repos };
}

function validateJobIds(id, attempt) {
  if (
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    (attempt !== undefined && (!Number.isSafeInteger(attempt) || attempt <= 0))
  ) {
    throw new CliError(
      'Supply positive run and attempt IDs.',
      EXIT_CODES.USAGE
    );
  }
}

function runFilters(filters) {
  return Object.fromEntries(
    Object.entries(filters).filter(([, value]) => value !== undefined)
  );
}

function listRuns(
  rest,
  log,
  target,
  { workflow, branch, status, event, headSha, limit, onResponse } = {}
) {
  const base = `${repoPath(repositoryTarget(target))}/actions`;
  const path = workflow
    ? `${base}/workflows/${encodeURIComponent(workflow.replace(/^\.github\/workflows\//, ''))}/runs`
    : `${base}/runs`;
  const query = runFilters({ branch, status, event, head_sha: headSha });
  log?.debug(`runs API: GET ${path}`);
  return pages(readerFor(rest, onResponse), path, 'workflow_runs', {
    query,
    limit,
  });
}

function readerFor(rest, onResponse) {
  return onResponse
    ? {
        readRetries: rest.readRetries,
        request: (path) => observe(rest, path, onResponse),
      }
    : rest;
}

// A caller with its own cancellation or progress stream needs an independent GET.
function jobClient(
  rest,
  { signal, deadline, timeoutMs, onProgress, onResponse }
) {
  if (
    signal ||
    deadline !== undefined ||
    timeoutMs !== undefined ||
    onProgress
  ) {
    return rest;
  }
  return readerFor(rest, onResponse);
}
