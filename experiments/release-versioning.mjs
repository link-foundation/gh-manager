#!/usr/bin/env node

// Run the real release command in a disposable package. --without-deno
// verifies that npm can synchronize versions without a Deno executable.
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { runCommand } from '../scripts/run-command.mjs';

const withoutDeno = process.argv.includes('--without-deno');
const root = mkdtempSync(join(tmpdir(), 'gh-manager-release-'));
const readJson = (file) => JSON.parse(readFileSync(join(root, file), 'utf8'));

try {
  for (const entry of [
    'package.json',
    'package-lock.json',
    'deno.json',
    'deno.lock',
    'CHANGELOG.md',
    '.changeset',
    'scripts',
  ]) {
    cpSync(entry, join(root, entry), { recursive: true });
  }
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'dir');
  const oldVersion = readJson('package.json').version;
  const env = { ...process.env, CI_SCRIPTS_DEBUG: '1', DEBUG: '1' };
  if (withoutDeno) {
    env.PATH = env.PATH.split(delimiter)
      .filter((entry) => !existsSync(join(entry, 'deno')))
      .join(delimiter);
  }
  const result = await runCommand('npm', ['run', 'changeset:version'], {
    cwd: root,
    env,
  });
  assert.equal(result.code, 0);
  const version = readJson('package.json').version;
  assert.notEqual(version, oldVersion);
  const lock = readJson('package-lock.json');
  assert.equal(lock.version, version);
  assert.equal(lock.packages[''].version, version);
  console.log(
    `Verified version bump ${oldVersion} -> ${version} and synchronized npm lockfile.`
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
