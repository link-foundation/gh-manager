import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, it, expect } from 'test-anywhere';

const workflow = (name) =>
  parse(readFileSync(`.github/workflows/${name}.yml`, 'utf8'));
const release = workflow('release');

describe('CI coverage by event', () => {
  for (const name of [
    'release',
    'example-app',
    'links',
    'security',
    'workflows',
  ]) {
    it(`checks synchronized and ready PRs and requires positive evidence in ${name}`, () => {
      const { on, jobs } = workflow(name);
      expect(on.pull_request.types).toEqual([
        'synchronize',
        'ready_for_review',
      ]);
      const required = jobs['pipeline-status'].steps.find(
        (step) => step.env?.NEEDS_JSON
      ).env.REQUIRED_SUCCESS_JOBS;
      for (const [id, job] of Object.entries(jobs)) {
        if (!job.if && !job.needs) {
          expect(required).toContain(id);
        }
      }
    });
  }
  it('keeps full platform coverage for ready, manual and default branch runs', () => {
    for (const job of [
      release.jobs.test,
      workflow('example-app').jobs['desktop-package'],
    ]) {
      expect(job.strategy.matrix.os).toContain(
        `github.event.action == 'synchronize' && '["ubuntu-24.04"]' || '["ubuntu-24.04","macos-15-intel","windows-2025"]'`
      );
    }
    expect(release.jobs.test.strategy.matrix.runtime).toContain(
      '["node","bun","deno"]'
    );
  });
  it('defaults to a non-publishing manual run with tests and audit', () => {
    expect(release.on.workflow_dispatch.inputs.release_mode.default).toBe(
      'checks'
    );
    for (const job of ['test', 'npm-audit']) {
      expect(release.jobs[job].if).toContain("release_mode == 'checks'");
    }
    for (const job of [
      'release',
      'release-preflight',
      'instant-release',
      'changeset-pr',
    ]) {
      expect(release.jobs[job].if).not.toContain("release_mode == 'checks'");
    }
  });
});
