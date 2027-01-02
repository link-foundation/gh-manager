import { describe, it, expect } from 'test-anywhere';
import { createLogger } from '../src/logging.js';
import { findSecurityFeature } from '../src/security/features.js';
import {
  readSecurityFeatures,
  setSecurityFeature,
} from '../src/browser/security-settings.js';
import { repoSecuritySettingsUrl } from '../src/browser/selectors.js';
import { createFakeSession } from './fixtures/fake-browser.js';

const repo = { owner: 'acme', name: 'one' };
const graph = findSecurityFeature('dependency-graph');
const log = createLogger({ stdout: () => {}, stderr: () => {} });

// Sanitized structure of GitHub's ControlGroup / security-settings-toggle UI.
function switchPage({ enabled = false, disabled = false } = {}) {
  const state = { enabled, clicks: [] };
  const url = repoSecuritySettingsUrl(repo);
  const row = (id, label, pressed, locked = false) => `
    <div class="ControlGroup-item">
      <div class="ControlGroup-item-contents">
        <p class="ControlGroup-item-title"><span id="${id}-label">${label}</span></p>
        <div class="ControlGroup-item-control"><security-settings-toggle>
          <form><toggle-switch>
            <span aria-hidden="true">On Off</span>
            <button type="button" data-target="toggle-switch.switch"
              aria-labelledby="${id}-label" aria-pressed="${pressed}"
              ${locked ? 'disabled' : ''}></button>
          </toggle-switch><button type="submit" aria-hidden="true"></button></form>
        </security-settings-toggle></div>
      </div>
    </div>`;
  const session = createFakeSession({
    routes: {
      [url]: {
        html: `<!doctype html><html><head><meta name="user-login" content="acme"></head>
          <body><button>Enable all</button>
          ${row('dependency-graph', 'Dependency graph', enabled, disabled)}
          ${row('alerts', 'Dependabot alerts', true)}</body></html>`,
        onClick(element) {
          state.clicks.push(element.getAttribute('aria-labelledby'));
          if (
            element.getAttribute('aria-labelledby') === 'dependency-graph-label'
          ) {
            state.enabled = !state.enabled;
            element.setAttribute('aria-pressed', String(state.enabled));
          }
        },
      },
    },
  });
  return { state, session };
}

describe('GitHub security toggle buttons', () => {
  it('reads pressed state and changes only the named feature', async () => {
    const { state, session } = switchPage();
    const rows = await readSecurityFeatures(session, { repo, log });
    expect(rows['dependency-graph'].state).toBe('disabled');
    expect(rows['vulnerability-alerts'].state).toBe('enabled');

    const result = await setSecurityFeature(session, {
      repo,
      feature: graph,
      enabled: true,
      log,
    });
    expect(result).toEqual({ changed: true, reported: 'enabled' });
    expect(state.enabled).toBe(true);
    expect(state.clicks).toEqual(['dependency-graph-label']);
  });

  it('leaves an already enabled toggle unchanged', async () => {
    const { state, session } = switchPage({ enabled: true });
    const result = await setSecurityFeature(session, {
      repo,
      feature: graph,
      enabled: true,
      log,
    });
    expect(result).toEqual({ changed: false, reported: 'enabled' });
    expect(state.clicks).toEqual([]);
  });

  it('refuses a disabled toggle without clicking another control', async () => {
    const { state, session } = switchPage({ disabled: true });
    let error;
    try {
      await setSecurityFeature(session, {
        repo,
        feature: graph,
        enabled: true,
        log,
      });
    } catch (failure) {
      error = failure;
    }
    expect(error.message).toContain('organization or enterprise policy');
    expect(state.clicks).toEqual([]);
  });
});

describe('ambiguous security clicks', () => {
  const reason = 'click budget expired before the click could be dispatched';
  for (const enabled of [true, false]) {
    it(`reconciles a timeout while setting enabled=${enabled} without replay`, async () => {
      const { session, state } = switchPage({ enabled: !enabled });
      const click = session.commander.click;
      session.commander.click = async (options) => {
        await click(options);
        if (!enabled) {
          throw Object.assign(new Error('Deadline exceeded'), {
            name: 'TimeoutError',
          });
        }
        return { clicked: false, reason };
      };
      const result = await setSecurityFeature(session, {
        repo,
        feature: graph,
        enabled,
        log,
        settleTimeout: 0,
      });
      expect(result).toEqual({
        changed: false,
        reconciled: true,
        reported: enabled ? 'enabled' : 'disabled',
      });
      expect(state.clicks.length).toBe(1);
    });
  }
  it('refreshes the same owned page when the DOM stays stale', async () => {
    const { session } = switchPage();
    session.shared = true;
    session.expectedLogin = 'acme';
    const url = repoSecuritySettingsUrl(repo);
    await session.commander.goto({ url });
    let attempts = 0;
    session.commander.click = () => {
      attempts++;
      return { clicked: false, reason };
    };
    let reloads = 0;
    session.page = {
      reload: async () => {
        reloads++;
        const fresh = switchPage({ enabled: true }).session;
        await fresh.commander.goto({ url });
        session.commander = fresh.commander;
      },
    };
    const result = await setSecurityFeature(session, {
      repo,
      feature: graph,
      enabled: true,
      log,
      settleTimeout: 0,
    });
    expect(result.reported).toBe('enabled');
    expect(result.reconciled).toBe(true);
    expect(reloads).toBe(1);
    expect(attempts).toBe(1);
  });
  it('reports a confirmed opposite state after a fresh read without retrying', async () => {
    const { session } = switchPage();
    let attempts = 0;
    session.commander.click = () => {
      attempts++;
      return { status: 'timed_out', clicked: false };
    };
    let error;
    try {
      await setSecurityFeature(session, {
        repo,
        feature: graph,
        enabled: true,
        log,
        settleTimeout: 0,
      });
    } catch (failure) {
      error = failure;
    }
    expect(error.message).toContain('disabled');
    expect(attempts).toBe(1);
    expect(session.visited.length).toBe(2);
  });
});

const grouped = findSecurityFeature('grouped-security-updates');
function trackPage({ label = 'title', extra = '', disabled = '' } = {}) {
  const url = repoSecuritySettingsUrl(repo);
  const session = createFakeSession({
    start: url,
    routes: {
      [url]: `<html><head><meta name="user-login" content="acme"></head><body>
        <div class="ControlGroup-item"><span id="title">Grouped security updates</span>
        <toggle-switch><span>Off</span><button hidden class="ToggleSwitch-track"
        aria-labelledby="${label}" aria-pressed="false" ${disabled}></button>${extra}</toggle-switch></div>
        <span id="other">Dependabot alerts</span></body></html>`,
    },
  });
  session.shared = true;
  session.expectedLogin = 'acme';
  session.commander.click = () => {
    throw new Error('Pointer cannot reach hidden track');
  };
  return session;
}

describe('background security switch verification', () => {
  it('dispatches once to the labelled track and retries only the interrupted read', async () => {
    const session = trackPage();
    const evaluate = session.commander.evaluate;
    let clicks = 0;
    let interrupted = false;
    let waits = 0;
    session.page = {
      waitForLoadState: (state) => {
        expect(state).toBe('domcontentloaded');
        waits++;
      },
    };
    await evaluate({
      fn: () => {
        const button = globalThis.document.querySelector('button');
        button.addEventListener('click', () => {
          clicks++;
          button.setAttribute('aria-pressed', 'true');
        });
      },
    });
    session.commander.evaluate = (options) => {
      if (clicks && !interrupted) {
        interrupted = true;
        throw new Error(
          'Execution context was destroyed, most likely because of a navigation'
        );
      }
      return evaluate(options);
    };
    const result = await setSecurityFeature(session, {
      repo,
      log,
      feature: grouped,
      enabled: true,
      settleTimeout: 0,
    });
    expect(result).toEqual({ changed: true, reported: 'enabled' });
    expect(clicks).toBe(1);
    expect(waits > 0).toBe(true);
    expect(session.visited.length).toBe(1);
  });

  for (const options of [
    { label: 'other' },
    { disabled: 'aria-disabled="true"' },
    { extra: '<button aria-pressed="false"></button>' },
  ]) {
    it(`refuses an unverified track ${JSON.stringify(options)}`, async () => {
      const session = trackPage(options);
      let clicks = 0;
      await session.commander.evaluate({
        fn: () => {
          globalThis.document
            .querySelector('button')
            .addEventListener('click', () => clicks++);
        },
      });
      let error;
      try {
        await setSecurityFeature(session, {
          repo,
          log,
          feature: grouped,
          enabled: true,
          settleTimeout: 0,
        });
      } catch (failure) {
        error = failure;
      }
      expect(error.name).toBe('CliError');
      expect(clicks).toBe(0);
    });
  }
});

it('checks the actor again after navigation interrupts dispatch', async () => {
  const { session, state } = switchPage();
  const click = session.commander.click;
  session.commander.click = async (options) => {
    await click(options);
    session.expectedLogin = 'someone-else';
    throw new Error('Execution context was destroyed');
  };
  let failure;
  try {
    await setSecurityFeature(session, {
      repo,
      feature: graph,
      enabled: true,
      log,
    });
  } catch (error) {
    failure = error;
  }
  expect(failure.exitCode).toBe(3);
  expect(state.clicks.length).toBe(1);
});
