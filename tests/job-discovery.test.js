import { describe, it } from 'test-anywhere';
import assert from 'node:assert/strict';
import {
  createRestClient,
  createRunManager,
  JobsUnavailableError,
} from '../src/index.js';
import {
  jobRecoveryApi,
  recoveryManager,
  recoveryBase,
  recoverySha,
} from './fixtures/job-recovery-api.js';

const repo = 'acme/one';
const jobs = Array.from({ length: 106 }, (_, i) => ({
  id: i + 1,
  conclusion: i === 105 ? 'failure' : 'success',
}));
const unavailable = (reason) => (error) => {
  assert.ok(error instanceof JobsUnavailableError);
  assert.equal(error.evidence.status, 'infrastructure-unavailable');
  assert.equal(error.evidence.reason, reason);
  return true;
};
const transient = () => Object.assign(new Error('private'), { status: 502 });

describe('large job inventories', () => {
  it('retries only page two of attempt three and reports safe progress', async () => {
    const pages = [];
    const events = [];
    const rest = {
      request(path) {
        assert.match(path, /attempts\/3\/jobs/);
        const page = Number(path.split('page=').pop());
        pages.push(page);
        if (pages.length === 2) {
          throw transient();
        }
        return {
          total_count: 106,
          jobs: jobs.slice((page - 1) * 100, page * 100),
        };
      },
    };
    const result = await recoveryManager({ rest }).jobs(repo, 1, {
      attempt: 3,
      onProgress: (e) => events.push(e),
    });
    assert.deepEqual(pages, [1, 2, 2]);
    assert.deepEqual(result, jobs);
    assert.deepEqual(
      events.filter((e) => e.type === 'page').map((e) => [e.page, e.count]),
      [
        [1, 100],
        [2, 106],
      ]
    );
    assert.ok(
      events.some(
        (e) => e.type === 'retry' && e.reason === 'http-502' && e.page === 2
      )
    );
    assert.doesNotMatch(JSON.stringify(events), /private|success|failure|acme/);
  });
  it('rejects truncated, duplicate and changing inventories', async () => {
    for (const last of [
      { total_count: 106, jobs: [] },
      { total_count: 106, jobs: jobs.slice(0, 6) },
      { total_count: 100, jobs: [] },
    ]) {
      const rest = {
        request: (path) =>
          path.endsWith('page=1')
            ? { total_count: 106, jobs: jobs.slice(0, 100) }
            : last,
      };
      await assert.rejects(
        recoveryManager({ rest }).jobs(repo, 1),
        unavailable('incomplete-job-inventory')
      );
    }
  });
});

describe('one discovery budget', () => {
  it('aborts a stalled body even when the transport ignores cancellation', async () => {
    let signal;
    const rest = createRestClient({
      fetch: async (_, options) => {
        signal = options.signal;
        return { ok: true, status: 200, json: () => new Promise(() => {}) };
      },
    });
    await assert.rejects(
      createRunManager({ rest }).jobs(repo, 1, {
        timeoutMs: 50,
        onResponse: () => {},
      }),
      unavailable('job-discovery-timeout')
    );
    assert.equal(signal.aborted, true);
  });
  it('honors expiration and cancellation before reading', async () => {
    let calls = 0;
    const runs = recoveryManager({ rest: { request: () => calls++ } });
    await assert.rejects(
      runs.jobs(repo, 1, { deadline: 1 }),
      unavailable('job-discovery-timeout')
    );
    await assert.rejects(
      runs.jobs(repo, 1, { signal: AbortSignal.abort('private') }),
      unavailable('job-discovery-cancelled')
    );
    assert.equal(calls, 0);
  });
  it('stops a pending injected wait and never reads another page', async () => {
    const controller = new AbortController();
    let calls = 0;
    const rest = {
      request: () => {
        calls++;
        throw transient();
      },
    };
    const sleep = () => {
      controller.abort();
      return new Promise(() => {});
    };
    await assert.rejects(
      createRunManager({ rest, sleep }).jobs(repo, 1, {
        signal: controller.signal,
      }),
      unavailable('job-discovery-cancelled')
    );
    assert.equal(calls, 1);
  });
  it('reports and interrupts REST policy retries', async () => {
    const controller = new AbortController();
    let calls = 0;
    const rest = createRestClient({
      readRetries: 2,
      fetch: async () => {
        calls++;
        return new globalThis.Response('private', { status: 503 });
      },
    });
    let retry;
    const onProgress = (event) => {
      if (event.type === 'retry') {
        retry = event;
        controller.abort();
      }
    };
    await assert.rejects(
      createRunManager({ rest }).jobs(repo, 1, {
        signal: controller.signal,
        onProgress,
      }),
      unavailable('job-discovery-cancelled')
    );
    assert.equal(retry.reason, 'http-503');
    assert.equal(calls, 1);
  });
  it('keeps the original deadline through retries and fallback', async () => {
    const api = jobRecoveryApi();
    let time = 0;
    const runs = recoveryManager(api, {
      now: () => time,
      sleep: (ms) => {
        time += ms;
      },
    });
    const events = [];
    await assert.rejects(
      runs.jobs(repo, 1, {
        deadline: 1550,
        timeoutMs: 2000,
        onProgress: (event) => {
          events.push(event);
          if (event.source === 'job') {
            time += 60;
          }
        },
      }),
      unavailable('job-discovery-timeout')
    );
    assert.ok(
      events.some((e) => e.type === 'fallback' && e.reason === 'http-502')
    );
    assert.ok(!api.calls.some((c) => c.path.endsWith('/jobs/2')));
  });
});

describe('fallback pagination', () => {
  it('only retries the failed check page', async () => {
    const pages = [];
    const api = jobRecoveryApi({
      routes: {
        [`${recoveryBase}/commits/${recoverySha}/check-runs`]: ({ query }) => {
          const page = Number(query.get('page'));
          pages.push(page);
          if (pages.length === 2) {
            return { status: 502 };
          }
          return {
            body: {
              total_count: 101,
              check_runs: page === 1 ? jobs.slice(0, 100) : api.checks,
            },
          };
        },
      },
    });
    assert.equal((await recoveryManager(api).jobs(repo, 1)).length, 1);
    assert.deepEqual(pages, [1, 2, 2]);
  });
  it('rejects a smaller fallback after a partial primary read', async () => {
    const api = jobRecoveryApi({
      routes: {
        [`${recoveryBase}/actions/runs/1/jobs`]: ({ query }) =>
          query.get('page') === '1'
            ? { body: { total_count: 106, jobs: jobs.slice(0, 100) } }
            : { status: 502 },
      },
    });
    await assert.rejects(
      recoveryManager(api).jobs(repo, 1),
      unavailable('incomplete-job-evidence')
    );
  });
});

describe('smaller job pages', () => {
  for (const attempt of [undefined, 4]) {
    it(`resumes the unread offset for ${attempt ?? 'latest'} without repeating jobs`, async () => {
      const calls = [];
      const events = [];
      const rest = {
        request(path) {
          const [route, query] = path.split('?');
          const params = new globalThis.URLSearchParams(query);
          const page = Number(params.get('page'));
          const size = Number(params.get('per_page'));
          calls.push([size, page]);
          assert.equal(
            route,
            `${recoveryBase}/actions/runs/1${attempt ? '/attempts/4' : ''}/jobs`
          );
          assert.equal(params.get('filter'), attempt ? null : 'latest');
          if (size === 100 && page === 2) {
            throw transient();
          }
          return {
            total_count: 106,
            jobs: jobs.slice((page - 1) * size, page * size),
          };
        },
      };
      const result = await recoveryManager({ rest }).jobs(repo, 1, {
        attempt,
        onProgress: (e) => events.push(e),
      });
      assert.deepEqual(result, jobs);
      assert.deepEqual(calls, [
        [100, 1],
        [100, 2],
        [100, 2],
        [100, 2],
        [25, 5],
      ]);
      assert.ok(
        events.some(
          (e) =>
            e.type === 'fallback' &&
            e.perPage === 25 &&
            e.count === 100 &&
            e.reason === 'http-502'
        )
      );
    });
  }
  it('keeps small pages after a first-page failure and rejects conflicting attempt evidence', async () => {
    for (const wrong of [false, true]) {
      const sizes = [];
      const rest = {
        request(path) {
          const params = new globalThis.URLSearchParams(path.split('?')[1]);
          const page = Number(params.get('page'));
          const size = Number(params.get('per_page'));
          sizes.push(size);
          if (size === 100) {
            throw transient();
          }
          return {
            total_count: 26,
            jobs: jobs
              .slice((page - 1) * size, Math.min(26, page * size))
              .map((job) => ({
                ...job,
                run_attempt: wrong && page === 2 ? 3 : 4,
              })),
          };
        },
      };
      const result = recoveryManager({ rest }).jobs(repo, 1, { attempt: 4 });
      if (wrong) {
        await assert.rejects(result, unavailable('incomplete-job-inventory'));
      } else {
        assert.equal((await result).length, 26);
      }
      assert.deepEqual(sizes, [100, 100, 100, 25, 25]);
    }
  });
});
