import { isDeepStrictEqual } from 'node:util';
import { CliError, EXIT_CODES } from '../exit-codes.js';
import { repositoryTarget } from '../github/discovery.js';
import { repoPath } from '../github/rest.js';
import { repoSlug } from '../github/repo.js';
import { createRunManager } from '../github/runs.js';
import { compareJobs } from '../github/progress.js';
import { pollActions } from '../github/polling.js';
import { evidence, waitForRun } from './monitor.js';
import { delay } from '../verification.js';
import { JobsUnavailableError, validJob } from '../github/jobs.js';
import {
  repairInput,
  monitorInput,
  matchesWorkflow,
  validateRun,
  codePrerequisites,
} from './evidence.js';

/** Verify the caller-selected workflow and retain final CI evidence. */
class RepairVerifier {
  pending = new Set();

  shared(options, execute) {
    for (const entry of this.pending) {
      if (isDeepStrictEqual(entry.options, options)) {
        return entry.promise;
      }
    }
    const entry = { options };
    entry.promise = execute().finally(() => this.pending.delete(entry));
    this.pending.add(entry);
    return entry.promise;
  }

  constructor({ rest, log, now = Date.now, sleep = delay }) {
    Object.assign(this, {
      rest,
      log,
      now,
      sleep,
      runs: createRunManager({ rest, log, sleep }),
    });
  }
  monitor(reference, options = {}) {
    return this.shared({ reference, options }, () =>
      this.monitorAvailable(reference, options)
    );
  }

  async monitorAvailable(reference, options) {
    const input = monitorInput(reference, options);
    const repo = repositoryTarget(input.repo);
    const result = await this.finish({
      repo,
      input,
      runId: input.runId,
      names: input.jobNames,
      expectedSha: input.sha,
      previousAttempt: input.previousAttempt,
      deadline: this.now() + input.timeout,
    });
    return { repository: repoSlug(repo), workflow: input.workflow, ...result };
  }

  async finish(options) {
    const { input, expectedSha, names, baseline } = options;
    const {
      run,
      jobs,
      timeout,
      details: final,
    } = await waitForRun(this, { ...options, final: true });
    const details = timeout ?? final;
    if (
      run &&
      ((expectedSha && run.head_sha !== expectedSha) ||
        !matchesWorkflow(run, input.workflow)) &&
      (input.newRunId || !timeout)
    ) {
      if (input.newRunId) {
        throw new CliError(
          'Caller-started run does not match the updated revision/workflow.',
          EXIT_CODES.VERIFICATION_FAILED
        );
      }
      return {
        ...details,
        status: 'verification-failed',
        success: false,
        reason: 'run-revision-or-workflow-mismatch',
      };
    }
    if (input.progress && baseline) {
      await addProgress(this.rest, options, details, run, jobs);
    }
    if (timeout) {
      return timeout;
    }
    const successful = verifiedJobs(run, jobs, names);
    return {
      status: successful ? 'success' : 'failure',
      success: successful,
      ...final,
    };
  }

  async expectedSha(repo, input, run) {
    if (input.codeChanged) {
      const commit = await this.rest.request(
        `${repoPath(repo)}/commits/${encodeURIComponent(input.revision.ref)}`
      );
      if (commit?.sha !== input.revision.sha || commit.sha === run.head_sha) {
        throw new CliError(
          'The revision must resolve to the updated workflow SHA.',
          EXIT_CODES.VERIFICATION_FAILED
        );
      }
      return commit.sha;
    }
    if (input.revision && input.revision.sha !== run.head_sha) {
      throw new CliError(
        'A changed revision requires a verified workflow change.',
        EXIT_CODES.USAGE
      );
    }
    return run.head_sha;
  }
  verify(options) {
    return this.shared({ verify: options }, () => this.verifySelected(options));
  }

  async verifySelected(options) {
    try {
      return await this.verifyAvailable(options);
    } catch (error) {
      if (!(error instanceof JobsUnavailableError)) {
        throw error;
      }
      return { workflow: options.workflow, ...error.evidence, success: false };
    }
  }
  async selectedJobs(repo, run, jobs, ids) {
    const originals = [];
    const selected = [];
    for (const id of ids) {
      let original = jobs.find((job) => job.id === id);
      if (!original) {
        try {
          original = await this.runs.job(repo, id);
        } catch (error) {
          if (error.status === 404) {
            throw new CliError(
              'Affected job evidence does not identify a failed job in this run.',
              EXIT_CODES.USAGE
            );
          }
          throw new JobsUnavailableError(
            repo,
            run.id,
            'selected-job-unavailable',
            run
          );
        }
        if (!validJob(original, repo, run, id)) {
          throw new JobsUnavailableError(
            repo,
            run.id,
            'selected-job-provenance-mismatch',
            run
          );
        }
      }
      const matching = jobs.filter((job) => job.name === original.name);
      if (matching.length !== 1) {
        throw new JobsUnavailableError(
          repo,
          run.id,
          'ambiguous-selected-job',
          run
        );
      }
      originals.push(original);
      selected.push(matching[0]);
    }
    return {
      originals,
      current: [...new Map(selected.map((job) => [job.id, job])).values()],
    };
  }
  async verifyAvailable(options) {
    const input = repairInput(options);
    const repo = repositoryTarget(input.repo);
    const location = { repository: repoSlug(repo), workflow: input.workflow };
    if (!input.changes.some((change) => change.changed)) {
      return {
        ...location,
        status: 'skipped',
        success: false,
        reason: 'no-changes',
      };
    }
    const deadline = this.now() + input.timeout;
    const { run, timeout } = await waitForRun(this, {
      repo,
      input,
      runId: input.runId,
      deadline,
    });
    if (timeout) {
      return { ...location, ...timeout };
    }
    const jobs = await this.runs.jobs(repo, input.runId);
    const { originals, current } = await this.selectedJobs(
      repo,
      run,
      jobs,
      input.jobIds
    );
    const selected = current.filter((job) => job.conclusion !== 'success');
    const baseline = {
      run,
      jobs: originals,
      names: current.map((job) => job.name),
    };
    if (input.progress && (input.dryRun || !selected.length)) {
      location.progress = await compareJobs({
        rest: this.rest,
        repo,
        before: baseline,
        after: { run, jobs },
        names: baseline.names,
      });
    }
    if (!selected.length) {
      return {
        ...location,
        status: 'skipped',
        success: false,
        reason: 'jobs-no-longer-failed',
        ...evidence(run, jobs),
      };
    }
    if (
      !validateRun(run, jobs, {
        ...input,
        jobIds: selected.map((job) => job.id),
      })
    ) {
      return {
        ...location,
        status: 'skipped',
        success: false,
        reason: 'run-no-longer-failed',
        ...evidence(run, jobs),
      };
    }
    const names = selected.map((job) => job.name);
    const expectedSha = await this.expectedSha(repo, input, run);
    const prerequisites = await codePrerequisites(
      this.rest,
      repo,
      input,
      expectedSha
    );
    const blocked = unmetPrerequisites(input, prerequisites, location);
    if (blocked) {
      return blocked;
    }
    if (input.dryRun) {
      return dryRun({ location, run, selected, input, names, expectedSha });
    }
    const context = {
      repo,
      input,
      baseline: { ...baseline, names },
      names,
      expectedSha,
      deadline,
    };
    this.log?.debug(
      `repair: verified changes; checking ${input.workflow} at ${expectedSha}`
    );
    const result = input.newRunId
      ? await this.monitorNew(context)
      : input.codeChanged
        ? await this.dispatch(context)
        : await this.rerun(context);
    return { ...location, ...result };
  }
  monitorNew({ repo, input, expectedSha, names, deadline, baseline }) {
    return this.finish({
      repo,
      input,
      runId: input.newRunId,
      previousAttempt: 0,
      baseline,
      expectedSha,
      names: input.jobNames ?? names,
      deadline,
    });
  }

  async dispatch({ repo, input, expectedSha, names, deadline, baseline }) {
    const base = `${repoPath(repo)}/actions/workflows/${encodeURIComponent(input.workflow)}`;
    const previous = new Set(
      (
        await this.runs.list(repo, {
          workflow: input.workflow,
          event: 'workflow_dispatch',
        })
      ).map((entry) => entry.id)
    );
    const dispatched = await this.rest.request(`${base}/dispatches`, {
      method: 'POST',
      body: {
        ref: input.revision.ref,
        inputs: input.inputs ?? {},
        return_run_details: true,
      },
    });
    const located = dispatched?.workflow_run_id
      ? { accepted: true, value: { id: dispatched.workflow_run_id } }
      : await pollActions({
          ...this,
          deadline,
          interval: input.interval,
          read: async (onResponse) => {
            const candidates = (
              await this.runs.list(repo, {
                workflow: input.workflow,
                event: 'workflow_dispatch',
                onResponse,
              })
            ).filter(
              (entry) =>
                !previous.has(entry.id) && entry.head_sha === expectedSha
            );
            // Ambiguous concurrent dispatches cannot be attributed to this repair.
            return candidates.length === 1 ? candidates[0] : null;
          },
          accept: Boolean,
        });
    if (!located.accepted) {
      return {
        status: 'timeout',
        success: false,
        reason: 'dispatched-run-not-observed',
        sha: expectedSha,
      };
    }
    return this.finish({
      repo,
      input,
      runId: located.value.id,
      previousAttempt: 0,
      baseline,
      expectedSha,
      names: input.jobNames ?? names,
      deadline,
    });
  }

  async rerun({ repo, input, names, expectedSha, deadline, baseline }) {
    // Job reruns include normal dependents; never widen to every failed job.
    const attempts = [];
    for (const name of names) {
      const { run: current, timeout } = await waitForRun(this, {
        repo,
        input,
        runId: input.runId,
        expectedSha,
        names,
        deadline,
      });
      if (timeout) {
        return { ...timeout, attempts };
      }
      if (
        current.head_sha !== expectedSha ||
        !matchesWorkflow(current, input.workflow)
      ) {
        throw new JobsUnavailableError(
          repo,
          input.runId,
          'run-changed-before-rerun',
          current
        );
      }
      const latestJobs = await this.runs.jobs(repo, input.runId);
      const matching = latestJobs.filter((item) => item.name === name);
      if (matching.length !== 1) {
        throw new JobsUnavailableError(
          repo,
          input.runId,
          'ambiguous-selected-job',
          current
        );
      }
      const job = matching[0];
      if (job.conclusion === 'success') {
        continue;
      }
      if (
        job.status !== 'completed' ||
        !['failure', 'timed_out', 'cancelled'].includes(job.conclusion) ||
        current.status !== 'completed' ||
        (attempts.length > 0 && this.now() >= deadline)
      ) {
        return {
          status: 'timeout',
          success: false,
          attempts,
          ...evidence(current, latestJobs),
        };
      }
      const before = await this.runs.get(repo, input.runId);
      verifyRerun({ before, current, expectedSha, job, repo, input });
      await this.rest.request(
        `${repoPath(repo)}/actions/jobs/${job.id}/rerun`,
        { method: 'POST' }
      );
      const result = await this.finish({
        repo,
        input,
        runId: input.runId,
        baseline: { ...baseline, names: [name] },
        previousAttempt: current.run_attempt,
        expectedSha,
        names: [name],
        deadline,
      });
      attempts.push(result);
      if (
        !['success', 'failure'].includes(result.status) ||
        !result.jobs.some(
          (item) => item.name === name && item.conclusion === 'success'
        )
      ) {
        return combineAttempts(result, attempts);
      }
    }
    return combineAttempts(
      attempts.at(-1) ?? {
        status: 'skipped',
        success: false,
        reason: 'jobs-no-longer-failed',
      },
      attempts
    );
  }
}

export function createRepairVerifier(options = {}) {
  return new RepairVerifier(options);
}

function unmetPrerequisites(input, prerequisites, location) {
  const noTrigger =
    input.codeChanged && !prerequisites.dispatch && !input.newRunId;
  if (prerequisites.missing.length || noTrigger) {
    return {
      ...location,
      status: 'prerequisite',
      success: false,
      prerequisites: prerequisites.missing,
      reason: noTrigger
        ? 'new-revision-needs-workflow-dispatch-or-caller-started-run'
        : 'workflow-job-permissions',
    };
  }
}

function verifyRerun({ before, current, expectedSha, job, repo, input }) {
  if (
    before.status !== 'completed' ||
    before.run_attempt !== current.run_attempt ||
    before.head_sha !== expectedSha ||
    (job.discovery && job.discovery.runAttempt !== current.run_attempt)
  ) {
    throw new JobsUnavailableError(
      repo,
      input.runId,
      'run-changed-before-rerun',
      before
    );
  }
}

function combineAttempts(result, attempts) {
  const progress = attempts.flatMap((attempt) => attempt.progress ?? []);
  return { ...result, attempts, ...(progress.length ? { progress } : {}) };
}

function dryRun({ location, run, selected, input, names, expectedSha }) {
  return {
    ...location,
    ...evidence(run, selected),
    ...(input.newRunId
      ? {
          resume: {
            repo: location.repository,
            workflow: input.workflow,
            runId: input.newRunId,
            sha: expectedSha,
            previousAttempt: 0,
            jobNames: input.jobNames ?? names,
          },
        }
      : {}),
    status: 'dry-run',
    success: false,
    sha: expectedSha,
    operation: input.newRunId
      ? 'monitor'
      : input.codeChanged
        ? 'dispatch'
        : 'rerun-affected-jobs',
  };
}

async function addProgress(rest, options, details, run, jobs) {
  if (
    details.reason === 'rate-limited' ||
    details.status === 'infrastructure-unavailable'
  ) {
    return;
  }
  const { baseline, repo, names, previousAttempt } = options;
  details.progress = await compareJobs({
    rest,
    repo,
    before: baseline,
    after:
      run && run.run_attempt > previousAttempt
        ? { run, jobs, attempt: run.run_attempt }
        : null,
    names: baseline.names,
    afterNames: names,
  });
}

function verifiedJobs(run, jobs, names) {
  return (
    jobs.length > 0 &&
    run.conclusion === 'success' &&
    jobs.every(
      (job) =>
        (job.run_attempt === undefined ||
          job.run_attempt === run.run_attempt) &&
        (job.head_sha === undefined || job.head_sha === run.head_sha)
    ) &&
    names.every((name) => {
      const matching = jobs.filter((job) => job.name === name);
      return (
        matching.length === 1 &&
        matching[0].status === 'completed' &&
        matching[0].conclusion === 'success'
      );
    })
  );
}
