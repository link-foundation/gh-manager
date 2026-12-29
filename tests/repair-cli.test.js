import { describe, it, expect } from 'test-anywhere';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createRepairVerifier, createRestClient } from '../src/index.js';
import { apiCommand } from './fixtures/cli.js';
import { actionsApi } from './fixtures/actions-api.js';
import { jobRecoveryApi } from './fixtures/job-recovery-api.js';

const evidence = {
  repo: 'acme/one',
  workflow: 'release.yml',
  runId: 1,
  jobIds: [2],
  changes: [{ kind: 'setting', changed: true, verified: true }],
  timeout: 0,
};
async function command(input, api, flags = [], deps = {}, verb = 'verify') {
  const folder = mkdtempSync(join(tmpdir(), 'repair-cli-'));
  const filename = join(folder, 'repair.json');
  writeFileSync(filename, JSON.stringify(input));
  try {
    return await apiCommand(
      ['repair', verb, filename, '--json', ...flags],
      api,
      deps
    );
  } finally {
    rmSync(folder, { force: true, recursive: true });
  }
}
describe('repair verification CLI', () => {
  it('prints infrastructure status, run URL and next action with a nonzero exit', async () => {
    const api = jobRecoveryApi({ mutateChecks: () => [] });
    const result = await command(evidence, api);
    const output = JSON.parse(result.output);
    expect(result.code).toBe(6);
    expect(output.status).toBe('infrastructure-unavailable');
    expect(output.runUrl).toBe(api.run.html_url);
    expect(Boolean(output.nextAction)).toBe(true);
    expect(api.calls.every((c) => c.method === 'GET')).toBe(true);
  });
  it('prints final evidence and nonzero status for an unobserved rerun', async () => {
    const api = actionsApi({
      conclusion: 'failure',
      routes: {
        'POST /repos/acme/one/actions/jobs/2/rerun': {
          status: 201,
        },
      },
    });
    api.run.head_sha = 'a'.repeat(40);
    const result = await command(evidence, api);
    expect(result.code).toBe(6);
    expect(JSON.parse(result.output).status).toBe('timeout');
    expect(JSON.parse(result.output).runAttempt).toBe(1);
  });
  it('keeps no-op and dry-run requests free of CI writes', async () => {
    const api = actionsApi({ conclusion: 'failure' });
    api.run.head_sha = 'a'.repeat(40);
    const dry = await command(evidence, api, ['--dry-run']);
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.output).status).toBe('dry-run');
    const noop = await command(
      {
        ...evidence,
        changes: [{ kind: 'setting', changed: false, verified: true }],
      },
      api
    );
    expect(JSON.parse(noop.output).status).toBe('skipped');
    expect(api.calls.every((call) => call.method === 'GET')).toBe(true);
    expect((await command({ ...evidence, changes: [] }, api)).code).toBe(2);
  });
});

function polling(status, jobs = []) {
  let time = 0;
  const sleeps = [];
  const deps = {
    now: () => time,
    sleep: (ms) => {
      sleeps.push(ms);
      time += ms;
    },
  };
  const api = actionsApi({
    routes: {
      '/repos/acme/one/actions/runs/1/attempts/1/jobs': jobs
        ? { body: { jobs } }
        : { status: 403 },
    },
  });
  Object.assign(api.run, {
    status,
    conclusion: null,
    head_sha: 'a'.repeat(40),
    created_at: 'created',
    run_started_at: 'started',
    updated_at: 'updated',
  });
  const verifier = createRepairVerifier({ ...deps, rest: api.rest });
  return { api, deps, sleeps, verifier };
}

describe('repair polling and read-only resumption', () => {
  for (const [status, jobs, acquisition, interval] of [
    ['queued', [], 'no-jobs-yet', undefined],
    [
      'in_progress',
      [{ id: 3, status: 'in_progress', runner_id: 42 }],
      'runner-active',
      5000,
    ],
    ['queued', null, 'unavailable', 3000],
  ]) {
    it(`keeps CLI and API evidence identical for ${acquisition} over ten minutes`, async () => {
      const direct = polling(status, jobs);
      const cli = polling(status, jobs);
      const input = { ...evidence, timeout: undefined };
      const result = await direct.verifier.verify({ ...input, interval });
      const flags = interval ? ['--interval', String(interval / 1000)] : [];
      const output = await command(input, cli.api, flags, cli.deps);
      assert.equal(output.code, 6);
      assert.deepEqual(
        JSON.parse(output.output),
        JSON.parse(JSON.stringify(result))
      );
      assert.equal(result.runStatus, status);
      assert.equal(result.acquisition, acquisition);
      assert.equal(
        result.reason,
        jobs?.length === 0 ? 'stalled-queue' : 'active-attempt'
      );
      assert.equal(result.updatedAt, 'updated');
      assert.equal(result.createdAt, 'created');
      assert.equal(result.startedAt, 'started');
      assert.equal(result.resume.runId, 1);
      assert.equal(direct.sleeps[0], interval ?? 2000);
      assert.equal(direct.deps.now(), 600000);
      assert.deepEqual(direct.sleeps, cli.sleeps);
      assert.ok(cli.api.calls.length < 40);
      assert.ok(cli.api.calls.every((call) => call.method === 'GET'));
    });
  }

  it('coalesces observers and resets backoff when status changes', async () => {
    const { api, sleeps, verifier } = polling('queued');
    const input = { ...evidence, interval: 10, timeout: 40 };
    const original = api.rest.request;
    let reads = 0;
    api.rest.request = (path, options) => {
      if (path.endsWith('/runs/1') && ++reads === 3) {
        api.run.status = 'in_progress';
      }
      return original(path, options);
    };
    const [a, b] = await Promise.all([
      verifier.verify(input),
      verifier.verify(input),
    ]);
    assert.deepEqual(a, b);
    assert.equal(reads, 4);
    assert.deepEqual(sleeps, [10, 20, 10]);
  });

  it('does not count a completed job with a runner ID as an active runner', async () => {
    const { verifier } = polling('queued', [
      { id: 3, status: 'completed', runner_id: 42 },
      { id: 4, status: 'queued' },
    ]);
    const result = await verifier.verify({ ...evidence, timeout: 2000 });
    assert.equal(result.acquisition, 'jobs-listed');
    assert.equal(result.reason, 'stalled-queue');
  });

  it('respects Retry-After and stops before a reset beyond the deadline', async () => {
    let time = 0;
    const times = [];
    const rest = createRestClient({
      fetch: async () => {
        times.push(time);
        if (times.length <= 2) {
          return new globalThis.Response(null, {
            status: times.length === 1 ? 429 : 503,
            headers: { 'Retry-After': '12' },
          });
        }
        return globalThis.Response.json(
          { id: 1, run_attempt: 1, status: 'queued' },
          {
            headers: {
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset': '90',
            },
          }
        );
      },
    });
    const verifier = createRepairVerifier({
      rest,
      now: () => time,
      sleep: (ms) => {
        time += ms;
      },
    });
    const result = await verifier.verify({ ...evidence, timeout: 30000 });
    assert.deepEqual(times, [0, 12000, 24000]);
    assert.equal(result.reason, 'rate-limited');
    assert.equal(result.runStatus, 'queued');
  });

  it('resumes without dispatch or rerun, even when given the full timeout result', async () => {
    const { api, verifier } = polling('queued');
    const result = await verifier.verify(evidence);
    Object.assign(api.run, { status: 'completed', conclusion: 'failure' });
    const output = await command(
      result,
      api,
      ['--timeout', '0'],
      {},
      'monitor'
    );
    assert.equal(JSON.parse(output.output).status, 'failure');
    assert.ok(api.calls.every((c) => c.method === 'GET'));
  });
});
