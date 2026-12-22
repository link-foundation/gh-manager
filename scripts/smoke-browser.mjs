import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { launchRealBrowser, makeBrowserCommander } from 'browser-commander';
import { chromium } from 'playwright';
import { markTarget } from '../src/browser/dom.js';

// Resolve from the browser package even when npm nests its database dependency.
const browserRequire = createRequire(import.meta.resolve('browser-commander'));
assert.match(browserRequire('better-sqlite3/package.json').version, /^13\./);
const Database = browserRequire('better-sqlite3');
assert.throws(
  () =>
    createRequire(browserRequire.resolve('better-sqlite3')).resolve(
      'prebuild-install'
    ),
  { code: 'MODULE_NOT_FOUND' }
);
const database = new Database(':memory:');
try {
  assert.equal(database.prepare('SELECT 1').pluck().get(), 1);
} finally {
  database.close();
}

assert.equal(typeof launchRealBrowser, 'function');
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
});
try {
  const page = await browser.newPage();
  const commander = makeBrowserCommander({ page });
  try {
    await page.setContent('<button>Save</button>');
    const result = await markTarget(commander, {
      target: { selectors: ['button'], texts: [] },
    });
    assert.equal(result.found, true);
  } finally {
    await commander.destroy();
  }
} finally {
  await browser.close();
}
