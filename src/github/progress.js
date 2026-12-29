import { CliError, EXIT_CODES } from '../exit-codes.js';
import { AmbiguousWorkflowError, calledTarget } from '../secrets/reusable.js';
import { workflowDocument, workflowSource } from '../secrets/workflows.js';
import { redactLine } from './discovery.js';
import { repoSlug } from './repo.js';
import { repoPath } from './rest.js';

const unavailable = { status: 'unavailable' };
const ambiguous = { status: 'ambiguous' };
const failed = (step) =>
  ['failure', 'timed_out', 'cancelled'].includes(step.conclusion);

function unique(items) {
  if (items.length !== 1) {
    return items.length ? ambiguous : unavailable;
  }
  return items[0];
}

async function optional(read) {
  try {
    return await read();
  } catch (error) {
    if (error.name === 'AbortError') {
      throw error;
    }
    return null;
  }
}

function cached(cache, key, read) {
  if (!cache.has(key)) {
    cache.set(key, optional(read));
  }
  return cache.get(key);
}

// A run's referenced_workflows list is unordered and can include siblings.
// Follow only a unique static job prefix at each pinned caller revision.
async function identity({ rest, repo, cache }, run, name) {
  const file = run.path?.split('@')[0].split('/').pop();
  const parts = name.split(' / ');
  if (!file || !run.head_sha || parts.length > 10) {
    return unavailable;
  }
  let target = { repo, file, ref: run.head_sha };
  const chain = [];
  const references = run.referenced_workflows ?? [];
  for (const part of parts.slice(0, -1)) {
    const key = `${repoSlug(target.repo)}/${target.file}@${target.ref}`;
    const doc = await cached(cache, key, async () =>
      workflowDocument(
        await workflowSource(rest, target.repo, target.file, target.ref)
      )
    );
    const matches = Object.entries(doc?.jobs ?? {}).filter(
      ([id, job]) => (job?.name ?? id) === part
    );
    if (matches.length !== 1) {
      return matches.length ? ambiguous : unavailable;
    }
    const [id, job] = matches[0];
    let next;
    try {
      next = calledTarget(job.uses, target.repo, target.ref, references, true);
    } catch (error) {
      return error instanceof AmbiguousWorkflowError ? ambiguous : unavailable;
    }
    const path = `${repoSlug(next.repo)}/.github/workflows/${next.file}`;
    const recorded = references.filter(
      (entry) => entry.path.split('@')[0] === path
    );
    if (recorded.length && !recorded.some((entry) => entry.sha === next.ref)) {
      return ambiguous;
    }
    chain.push({ callerJob: id, path, sha: next.ref });
    target = next;
  }
  return { status: 'available', chain };
}

function checkId(repo, job) {
  const match = job.check_run_url?.match(
    /^https:\/\/api\.github\.com(\/repos\/[^/]+\/[^/]+)\/check-runs\/(\d+)$/i
  );
  if (match && match[1].toLowerCase() === repoPath(repo).toLowerCase()) {
    return Number(match[2]);
  }
  return job.discovery?.checkRunId;
}

function redact(text) {
  return redactLine(String(text ?? ''))
    .replace(/(https?:\/\/[^\s?]+)\?\S+/gi, '$1?[REDACTED]')
    .slice(0, 1000);
}

async function annotations({ rest, repo, cache }, job) {
  const id = checkId(repo, job);
  if (!Number.isSafeInteger(id) || id < 1) {
    return unavailable;
  }
  const path = `${repoPath(repo)}/check-runs/${id}/annotations?per_page=100`;
  const items = await cached(cache, path, () => rest.request(path));
  if (!Array.isArray(items)) {
    return unavailable;
  }
  return {
    status: items.length === 100 ? 'possibly-truncated' : 'available',
    checkRunId: id,
    failures: items
      .filter((item) => item.annotation_level === 'failure')
      .map((item) => ({
        path: redact(item.path),
        line: item.start_line,
        title: redact(item.title),
        message: redact(item.message),
      })),
  };
}

function stepEvidence(steps) {
  if (
    !Array.isArray(steps) ||
    !steps.length ||
    steps.some((step) => !step?.name || !Number.isSafeInteger(step.number))
  ) {
    return { ...unavailable, steps: [] };
  }
  const duplicate = ['name', 'number'].some(
    (key) => new Set(steps.map((step) => step[key])).size < steps.length
  );
  return {
    status: duplicate ? 'ambiguous' : 'available',
    steps: steps.map(({ name, number, status, conclusion }) => ({
      name,
      number,
      status,
      conclusion,
    })),
  };
}

async function attemptRun(context, run, attempt) {
  if (attempt === run.run_attempt) {
    return run;
  }
  const path = `${repoPath(context.repo)}/actions/runs/${run.id}/attempts/${attempt}`;
  const historical = await cached(context.cache, path, () =>
    context.rest.request(path)
  );
  if (
    historical?.id === run.id &&
    historical.run_attempt === attempt &&
    historical.head_sha === run.head_sha
  ) {
    return historical;
  }
  // Caller revision is invariant across reruns, reusable refs may be different.
  return { ...run, run_attempt: attempt, referenced_workflows: undefined };
}

async function snapshot(context, source, name) {
  if (!source || !name) {
    return unavailable;
  }
  const job = unique(source.jobs.filter((item) => item.name === name));
  if (!job.id) {
    return job.status === 'ambiguous' ? ambiguous : unavailable;
  }
  const attempt = job.run_attempt ?? source.attempt ?? source.run.run_attempt;
  if (mismatch(job, source, attempt)) {
    return unavailable;
  }
  const original = await attemptRun(context, source.run, attempt);
  const run = { ...original, referenced_workflows: references(original) };
  const { status, steps } = stepEvidence(job.steps);
  return {
    status,
    steps,
    jobId: job.id,
    jobName: job.name,
    conclusion: job.conclusion,
    runId: run.id,
    attempt,
    sha: run.head_sha,
    workflowPath: run.path,
    caller: repoSlug(context.repo),
    event: run.event,
    branch: run.head_branch,
    referencedWorkflows:
      run.referenced_workflows?.map(({ path, sha, ref }) => ({
        path,
        sha,
        ref,
      })) ?? null,
    workflow: await identity(context, run, name),
    annotations: await annotations(context, job),
  };
}

function references(run) {
  const entries = run.referenced_workflows;
  return Array.isArray(entries) &&
    entries.every(
      (entry) =>
        typeof entry?.path === 'string' && typeof entry.sha === 'string'
    )
    ? entries
    : undefined;
}

function mismatch(job, source, attempt) {
  return (
    !Number.isSafeInteger(attempt) ||
    attempt < 1 ||
    attempt > source.run.run_attempt ||
    (source.attempt && source.attempt !== attempt) ||
    (job.run_id !== undefined && job.run_id !== source.run.id) ||
    (job.head_sha !== undefined && job.head_sha !== source.run.head_sha)
  );
}

function delta(before, after) {
  if (before.status !== 'available' || after.status !== 'available') {
    return before.status === 'ambiguous' || after.status === 'ambiguous'
      ? ambiguous
      : unavailable;
  }
  const old = new Map(before.steps.map((step) => [step.name, step]));
  const current = new Map(after.steps.map((step) => [step.name, step]));
  const failures = after.steps.filter(failed);
  const recoveredSteps = after.steps.filter(
    (step) =>
      step.conclusion === 'success' &&
      old.has(step.name) &&
      failed(old.get(step.name))
  );
  const remainingFailures = failures.filter(
    (step) => old.has(step.name) && failed(old.get(step.name))
  );
  const newFailures = failures.filter(
    (step) => !old.has(step.name) || !failed(old.get(step.name))
  );
  const unresolved = before.steps.filter(
    (step) =>
      failed(step) &&
      !['success', 'failure', 'timed_out', 'cancelled'].includes(
        current.get(step.name)?.conclusion
      )
  );
  return {
    status: 'available',
    recoveredSteps,
    remainingFailures,
    newFailures,
    unresolved,
  };
}

export async function compareJobs({
  rest,
  repo,
  before,
  after,
  names,
  afterNames = names,
}) {
  const context = { rest, repo, cache: new Map() };
  const progress = [];
  for (const [index, name] of names.entries()) {
    const target =
      names.length === afterNames.length
        ? afterNames[index]
        : afterNames.find((item) => item === name);
    const prior = await snapshot(context, before, name);
    const latest = await snapshot(context, after, target);
    progress.push({
      name,
      before: prior,
      after: latest,
      ...delta(prior, latest),
    });
  }
  return progress;
}

export async function runProgress(
  manager,
  rest,
  repo,
  id,
  { jobNames, beforeAttempt, afterAttempt } = {}
) {
  validateNames(jobNames);
  const run = await manager.get(repo, id);
  if (
    !Number.isSafeInteger(run?.run_attempt) ||
    run.run_attempt < 1 ||
    run.id !== id
  ) {
    return jobNames.map((name) => ({
      name,
      ...unavailable,
      before: unavailable,
      after: unavailable,
    }));
  }
  const { before, after } = attemptRange(run, beforeAttempt, afterAttempt);
  const read = async (attempt) => ({
    run,
    attempt,
    jobs: (await optional(() => manager.jobs(repo, id, { attempt }))) ?? [],
  });
  return compareJobs({
    rest,
    repo,
    names: jobNames,
    before: before ? await read(before) : null,
    after: await read(after),
  });
}

function validateNames(jobNames) {
  if (
    !Array.isArray(jobNames) ||
    !jobNames.length ||
    jobNames.some((name) => typeof name !== 'string' || !name)
  ) {
    throw new CliError('Select at least one job name.', EXIT_CODES.USAGE);
  }
}

function attemptRange(run, beforeAttempt, afterAttempt) {
  const after = afterAttempt ?? run.run_attempt;
  const before = beforeAttempt ?? after - 1;
  if (
    !Number.isSafeInteger(after) ||
    after < 1 ||
    after > run.run_attempt ||
    !Number.isSafeInteger(before) ||
    before < (beforeAttempt === undefined ? 0 : 1) ||
    before >= after
  ) {
    throw new CliError(
      'Supply ordered attempts belonging to this run.',
      EXIT_CODES.USAGE
    );
  }
  return { before, after };
}
