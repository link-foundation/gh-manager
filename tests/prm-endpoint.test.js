import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'test-anywhere';
import { runningEndpoint } from '../src/browser/prm-endpoint.js';

const current = 'ws://127.0.0.1:9010/devtools/browser/current';
const stale = current.replace('current', 'stale');
const request = async (url, options) => {
  expect(url).toBe('http://127.0.0.1:9010/json/version');
  expect(options.redirect).toBe('error');
  return { ok: true, json: () => ({ webSocketDebuggerUrl: current }) };
};

async function withProfile(check) {
  const profile = await mkdtemp(join(tmpdir(), 'dedicated profile-'));
  try {
    await check(profile);
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
}

describe('live PRM endpoint discovery', () => {
  it('skips stale IDs on a reused port without changing PRM files', () =>
    withProfile(async (profile) => {
      const record = join(profile, '.prm-cdp-endpoint');
      const resolve = () =>
        runningEndpoint(profile, { request, commands: () => [] });
      await writeFile(record, stale);
      expect(await resolve()).toBe(undefined);
      await writeFile(
        join(profile, 'DevToolsActivePort'),
        '9010\r\n/devtools/browser/current\r\n'
      );
      expect(await resolve()).toBe(current);
      expect(await readFile(record, 'utf8')).toBe(stale);
    }));

  it('checks the recorded socket and rejects other hosts or browser paths', () =>
    withProfile(async (profile) => {
      const record = join(profile, '.prm-cdp-endpoint');
      for (const value of [
        current,
        current.replace('127.0.0.1', 'example.org'),
        current.replace('browser', 'page'),
      ]) {
        await writeFile(record, value);
        let calls = 0;
        const result = await runningEndpoint(profile, {
          commands: () => [],
          request: (...args) => {
            calls++;
            return request(...args);
          },
        });
        expect(calls).toBe(value === current ? 1 : 0);
        expect(result).toBe(value === current ? current : undefined);
      }
    }));

  it('requires a unique fixed port for the exact profile without either file', () =>
    withProfile(async (profile) => {
      const flags = [
        `user-data-dir="${profile}"`,
        'remote-debugging-port=9010',
      ];
      const resolve = (lines) =>
        runningEndpoint(profile, { request, commands: () => lines });
      expect(await resolve([flags])).toBe(current);
      for (const lines of [
        [[...flags, 'type=renderer']],
        [[...flags, flags[1]]],
        [[`user-data-dir=${tmpdir()}`, flags[1]]],
        [flags, [flags[0], 'remote-debugging-port=9011']],
      ]) {
        expect(await resolve(lines)).toBe(undefined);
      }
      for (const value of [
        current.replace('9010', '9009'),
        current.replace('127.0.0.1', 'example.org'),
        current.replace('browser', 'page'),
      ]) {
        expect(
          await runningEndpoint(profile, {
            commands: () => [flags],
            request: () => ({
              ok: true,
              json: () => ({ webSocketDebuggerUrl: value }),
            }),
          })
        ).toBe(undefined);
      }
    }));
});
