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
  const tabs = existing ? [page] : [];
  const context = {
    pages: () => tabs,
    on: () => {},
    off: () => {},
    newCDPSession: () => ({
      send: () => ({ targetInfo: { targetId: 'owned' } }),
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
    events,
    session,
    attach: (options) =>
      attachPrm({
        ...options,
        resolveEndpoint: () => '',
        connect: () => browser,
        makeCommander: () => ({ ...session.commander, destroy: () => {} }),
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
      expect(shared.events).toEqual(
        existing
          ? ['detach']
          : [
              {
                method: 'Target.createTarget',
                options: { url, background: true },
              },
              'close owned',
              'detach',
            ]
      );
    });
  }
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
      expect(shared.events).toEqual(['detach']);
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
