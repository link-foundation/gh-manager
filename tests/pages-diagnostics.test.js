import { describe, it, expect } from 'test-anywhere';
import { runCommand } from './fixtures/cli-runner.js';
import { doctorApi } from './fixtures/doctor-api.js';

const path = '.github/workflows/ci.yml';
const script = 'scripts/deploy-pages.mjs';
const sha = 'a'.repeat(40);
const failure =
  'Creating the Pages deployment failed: POST /repos/acme/one/pages/deployments: HTTP 404 Not Found';
const source = `const buildVersion = createHash('sha256')
  .update(JSON.stringify([repository, uploadId, sourceSha]))
  .digest('hex');
request('POST', url, { artifact_id: uploadId, pages_build_version: buildVersion });`;

function fixture({
  log = `ARTIFACT_ID: 42\n${failure}`,
  content = source,
  step = `run: node --throw-deprecation ${script}`,
  artifacts = [
    { id: 41, name: 'github-pages', expired: true },
    { id: 42, name: 'github-pages', expired: false },
  ],
  site = { build_type: 'workflow' },
} = {}) {
  const github = doctorApi({
    site,
    log,
    artifacts,
    otherFailure: true,
    files: {
      [path]: `jobs:\n  check:\n    name: Check\n    steps:\n      - uses: actions/configure-pages@v6\n      - ${step}\n`,
      [script]: content,
    },
  });
  github.run.head_sha = sha;
  return github;
}

async function scan(github) {
  const { output } = await runCommand(['doctor', 'acme/one', '--json'], {
    github,
  });
  const [job] = JSON.parse(output).repositories[0].diagnostics[0].blockers;
  return { job, output };
}

describe('Pages deployment evidence', () => {
  it('keeps an Actions site configured and identifies the failed upload and custom version without repairing it', async () => {
    const github = fixture();
    const result = await runCommand(
      ['doctor', 'acme/one', '--fix', '--yes', '--json'],
      { github }
    );
    const entry = JSON.parse(result.output).repositories[0];
    const [job, other] = entry.diagnostics[0].blockers;
    expect(job.url).toContain('/actions/runs/1/job/2');
    expect(job.pages.source).toBe('workflow');
    expect(job.pages.deployment).toBe('failed');
    expect(job.pages.httpStatus).toBe(404);
    expect(job.pages.artifacts).toEqual([
      { id: 42, name: 'github-pages', expired: false },
    ]);
    expect(job.pages.script).toBe(script);
    expect(job.pages.method).toBe('custom');
    expect(job.remedy).toContain('Possible pages_build_version mismatch');
    expect(job.command).toBe(undefined);
    expect(other.pages).toBe(undefined);
    expect(
      github.calls.some((c) => c.path.endsWith(script) && c.query.ref === sha)
    ).toBe(true);
    expect(github.writes()).toEqual([]);
  });

  for (const domain of ['repo', 'security']) {
    it(`prints the failed job and expired artifact in ${domain} status`, async () => {
      const github = fixture({
        log: `ARTIFACT_ID: 41\n${failure}`,
        content:
          'const buildVersion = sourceSha; request({ pages_build_version: buildVersion });',
      });
      const result = await runCommand([domain, 'status', 'acme/one'], {
        github,
      });
      expect(result.output).toContain('/actions/runs/1/job/2');
      expect(result.output).toContain('Pages source workflow');
      expect(result.output).toContain('HTTP 404');
      expect(result.output).toContain('41 expired');
      expect(result.output.includes('Possible pages_build_version')).toBe(
        false
      );
      expect(github.writes()).toEqual([]);
    });
  }

  it('keeps inaccessible metadata distinct from a missing artifact and never blames an unrelated script', async () => {
    for (const artifacts of [null, []]) {
      const github = fixture({
        step: 'uses: actions/deploy-pages@v5',
        artifacts,
      });
      const { job } = await scan(github);
      expect(job.pages.method).toBe('actions/deploy-pages');
      expect(job.pages.artifacts).toEqual(artifacts);
      expect(job.remedy.includes('mismatch')).toBe(false);
    }
  });

  it('reads the official action status even when the deployment step is renamed', async () => {
    const github = fixture({
      step: 'name: Publish\n        uses: actions/deploy-pages@v5',
      log: [
        'Creating Pages deployment with payload:',
        '"artifact_id": 42,',
        `"pages_build_version": "${sha}",`,
        'Creating Pages deployment failed',
        `Failed to create deployment (status: 404) with build version ${sha}. Ensure GitHub Pages has been enabled: https://github.com/acme/one/settings/pages`,
      ].join('\n'),
    });
    const { job } = await scan(github);
    expect(job.pages.method).toBe('actions/deploy-pages');
    expect(job.pages.source).toBe('workflow');
    expect(job.pages.httpStatus).toBe(404);
    expect(job.pages.artifacts.map((item) => item.id)).toEqual([42]);
    expect(job.pages.possibleBuildVersionMismatch).toBe(undefined);
    expect(job.command).toBe(undefined);
    expect(github.writes()).toEqual([]);
  });

  it('compares a logged version to the run SHA and withholds raw log content', async () => {
    for (const version of [sha, 'b'.repeat(64)]) {
      const github = fixture({
        log: `pages_build_version: ${version}\n${failure} private-body`,
      });
      const { job, output } = await scan(github);
      expect(job.pages.versionEvidence).toBe(
        version === sha ? undefined : 'logged-version'
      );
      expect(output.includes('private-body')).toBe(false);
      expect(
        github.calls.filter((call) => call.path.endsWith('/pages')).length
      ).toBe(1);
    }
  });

  it('leaves an unrelated 404 alone', async () => {
    const github = fixture({ log: 'HTTP 404 Not Found' });
    const { job } = await scan(github);
    expect(job.pages).toBe(undefined);
    expect(github.calls.some((c) => c.path.endsWith('/artifacts'))).toBe(false);
    expect(github.writes()).toEqual([]);
  });
});
