import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CliError, EXIT_CODES } from '../exit-codes.js';
import { repoSecuritySettingsUrl } from './selectors.js';

// PRM records a browser-specific websocket. Never attach by port alone.
async function endpoint(profile) {
  const read = (name) =>
    readFile(join(profile, name), 'utf8')
      .then((s) => s.trim())
      .catch(() => '');
  const recorded = await read('.prm-cdp-endpoint');
  const [port, target] = (await read('DevToolsActivePort')).split(/\r?\n/);
  const url = recorded || `ws://127.0.0.1:${port}${target}`;
  if (!/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+$/.test(url)) {
    throw new CliError(
      'PRM session unavailable. Start the dedicated PRM browser and retry.'
    );
  }
  return url;
}

async function backgroundPage(browser, context, url) {
  const client = await browser.newBrowserCDPSession();
  let targetId;
  try {
    ({ targetId } = await client.send('Target.createTarget', {
      url,
      background: true,
    }));
    const matches = async (page) => {
      const session = await context.newCDPSession(page);
      try {
        return (
          (await session.send('Target.getTargetInfo')).targetInfo.targetId ===
          targetId
        );
      } finally {
        await session.detach();
      }
    };
    return await findTarget(context, matches);
  } catch (error) {
    if (targetId) {
      await client.send('Target.closeTarget', { targetId }).catch(() => {});
    }
    throw error;
  } finally {
    await client.detach();
  }
}

export async function attachPrm({
  profile,
  actor,
  repo,
  connect,
  makeCommander,
  resolveEndpoint = endpoint,
}) {
  if (actor?.role !== 'user' || !actor.login || actor.host !== 'github.com') {
    throw new CliError(
      'Verify a GitHub API user before sharing a PRM session.',
      EXIT_CODES.AUTH
    );
  }
  const url = repoSecuritySettingsUrl(repo);
  const ws = await resolveEndpoint(profile);
  let browser;
  try {
    const chromium = connect ? null : (await import('playwright')).chromium;
    browser = await (connect
      ? connect(ws)
      : chromium.connectOverCDP(ws, { timeout: 10000 }));
  } catch {
    throw new CliError(
      'PRM session unavailable. Check the dedicated profile and retry.'
    );
  }
  let owned, commander;
  async function close() {
    try {
      await commander?.destroy();
    } finally {
      try {
        await owned?.close();
      } finally {
        await browser.close();
      } // Playwright disconnects a CDP attachment.
    }
  }
  try {
    const context = browser.contexts()[0];
    const existing = context.pages().find((tab) => tab.url() === url);
    const page =
      existing ?? (owned = await backgroundPage(browser, context, url));
    await page.waitForLoadState('domcontentloaded', { timeout: 10000 });
    const make =
      makeCommander ?? (await import('browser-commander')).makeBrowserCommander;
    commander = make({ page });
    return {
      commander,
      page,
      expectedLogin: actor.login,
      shared: true,
      close,
      capture: () => Promise.resolve([]),
    };
  } catch (error) {
    await close();
    throw error;
  }
}

// Register first so a page arriving during inspection of existing targets
// cannot fall between the snapshot and the listener.
async function findTarget(context, matches) {
  let timer, listener;
  const pending = new Promise((resolve, reject) => {
    listener = async (page) => {
      if (await matches(page).catch(() => false)) {
        resolve(page);
      }
    };
    context.on('page', listener);
    timer = setTimeout(
      () => reject(new CliError('PRM background page unavailable.')),
      10000
    );
  });
  try {
    for (const page of context.pages()) {
      void listener(page);
    }
    return await pending;
  } finally {
    clearTimeout(timer);
    context.off('page', listener);
  }
}
