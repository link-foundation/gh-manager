import { describe, it, expect } from 'test-anywhere';
import { attachPrm } from '../src/browser/prm.js';
import { runCli } from '../src/cli/main.js';
import { createFakeSession } from './fixtures/fake-browser.js';
import { securityGitHub } from './fixtures/github-security-pages.js';
import { repoSecuritySettingsUrl } from '../src/browser/selectors.js';

const repo = { owner: 'link-foundation', name: 'gh-manager' };
const url = repoSecuritySettingsUrl(repo);
const actor = { login: 'konard', host: 'github.com', role: 'user' };
const grouped = 'grouped-security-updates';

function registry(github, existing) {
  const events = [];
  const session = createFakeSession({ routes: github.routes, start: url });
  const page = {
    url: () => url,
    waitForLoadState: () => Promise.resolve(),
    close: () => events.push('close owned'),
  };
  const tabs = existing
    ? [{ ...page, close: () => events.push('closed user tab') }]
    : [];
  const context = {
    pages: () => tabs,
    on: () => {},
    off: () => {},
    newCDPSession: (tab) => ({
      send: () => ({
        targetInfo: { targetId: tab === page ? 'owned' : 'user' },
      }),
      detach: () => {},
    }),
  };
  const browser = {
    contexts: () => [context],
    close: () => events.push('detach'),
    newBrowserCDPSession: () => ({
      send: (method, options) => {
        events.push({ method, options });
        tabs.push(page);
        return { targetId: 'owned' };
      },
      detach: () => {},
    }),
  };
  return {
    browser,
    events,
    session,
    attach: (options, overrides) =>
      attachPrm({
        ...options,
        resolveEndpoint: () => 'ws://127.0.0.1:9000/devtools/browser/test',
        connect: () => browser,
        makeCommander: () => ({ ...session.commander, destroy: () => {} }),
        ...overrides,
      }),
  };
}

const slug = 'link-foundation/gh-manager';
const focus = ['status', slug, '--feature', 'dependency-graph'];
async function invoke(
  github,
  shared,
  args = [grouped, slug, '--enable', '--yes']
) {
  const output = [];
  const errors = [];
  const code = await runCli(
    ['security', ...args, '--prm-profile', 'dedicated', '--actor', 'konard'],
    {
      env: {},
      stdout: (message) => output.push(message),
      stderr: (message) => errors.push(message),
      deps: {
        resolveToken: () => ({ token: 'test' }),
        createRest: () => ({
          ...github.rest,
          host: 'github.com',
          request: () => Promise.resolve({ ...actor, id: 1 }),
        }),
        attachPrm: shared.attach,
        openSession: () => {
          throw new Error('Default profile signed out');
        },
      },
    }
  );
  return { code, output: output.join('\n'), errors: errors.join('\n') };
}

describe('authorized PRM browser', () => {
  for (const existing of [true, false]) {
    it(`uses a background session with existing page=${existing} without foreground or screen access`, async () => {
      const github = securityGitHub();
      const shared = registry(github, existing);
      expect((await invoke(github, shared)).code).toBe(0);
      expect(github.state.features[grouped]).toBe('enabled');
      expect(shared.events).toEqual([
        { method: 'Target.createTarget', options: { url, background: true } },
        'close owned',
        'detach',
      ]);
    });
  }
  it('resolves again after a stale connection and masks repeated errors', async () => {
    const shared = registry(securityGitHub(), true);
    const attempts = [];
    const result = await invoke(securityGitHub(), {
      attach: (options) =>
        shared.attach(options, {
          resolveEndpoint: () =>
            `ws://127.0.0.1:9000/devtools/browser/id-${attempts.length}`,
          connect: (ws) => {
            attempts.push(ws.split('/').pop());
            throw new Error(ws);
          },
        }),
    });
    expect(result.errors).toContain('unavailable');
    expect(result.errors.includes('127.0.0.1')).toBe(false);
    expect(attempts).toEqual(['id-0', 'id-1']);
  });
  it('attaches to the refreshed browser on retry', async () => {
    const github = securityGitHub();
    const shared = registry(github, true);
    let calls = 0;
    const result = await invoke(github, {
      attach: (options) =>
        shared.attach(options, {
          resolveEndpoint: () =>
            `ws://127.0.0.1:9000/devtools/browser/${++calls}`,
          connect: (ws) => {
            if (ws.endsWith('/1')) {
              throw new Error(ws);
            }
            return shared.browser;
          },
        }),
    });
    expect(result.code).toBe(0);
    expect(calls).toBe(2);
    expect(github.state.features[grouped]).toBe('enabled');
  });
  it('rejects an identity mismatch, prompt or redirect and retries after authentication', async () => {
    const github = securityGitHub();
    for (const login of ['someone', null]) {
      const shared = registry(github, true);
      const evaluate = shared.session.commander.evaluate;
      shared.session.commander.evaluate = async (options) => ({
        ...(await evaluate(options)),
        login,
      });
      expect((await invoke(github, shared)).code).toBe(3);
      expect(github.state.clicks.length).toBe(0);
      expect(shared.events.slice(-2)).toEqual(['close owned', 'detach']);
    }
    const redirected = registry(github, true);
    redirected.session.commander.getUrl = () =>
      url.replace('github.com', 'github.com.invalid');
    expect((await invoke(github, redirected)).code).toBe(3);
    expect((await invoke(github, registry(github, true))).code).toBe(0);
  });
  it('fails closed for an unavailable profile', async () => {
    const result = await invoke(securityGitHub(), {
      attach: (options) =>
        attachPrm({ ...options, profile: '/nonexistent-prm-profile', actor }),
    });
    expect(result.errors).toContain('unavailable');
  });
});

describe('focused PRM status', () => {
  for (const status of [403, 404]) {
    it(`confirms disabled without writing after HTTP ${status}`, async () => {
      const github = securityGitHub({ apiRead: status !== 403 });
      const shared = registry(github, true);
      const result = await invoke(github, shared, [...focus, '--json']);
      const { features } = JSON.parse(result.output)[0];
      expect(features.length).toBe(1);
      const [row] = features;
      expect(row.source).toBe('page');
      expect(row.state).toBe('disabled');
      expect(row.command).toBe(
        `gh-manager security dependency-graph ${slug} --enable`
      );
      expect(row.httpStatus).toBe(status);
      expect(row.probe).toBe(`/repos/${slug}/dependency-graph/sbom`);
      expect(row.probeReason).toBe(
        status === 403 ? 'inaccessible' : 'unavailable'
      );
      expect(shared.session.clicks.length).toBe(0);
      expect(shared.events).toEqual([
        { method: 'Target.createTarget', options: { url, background: true } },
        'close owned',
        'detach',
      ]);
    });
  }
  it('prints the command and evidence in text output', async () => {
    const github = securityGitHub();
    const { output } = await invoke(github, registry(github, true), focus);
    expect(output).toContain('HTTP 404 unavailable');
    expect(output).toContain(
      `gh-manager security dependency-graph ${slug} --enable`
    );
  });
  it('keeps a mismatched account inconclusive', async () => {
    const github = securityGitHub({ login: 'someone' });
    const shared = registry(github, true);
    const result = await invoke(github, shared, [...focus, '--json']);
    const [row] = JSON.parse(result.output)[0].features;
    expect(row.state).toBe('unknown');
    expect(row.reason).toContain('identity');
    expect(row.httpStatus).toBe(404);
    expect(row.command).toBe(undefined);
    expect(shared.events.slice(-2)).toEqual(['close owned', 'detach']);
  });
  for (const apiOnly of [true, false]) {
    it(`skips attachment for apiOnly=${apiOnly} or conclusive SBOM`, async () => {
      const github = securityGitHub({
        states: { 'dependency-graph': 'enabled' },
        sbomReady: !apiOnly,
      });
      const shared = registry(github, true);
      const result = await invoke(github, shared, [
        ...focus,
        '--json',
        ...(apiOnly ? ['--api-only'] : []),
      ]);
      expect(result.code).toBe(0);
      const [row] = JSON.parse(result.output)[0].features;
      expect(row.source).toBe('api');
      expect(row.state).toBe(apiOnly ? 'unknown' : 'enabled');
      expect(row.command).toBe(undefined);
      expect(shared.events).toEqual([]);
    });
  }
});

it('confirms a late grouped update in one background tab without attributing the change', async () => {
  const github = securityGitHub();
  const shared = registry(github, true);
  const click = shared.session.commander.click;
  shared.session.commander.click = async (options) => {
    await click(options);
    return { status: 'timed_out', clicked: false };
  };
  const result = await invoke(github, shared, [
    grouped,
    slug,
    '--enable',
    '--yes',
    '--json',
  ]);
  expect(result.code).toBe(0);
  const [row] = JSON.parse(result.output);
  expect(row.state).toBe('enabled');
  expect(row.changed).toBe(false);
  expect(row.changedBy).toBe(null);
  expect(row.reconciled).toBe(true);
  expect(row.verifiedBy).toBe('page');
  expect(shared.session.clicks.length).toBe(1);
  expect(shared.events).toEqual([
    { method: 'Target.createTarget', options: { url, background: true } },
    'close owned',
    'detach',
  ]);
});

it('preserves browser defaults on every attachment and distinguishes a live CDP rejection', async () => {
  const shared = registry(securityGitHub(), true);
  const options = [];
  const debug = [];
  const ws = 'ws://127.0.0.1:9000/devtools/browser/private-id';
  let message;
  try {
    await shared.attach(
      { actor, repo, debug: (line) => debug.push(line) },
      {
        resolveEndpoint: () => ws,
        connect: (endpoint, config) => {
          options.push(config);
          throw new Error(
            `Protocol error (Browser.setDownloadBehavior): Browser context management is not supported. ${endpoint}`
          );
        },
      }
    );
  } catch (error) {
    message = error.message;
  }
  expect(options).toEqual([{ noDefaults: true, timeout: 10000 }]);
  expect(message).toContain('unsupported');
  expect([message, ...debug].join(' ').includes('private-id')).toBe(false);
  expect(shared.events).toEqual([]);
});
