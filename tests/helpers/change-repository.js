import { blankEnv } from './env.js';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';

export const scriptPath = fileURLToPath(
  new URL('../../scripts/detect-code-changes.mjs', import.meta.url)
);

export function runGit(root, args) {
  const result = spawnSync(
    'git',
    ['-c', 'user.name=CI Test', '-c', 'user.email=ci@example.com', ...args],
    {
      cwd: root,
      encoding: 'utf8',
    }
  );

  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed\nstdout:\n${result.stdout}\nstderr:\n${
        result.stderr
      }`
    );
  }
}

export function commit(root, message) {
  runGit(root, ['add', '.']);
  runGit(root, ['commit', '-m', message]);
}

export function runDetectCodeChanges(root, eventName, range = {}) {
  const outputFile = path.join(root, 'github-output.txt');
  const result = spawnSync(process.execPath, [scriptPath], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...blankEnv(process.env, (key) => /^(GITHUB_|CI$|JS_ROOT$)/.test(key)),
      GITHUB_EVENT_NAME: eventName,
      GITHUB_OUTPUT: outputFile,
      ...(eventName === 'push' && !range.GITHUB_BEFORE_SHA
        ? pushRangeOf(root)
        : {}),
      ...range,
    },
  });

  return {
    outputs: readFileSync(outputFile, 'utf8'),
    result,
  };
}

export function spawnGit(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  return result.stdout.trim();
}

export function pushRangeOf(root) {
  const [before, after] = spawnGit(root, ['rev-parse', 'HEAD^1', 'HEAD']).split(
    /\r?\n/
  );
  return { GITHUB_BEFORE_SHA: before, GITHUB_AFTER_SHA: after };
}
