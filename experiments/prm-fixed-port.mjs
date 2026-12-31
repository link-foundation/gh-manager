// Run with Node and Playwright Chromium. No GitHub credentials are needed.
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { attachPrm } from '../src/browser/prm.js';
import { repoSecuritySettingsUrl } from '../src/browser/selectors.js';

const server = createServer();
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
await new Promise((resolve) => server.close(resolve));
const profile = await mkdtemp(join(tmpdir(), 'prm smoke-'));
let context;
try {
  context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    executablePath: process.env.CHROMIUM_PATH,
    args: [
      `--remote-debugging-port=${port}`,
      '--host-resolver-rules=MAP * ~NOTFOUND',
    ],
  });
  const repo = { owner: 'example', name: 'demo' };
  const url = repoSecuritySettingsUrl(repo);
  await context.route('**/*', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<title>Local settings</title>',
    })
  );
  const userPage = context.pages()[0];
  await userPage.goto(url);
  const files = await readdir(profile);
  assert(!files.includes('.prm-cdp-endpoint'));
  assert(!files.includes('DevToolsActivePort'));
  const session = await attachPrm({
    profile,
    repo,
    actor: { role: 'user', host: 'github.com', login: 'example' },
  });
  try {
    // The second CDP connection can miss the first connection's route.
    // Exercise only tab ownership with external DNS blocked.
    await session.page.setContent('<title>Owned</title>');
    assert.equal(await session.page.title(), 'Owned');
    assert.equal(context.pages().length, 2);
  } finally {
    await session.close();
  }
  assert.equal(context.pages().length, 1);
  assert.equal(await userPage.title(), 'Local settings');
  console.log('Fixed-port attachment and owned tab cleanup passed.');
} finally {
  await context?.close();
  await rm(profile, { recursive: true, force: true });
}
