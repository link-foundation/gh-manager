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

async function invoke(github, shared) {
  const errors = [];
  const code = await runCli(
    [
      'security',
      grouped,
      'link-foundation/gh-manager',
      '--enable',
      '--yes',
      '--prm-profile',
      'dedicated',
      '--actor',
      'konard',
    ],
    {
      env: {},
      stdout: () => {},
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
  return { code, errors: errors.join('\n') };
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
