import { describe, it } from 'test-anywhere';
import assert from 'node:assert/strict';
import {
  createRepairVerifier,
  createRunManager,
  workflowProducers,
} from '../src/index.js';
import { actionsApi } from './fixtures/actions-api.js';
import { apiCommand } from './fixtures/cli.js';
import {
  recoveryInput,
  recoveryJob,
  recoverySha,
  recoveryBase as base,
} from './fixtures/job-recovery-api.js';

const name = 'prepare-release / authenticate';
const source = `on: push
jobs:
  prepare-release:
    uses: $/.github/workflows/shared.yml
`;
const shared = 'acme/one/.github/workflows/shared.yml';
const runPath = `${base}/actions/runs/1`;
const selection = { jobNames: [name] };

function attempt(id, number, conclusions) {
  return {
    ...recoveryJob(id, name, number),
    check_run_url: `https://api.github.com${base}/check-runs/${id}`,
    steps: ['Login', 'Exchange', 'Verify', 'Cleanup', 'Post'].map(
      (step, index) => ({
        name: step,
        number: index + 5,
        status: 'completed',
        conclusion: conclusions[index],
      })
    ),
  };
}
function fixture(initial = 2) {
  const prior = attempt(2, 1, [
    'failure',
    'failure',
    'skipped',
    'failure',
    'failure',
  ]);
  const latest = attempt(20, 2, [
    'success',
    'success',
    'failure',
    'failure',
    'skipped',
  ]);
  const notes = {
    body: [
      {
        annotation_level: 'failure',
        title: 'Bearer private',
        path: 'file',
        start_line: 8,
        message:
          'token=private {"password":"first private"} https://example.test/?signature=private',
        raw_details: 'private',
      },
      { annotation_level: 'notice', message: 'private' },
    ],
  };
  let current = initial;
  const jobs = [latest, recoveryJob(21, 'Unrelated', 2)];
  const api = actionsApi({
    conclusion: 'failure',
    source,
    routes: {
      [runPath]: () => ({ body: { ...api.run, run_attempt: current } }),
      [`${runPath}/jobs`]: () => ({
        body: { jobs: current === 1 ? [prior] : jobs },
      }),
      [`${runPath}/attempts/1`]: () => ({
        body: { ...api.run, run_attempt: 1 },
      }),
      [`${runPath}/attempts/1/jobs`]: { body: { jobs: [prior] } },
      [`${runPath}/attempts/2/jobs`]: { body: { jobs } },
      [`${base}/actions/jobs/2`]: { body: prior },
      [`${base}/check-runs/2/annotations`]: notes,
      [`${base}/check-runs/20/annotations`]: notes,
      [`POST ${base}/actions/jobs/2/rerun`]: () => {
        current = 2;
        return { status: 201 };
      },
    },
  });
  Object.assign(api.run, {
    head_sha: recoverySha,
    event: 'workflow_dispatch',
    referenced_workflows: [
      { path: 'acme/one/.github/workflows/sibling.yml', sha: recoverySha },
      { path: `${shared}@${recoverySha}`, sha: recoverySha },
    ],
  });
  return {
    ...api,
    jobs,
    prior,
    latest,
    runs: createRunManager({ rest: api.rest }),
  };
}

function verifyProgress(result, api) {
  const [change] = result;
  assert.equal(change.status, 'available');
  assert.equal(change.before.jobId, 2);
  assert.equal(change.after.jobId, 20);
  assert.equal(change.before.attempt, 1);
  assert.equal(change.after.attempt, 2);
  assert.equal(change.after.workflowPath, '.github/workflows/release.yml');
  assert.equal(change.after.event, 'workflow_dispatch');
  assert.equal(change.after.caller, 'acme/one');
  assert.equal(change.after.branch, 'main');
  assert.deepEqual(change.after.workflow.chain, [
    { callerJob: 'prepare-release', path: shared, sha: recoverySha },
  ]);
  assert.deepEqual(
    change.recoveredSteps.map((step) => step.number),
    [5, 6]
  );
  assert.equal(change.newFailures[0].name, 'Verify');
  assert.equal(change.remainingFailures[0].name, 'Cleanup');
  assert.equal(change.unresolved[0].name, 'Post');
  assert.equal(change.after.annotations.failures[0].line, 8);
  assert.ok(!JSON.stringify(result).includes('private'));
  assert.ok(
    !api.calls.some(
      (call) => call.path.includes('/logs') || call.path.includes('/21/')
    )
  );
}

describe('selected job progress', () => {
  it('compares two failed attempts without downloading logs or starting CI', async () => {
    const api = fixture();
    const progress = await api.runs.progress('acme/one', 1, selection);
    verifyProgress(progress, api);
    const result = await apiCommand(
      [
        'runs',
        'progress',
        'acme/one',
        '1',
        '--job',
        name,
        '--before-attempt',
        '1',
        '--after-attempt',
        '2',
        '--json',
      ],
      api
    );
    assert.deepEqual(
      JSON.parse(result.output),
      JSON.parse(JSON.stringify(progress))
    );
    assert.ok(api.calls.every((call) => call.method === 'GET'));
  });

  it('returns the same evidence for targeted repair with a replacement ID', async () => {
    const api = fixture(1);
    const result = await createRepairVerifier({ rest: api.rest }).verify({
      ...recoveryInput,
      progress: true,
    });
    verifyProgress(result.progress, api);
    assert.equal(result.status, 'failure');
    assert.equal(result.resume.previousAttempt, 1);
    assert.deepEqual(
      api.calls
        .filter((call) => call.method !== 'GET')
        .map((call) => call.path),
      [`${base}/actions/jobs/2/rerun`]
    );
  });

  for (const dryRun of [true, false]) {
    it(`preserves caller-stale evidence without replaying recovered work (dryRun=${dryRun})`, async () => {
      const api = fixture();
      if (!dryRun) {
        api.latest.conclusion = 'success';
      }
      const result = await createRepairVerifier({ rest: api.rest }).verify({
        ...recoveryInput,
        progress: true,
        dryRun,
      });
      verifyProgress(result.progress, api);
      assert.equal(result.status, dryRun ? 'dry-run' : 'skipped');
      assert.ok(api.calls.every((call) => call.method === 'GET'));
    });
  }

  it('makes ambiguous identities and missing steps explicit', async () => {
    const api = fixture();
    const read = async () =>
      (await api.runs.progress('acme/one', 1, selection))[0];
    api.jobs.push({ ...api.latest, id: 22 });
    assert.equal((await read()).status, 'ambiguous');
    api.jobs.pop();
    api.latest.steps[1].name = 'Login';
    assert.equal((await read()).status, 'ambiguous');
    delete api.latest.steps;
    const missing = await read();
    assert.equal(missing.status, 'unavailable');
    assert.equal(missing.after.jobId, 20);
    assert.equal(missing.recoveredSteps, undefined);
  });

  it('pins nested remote calls and refuses conflicting recorded revisions', async () => {
    const api = fixture();
    const remote = 'vendor/build/.github/workflows/tool.yml';
    const sha = 'b'.repeat(40);
    const nested = 'prepare-release / tool / authenticate';
    api.prior.name = nested;
    api.latest.name = nested;
    api.run.referenced_workflows.push({
      path: `${remote}@${sha}`,
      ref: 'refs/heads/main',
      sha,
    });
    const request = api.rest.request;
    api.rest.request = (path, options) => {
      if (path.includes('/contents/.github/workflows/shared.yml')) {
        assert.ok(path.endsWith(`?ref=${recoverySha}`));
        const yaml = `on: workflow_call\njobs:\n  tool:\n    uses: ${remote}@main\n`;
        return {
          encoding: 'base64',
          content: Buffer.from(yaml).toString('base64'),
        };
      }
      return request(path, options);
    };
    const read = async () =>
      (await api.runs.progress('acme/one', 1, { jobNames: [nested] }))[0].after
        .workflow;
    assert.deepEqual((await read()).chain.at(-1), {
      callerJob: 'tool',
      path: remote,
      sha,
    });
    api.run.referenced_workflows.push({
      path: `${remote}@main`,
      sha: recoverySha,
    });
    assert.equal((await read()).status, 'ambiguous');
  });

  it('marks missing attempt metadata unavailable without assuming an attempt', async () => {
    const api = fixture(null);
    const [result] = await api.runs.progress('acme/one', 1, selection);
    assert.equal(result.status, 'unavailable');
    assert.equal(api.calls.length, 1);
  });

  it('follows the same local reference when identifying check producers', () => {
    const files = [
      { path: '.github/workflows/caller.yml', content: source },
      {
        path: '.github/workflows/shared.yml',
        content:
          'on: workflow_call\njobs:\n  authenticate:\n    runs-on: ubuntu-latest\n',
      },
    ];
    assert.ok(
      workflowProducers(files).producers.some((item) => item.name === name)
    );
  });
});
