import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { URL } from 'node:url';
import { launchRealBrowser, makeBrowserCommander } from 'browser-commander';
import { chromium } from 'playwright';
import { markTarget } from '../src/browser/dom.js';

// Check the entire locked tree, including packages nested outside SQLite.
const lockfile = new URL('../package-lock.json', import.meta.url);
const { packages } = JSON.parse(readFileSync(lockfile, 'utf8'));
assert.deepEqual(
  Object.keys(packages).filter((path) => path.endsWith('/prebuild-install')),
  []
);

// Resolve from the browser package even when npm nests its database dependency.
const browserRequire = createRequire(import.meta.resolve('browser-commander'));
assert.match(browserRequire('better-sqlite3/package.json').version, /^13\./);
const Database = browserRequire('better-sqlite3');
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
