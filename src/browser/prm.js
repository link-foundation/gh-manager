import { runningEndpoint } from './prm-endpoint.js';
import { CliError, EXIT_CODES } from '../exit-codes.js';
import { repoSecuritySettingsUrl } from './selectors.js';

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
  connect = connectBrowser,
  makeCommander,
  resolveEndpoint = runningEndpoint,
  debug,
}) {
  if (actor?.role !== 'user' || !actor.login || actor.host !== 'github.com') {
    throw new CliError(
      'Verify a GitHub API user before sharing a PRM session.',
      EXIT_CODES.AUTH
    );
  }
  const url = repoSecuritySettingsUrl(repo);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const ws = await resolveEndpoint(profile);
      if (ws) {
        const browser = await connect(ws);
        return await openSession(browser, url, actor.login, makeCommander);
      }
    } catch {
      // Transport errors may include the private websocket URL.
    }
    if (!attempt) {
      debug?.('PRM attachment unavailable. Checking the profile again.');
    }
  }
  throw new CliError(
    'PRM session unavailable. Check the dedicated profile and retry.'
  );
}

async function connectBrowser(ws) {
  const { chromium } = await import('playwright');
  return chromium.connectOverCDP(ws, { timeout: 10000 });
}

async function openSession(browser, url, expectedLogin, makeCommander) {
  let page, commander;
  async function close() {
    try {
      await commander?.destroy();
    } finally {
      try {
        await page?.close();
      } finally {
        await browser.close();
      } // Playwright disconnects a CDP attachment.
    }
  }
  try {
    const context = browser.contexts()[0];
    page = await backgroundPage(browser, context, url);
    await page.waitForLoadState('domcontentloaded', { timeout: 10000 });
    const make =
      makeCommander ?? (await import('browser-commander')).makeBrowserCommander;
    commander = make({ page });
    return {
      commander,
      page,
      expectedLogin,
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
