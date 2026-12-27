/* eslint local/no-changelog-comments: "off" */

/**
 * Optional CDN interop probe. Run with node --test experiments/use-module-integration.mjs.
 *
 * The unit tests in use-module.test.js pin the shapes we normalise; this file
 * loads `command-stream` through the real, unpinned use-m on the same Node
 * version the release jobs run (`node-version: '24.x'`) and asserts `$` is
 * callable. Release jobs use the locked offline loader covered by tests/release-offline.test.js.
 *
 * The test needs network access. When the fetch of use.js or the package
 * install fails, it records a runner skip, so offline development and
 * sandboxed runs are not blocked by an unreachable CDN.
 *
 * It also skips on Windows: use-m imports the resolved file by its bare
 * absolute path, which the ESM loader rejects there with
 * ERR_UNSUPPORTED_ESM_URL_SCHEME ("On Windows, absolute paths must be valid
 * file:// URLs"). That is an upstream loader bug in use-m, independent of the
 * namespace shape this shim normalises, and the Linux and macOS runs of this
 * same test still cover the interop.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  loadCommandStream,
  loadUse,
  USE_M_URL,
  DEFAULT_ATTEMPTS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_RETRY_DELAY_MS,
} from '../scripts/use-module.mjs';

const probeMs = 5000;
const loaderMs =
  DEFAULT_ATTEMPTS * DEFAULT_TIMEOUT_MS +
  DEFAULT_RETRY_DELAY_MS * (2 ** (DEFAULT_ATTEMPTS - 1) - 1);

async function hasNetwork() {
  try {
    const response = await fetch(USE_M_URL, {
      method: 'HEAD',
      signal: AbortSignal.timeout(probeMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}

// Deno's node:test adapter counts a dynamic t.skip() as a pass. Register
// offline runs as skipped from the outset on every supported runner.
const skip =
  process.platform === 'win32'
    ? 'use-m imports bare Windows absolute paths'
    : !(await hasNetwork()) && `${USE_M_URL} is unreachable`;

test(
  'use-m exposes a callable $ from command-stream',
  {
    timeout: probeMs + loaderMs + 44000,
    skip,
  },
  async (t) => {
    let commandStream;
    try {
      commandStream = await loadCommandStream(await loadUse());
    } catch (error) {
      const detail = error.cause?.message ?? error.message;
      if (
        /fetch|network|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|registry/i.test(detail)
      ) {
        return t.skip(detail);
      }
      throw error;
    }
    assert.equal(typeof commandStream.$, 'function');
  }
);
