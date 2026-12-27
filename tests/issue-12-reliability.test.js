import { describe, it, expect } from 'test-anywhere';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { itUnless, noPosixShell, sandboxed } from './helpers/skip.js';
import { parse } from 'yaml';

const job = parse(readFileSync('.github/workflows/preview-images.yml', 'utf8'))
  .jobs['preview-regen'];

describe('preview regeneration shell contract', () => {
  it('uses Bash for container steps and passes drift through the environment', () => {
    expect(job.defaults?.run?.shell).toBe('bash');
    const summary = job.steps.find(
      (step) => step.name === 'Summarize regeneration result'
    );
    expect(summary.env?.DRIFT).toBe('${{ steps.drift.outputs.drift }}');
    expect(summary.run).not.toContain('${{');
  });

  const shellTest = itUnless(sandboxed, noPosixShell);
  shellTest('fails the drift step when Git cannot inspect the checkout', () => {
    const drift = job.steps.find((step) => step.id === 'drift');
    const cwd = mkdtempSync(join(tmpdir(), 'preview-status-'));
    try {
      const result = spawnSync('bash', ['-e', '-c', drift.run], {
        cwd,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_DIR: join(cwd, 'absent'),
          GITHUB_OUTPUT: join(cwd, 'output'),
        },
      });
      expect(result.status).toBe(128);
      expect(result.stdout).not.toContain('already current');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
  shellTest(
    'reports regeneration, drift and commit outcomes separately',
    () => {
      const summary = job.steps.find(
        (step) => step.name === 'Summarize regeneration result'
      );
      for (const [env, expected] of [
        [{ DRIFT: 'false' }, 'up to date'],
        [
          { DRIFT: 'true', COMMIT: 'success', LANDED: 'true' },
          'committed to main',
        ],
        [{ DRIFT: 'true', COMMIT: 'failure' }, 'not committed'],
        [
          { DRIFT: 'true', COMMIT: 'success', LANDED: 'false' },
          'not committed',
        ],
        [{ DRIFT_OUTCOME: 'failure' }, 'could not be checked'],
        [{ REGENERATE: 'failure' }, 'not regenerated'],
      ]) {
        const work = mkdtempSync(join(tmpdir(), 'preview-summary-'));
        try {
          const result = spawnSync(
            job.defaults?.run?.shell ?? 'sh',
            ['-e', '-c', summary.run],
            {
              cwd: work,
              encoding: 'utf8',
              env: {
                ...process.env,
                REGENERATE: 'success',
                DRIFT_OUTCOME: 'success',
                ...env,
              },
            }
          );
          expect(result.status).toBe(0);
          expect(result.stdout).toContain(expected);
          expect(result.stderr).toBe('');
        } finally {
          rmSync(work, { recursive: true, force: true });
        }
      }
    }
  );
});
