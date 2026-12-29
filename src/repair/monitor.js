import { matchesTarget } from './evidence.js';
import { observe, pollActions } from '../github/polling.js';
import { GitHubApiError, repoPath } from '../github/rest.js';
import { JobsUnavailableError } from '../github/jobs.js';
import { repoSlug } from '../github/repo.js';

export function evidence(run = {}, jobs = []) {
  return {
    runId: run.id ?? null,
    runAttempt: run.run_attempt ?? null,
    runStatus: run.status ?? null,
    createdAt: run.created_at ?? null,
    startedAt: run.run_started_at ?? null,
    updatedAt: run.updated_at ?? null,
    sha: run.head_sha ?? null,
    conclusion: run.conclusion ?? null,
    runUrl: run.html_url ?? null,
    jobs: jobs.map((job) => ({
      id: job.id,
      name: job.name,
      status: job.status,
      conclusion: job.conclusion,
      url: job.html_url,
      steps: job.steps,
      runAttempt: job.run_attempt ?? null,
      sha: job.head_sha ?? null,
      discovery: job.discovery,
      runnerId: job.runner_id ?? null,
      runnerName: job.runner_name ?? null,
      startedAt: job.started_at ?? null,
      completedAt: job.completed_at ?? null,
    })),
  };
}

function acquired(job) {
  if (job.status === 'completed') {
    return false;
  }
  return (
    job.runner_id > 0 ||
    Boolean(job.runner_name) ||
    job.status === 'in_progress'
  );
}

// Never substitute the latest inventory here. It can contain successful jobs
// carried forward from earlier attempts. A failed read is not an empty queue.
async function activeJobs(rest, repo, run, headers, limited) {
  const path = `${repoPath(repo)}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`;
  const jobs = [];
  for (let page = 1; ; page++) {
    const data = await observe(
      rest,
      `${path}?per_page=100&page=${page}`,
      headers
    );
    if (
      !Array.isArray(data?.jobs) ||
      data.jobs.some(
        (job) =>
          !job?.status ||
          (job.run_attempt && job.run_attempt !== run.run_attempt) ||
          (job.run_id && job.run_id !== run.id) ||
          (job.head_sha && job.head_sha !== run.head_sha)
      )
    ) {
      return null;
    }
    jobs.push(...data.jobs);
    if (data.jobs.length < 100 || jobs.length === data.total_count) {
      return data.total_count === undefined || jobs.length === data.total_count
        ? jobs
        : null;
    }
    if (
      limited() ||
      jobs.length > data.total_count ||
      new Set(jobs.map((job) => job.id)).size !== jobs.length
    ) {
      return null;
    }
  }
}

async function snapshot(service, options, headers, limited) {
  const { repo, runId, previousAttempt, input, final } = options;
  const run = await service.runs.get(repo, runId, headers);
  const unknown = { run, jobs: [], acquisition: 'unavailable' };
  if (limited() || !run?.run_attempt || run.id !== runId) {
    return unknown;
  }
  if (final && !matchesTarget(run, input.workflow, options.expectedSha)) {
    // Stop immediately so finish() can report the mismatch without inspecting unrelated jobs.
    return { run, stable: true };
  }
  if (run.status === 'completed') {
    if (run.run_attempt <= previousAttempt) {
      return unknown;
    }
    if (!final) {
      return { run, stable: true };
    }
    return completedSnapshot(service, repo, run, headers, limited);
  }
  if (input.timeout === 0) {
    return unknown;
  }
  try {
    const jobs = await activeJobs(service.rest, repo, run, headers, limited);
    if (jobs) {
      return { run, jobs, acquisition: acquisitionStatus(jobs) };
    }
  } catch (error) {
    if (error.name === 'AbortError') {
      throw error;
    }
    headers(error);
    service.log?.debug(`Actions job acquisition unavailable for run ${runId}`);
  }
  return unknown;
}

export async function waitForRun(service, options) {
  const {
    repo,
    input,
    runId,
    deadline,
    previousAttempt = 0,
    names = [],
    expectedSha,
  } = options;
  const result = await pollActions({
    ...service,
    deadline,
    interval: input.interval,
    read: (headers, limited) =>
      snapshot(service, { ...options, previousAttempt }, headers, limited),
    accept: (value) => value.stable,
  }).catch((error) => {
    if (
      !options.final ||
      !(
        error instanceof JobsUnavailableError || error instanceof GitHubApiError
      )
    ) {
      throw error;
    }
    return {
      failure: error.evidence?.reason ?? error.code ?? `http-${error.status}`,
    };
  });
  const { run, jobs = [], acquisition = 'unavailable' } = result.value ?? {};
  const repository = repoSlug(repo);
  const resume = {
    repo: repository,
    workflow: input.workflow,
    runId,
    sha: expectedSha ?? run?.head_sha,
    previousAttempt,
    jobNames: names,
  };
  const details = {
    ...evidence(run, jobs),
    runId,
    runUrl:
      run?.html_url ?? `https://github.com/${repository}/actions/runs/${runId}`,
    resume,
  };
  if (result.accepted) {
    return { run, jobs, details };
  }
  const reason = result.failure ?? timeoutReason(run, result, acquisition);
  return {
    run,
    jobs,
    timeout: {
      ...details,
      status: result.failure ? 'infrastructure-unavailable' : 'timeout',
      success: false,
      reason,
      acquisition,
      nextAction:
        'Resume read-only monitoring of this run with repair monitor.',
    },
  };
}

async function completedSnapshot(service, repo, run, headers, limited) {
  const runId = run.id;
  const jobs = await service.runs.jobs(repo, runId, {
    attempt: run.run_attempt,
    onResponse: headers,
  });
  if (limited()) {
    return { run };
  }
  const after = await service.runs.get(repo, runId, headers);
  const stable = [
    'id',
    'head_sha',
    'run_attempt',
    'status',
    'conclusion',
    'path',
  ].every((key) => after[key] === run[key]);
  return { run: after, jobs: stable ? jobs : [], stable };
}

function timeoutReason(run, result, acquisition) {
  const stalled =
    run?.status === 'queued' &&
    result.unchanged > 0 &&
    ['no-jobs-yet', 'jobs-listed'].includes(acquisition);
  return result.limited
    ? 'rate-limited'
    : stalled
      ? 'stalled-queue'
      : 'active-attempt';
}

function acquisitionStatus(jobs) {
  if (!jobs.length) {
    return 'no-jobs-yet';
  }
  return jobs.some(acquired) ? 'runner-active' : 'jobs-listed';
}
