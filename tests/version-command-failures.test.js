import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'test-anywhere';

// Model the locked shell's errexit behavior without mutating Git or calling npm.
const canSpawn = typeof Deno === 'undefined';
const mockLoader = `
import { writeFileSync } from 'node:fs';
export async function loadCommandStream() {
  return { $: (strings, ...values) => {
    const command = strings.reduce((text, part, index) =>
      text + part + (values[index] ?? ''), '');
    console.log('COMMAND:', command);
    const result = {
      code: command.includes(process.env.FAIL_COMMAND) ? 1 : 0,
      stdout: command.includes('status --porcelain') ? ' M package.json' : 'head',
      stderr: '',
    };
    if (result.code) throw new Error('exit 1');
    if (process.env.FAIL_COMMAND === 'change-lock') {
      writeFileSync(process.env.FIXTURE_LOCK, '{}');
    }
    const stream = Promise.resolve(result);
    stream.run = () => stream;
    return stream;
  }};
}
export async function loadLinoArguments() {
  return { makeConfig: () => ({ mode: process.env.VERSION_MODE, bumpType: 'patch' }) };
}
`;

function runFixture(script, failCommand, mode = 'changeset', jsRoot = '.') {
  const root = mkdtempSync(join(tmpdir(), 'version-command-'));
  try {
    const scripts = join(root, 'scripts');
    mkdirSync(scripts);
    for (const name of [
      script,
      'js-paths.mjs',
      'bootstrap-dependencies.mjs',
      'debug-print.mjs',
      'version-lock.mjs',
      'github-actions-log.mjs',
      'check-staged-formatting.mjs',
      'run-command.mjs',
      'release-metadata.mjs',
    ]) {
      copyFileSync(`scripts/${name}`, join(scripts, name));
    }
    writeFileSync(join(scripts, 'use-module.mjs'), mockLoader);
    writeFileSync(
      join(scripts, 'release-publication.mjs'),
      'export const assertValidatedRelease = () => Promise.resolve();'
    );
    mkdirSync(join(root, jsRoot), { recursive: true });
    writeFileSync(
      join(root, jsRoot, 'package.json'),
      JSON.stringify({ name: 'fixture', version: '1.0.0' })
    );
    const pkg = { name: 'fixture', version: '1.0.0' };
    writeFileSync(
      join(root, jsRoot, 'package-lock.json'),
      JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { '': pkg } })
    );
    return spawnSync(
      process.execPath,
      [join(scripts, script), '--js-root', jsRoot],
      {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          FAIL_COMMAND: failCommand,
          FIXTURE_LOCK: join(root, jsRoot, 'package-lock.json'),
          VERSION_MODE: mode,
        },
      }
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('version command failures', () => {
  if (canSpawn) {
    for (const jsRoot of ['.', 'js']) {
      it(`stops after changeset fails in ${jsRoot}`, () => {
        const result = runFixture(
          'changeset-version.mjs',
          'npx --no-install changeset version',
          'changeset',
          jsRoot
        );
        expect(result.status).toBe(1);
        expect(result.stdout).not.toContain('Synchronizing package-lock.json');
        expect(result.stderr).toContain('exit 1');
      });

      it(`fails when lockfile synchronization fails in ${jsRoot}`, () => {
        const result = runFixture(
          'changeset-version.mjs',
          'change-lock',
          'changeset',
          jsRoot
        );
        expect(result.stdout).toContain(
          `COMMAND: ${jsRoot === '.' ? '' : `cd ${jsRoot} && `}npx --no-install changeset version`
        );
        expect(result.status).toBe(1);
        expect(result.stdout).not.toContain('Version bump complete');
      });
    }

    for (const mode of ['changeset', 'instant']) {
      it(`does not commit or push after ${mode} versioning fails`, () => {
        const command =
          mode === 'changeset'
            ? 'npm run changeset:version'
            : 'node scripts/instant-version-bump.mjs';
        const result = runFixture('version-and-commit.mjs', command, mode);
        expect(result.stdout).toContain(command);
        expect(result.status).toBe(1);
        expect(result.stdout).not.toContain('COMMAND: git add');
        expect(result.stdout).not.toContain('push-main-with-rebase-retry.mjs');
      });
    }

    it('completes when versioning and lockfile synchronization succeed', () => {
      const result = runFixture('changeset-version.mjs', 'never-fail');
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Version bump complete');
    });
  }
});
