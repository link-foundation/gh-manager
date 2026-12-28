import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { it, expect } from 'test-anywhere';
import { registryGitHub } from '../examples/registry-github.js';

it('stops the executable, then starts a new process using only the second GitHub actor', () => {
  const home = mkdtempSync(join(tmpdir(), 'actor-cli-'));
  const trace = join(home, 'trace');
  const invoke = (...args) =>
    spawnSync(
      'node',
      [
        '--import',
        './experiments/mock-actor-cli.mjs',
        'bin/gh-manager.js',
        'auth',
        'status',
        '--api-only',
        '--json',
        '--yes',
        ...args,
      ],
      {
        env: {
          PATH: process.env.PATH,
          GH_MANAGER_HOME: home,
          ACTOR_TRACE: trace,
        },
        encoding: 'utf8',
      }
    );
  try {
    const first = invoke();
    expect(first.status).toBe(7);
    const { choices, resume } = JSON.parse(first.stdout);
    expect(choices.length).toBe(2);
    writeFileSync(trace, '');
    const second = invoke('--resume', resume, '--choice', '2');
    expect(second.status).toBe(0);
    expect(JSON.parse(second.stdout).api.actor.login).toBe('bravo');
    expect(readFileSync(trace, 'utf8').trim().split('\n')).toEqual([
      'gh auth token --hostname github.com --user bravo',
      'bravo https://api.github.com/user',
    ]);
    expect(
      first.stdout + first.stderr + second.stdout + second.stderr
    ).not.toContain('fixture-');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it('binds PRM service retries and gh children to the same explicit GitHub token', async () => {
  const env = { GH_MANAGER_TOKEN: 'automation', GH_TOKEN: 'different' };
  const result = await registryGitHub(
    ({ token }) => ({ scanRequest: () => token }),
    { env, registry: 'npm', action: 'scan', repository: 'org/repo' }
  );
  expect(result.services.scanRequest()).toBe('automation');
  expect(result.ghEnv.GH_TOKEN).toBe('automation');
  expect(env.GH_TOKEN).toBe('different');
});
