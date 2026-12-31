import { describe, it, expect } from 'test-anywhere';
import { diagnostics } from '../src/security/diagnostics.js';
import { runCommand } from './fixtures/cli-runner.js';
import { doctorApi } from './fixtures/doctor-api.js';

const path = '.github/workflows/security.yml';
const languages = [
  'actions',
  'python',
  'javascript-typescript',
  'csharp',
  'rust',
];
const ref = 'refs/heads/main';
const jobs = languages.map((language, index) => ({
  id: index + 1,
  name: `CodeQL (${language})`,
  conclusion: 'success',
  run_attempt: 1,
}));
const rows = languages.map((language) => ({
  category: `language:${language}`,
  analysis_key: `${path}:codeql`,
  commit_sha: 'tip',
  tool: { name: 'CodeQL' },
  ref,
  error: '',
  warning: '',
}));
async function scan({
  analyses = rows,
  attempt = 1,
  extra = [],
  text = '',
} = {}) {
  const run = {
    id: 12,
    head_sha: 'tip',
    head_branch: 'main',
    run_attempt: attempt,
    conclusion: extra.length ? 'failure' : 'success',
  };
  const [report] = await diagnostics({
    repo: { owner: 'demo', name: 'repo' },
    branch: 'main',
    advanced: new Set([path]),
    rest: { request: () => Promise.resolve(analyses) },
    settings: {
      toolStatus: () => [{ workflow: path, status: 'Workflow runs failing' }],
    },
    latest: [{ run, path, jobs: [...jobs, ...extra] }],
    baseline: { settings: [{ id: 'dependency-graph', condition: 'disabled' }] },
    failures: [{ runId: 12, matches: [{ jobId: 6, text }] }],
  });
  return report;
}
describe('CodeQL workflow evidence', () => {
  it('distinguishes sibling failures and re-evaluates a partial retry', async () => {
    const graph = { id: 6, name: 'Check dependencies', conclusion: 'failure' };
    const audit = { id: 7, name: 'Audit npm lock', conclusion: 'failure' };
    const first = await scan({
      extra: [graph, audit],
      text: 'HTTP 403 Forbidden',
    });
    expect(first.codeql.diagnosis).toBe('sibling-jobs-failed');
    expect(first.blockers[0].command).toBe(undefined);
    expect(first.blockers[0].remedy).toContain('access');
    const retry = await scan({
      attempt: 2,
      extra: [{ ...graph, conclusion: 'success' }, audit],
    });
    expect(retry.blockers.map((job) => job.name)).toEqual(['Audit npm lock']);
    expect(retry.attempt).toBe(2);
    expect(retry.codeql.current.length).toBe(5);
    expect((await scan()).codeql.diagnosis).toBe('latest-scan-passed');
  });
  it('keeps stale, failed, and rejected analyses distinct', async () => {
    const stale = await scan({
      analyses: rows.map((row) => ({ ...row, commit_sha: 'old' })),
    });
    expect(stale.codeql.diagnosis).toBe('stale-configuration');
    const broken = await scan({
      analyses: [{ ...rows[0], error: 'analysis failed' }],
    });
    expect(broken.codeql.diagnosis).toBe('analysis-error');
    const extra = [{ id: 6, name: 'CodeQL', conclusion: 'failure' }];
    expect((await scan({ extra })).codeql.diagnosis).toBe('codeql-failed');
    expect(
      (await scan({ extra, text: 'SARIF upload rejected' })).codeql.diagnosis
    ).toBe('upload-rejected');
  });
  it('recognizes a repository-local comparison wrapper without rerunning from static evidence', async () => {
    const github = doctorApi({
      files: {
        [path]:
          'jobs:\n  review:\n    steps:\n      - run: bash scripts/check.sh "$BASE"\n',
        'scripts/check.sh':
          'gh api repos/demo/repo/dependency-graph/compare/a...b',
      },
    });
    const result = await runCommand(['doctor', 'acme/one', '--json'], {
      github,
    });
    expect(
      JSON.parse(result.output).repositories[0].findings[0].evidence[0].file
    ).toBe('scripts/check.sh');
    expect(github.writes()).toEqual([]);
  });
});

it('fetches one same-repository tool status page for duplicate configuration links', async () => {
  const { toolStatus } = await import('../src/browser/tool-status.js');
  const { DOMParser } = await import('linkedom');
  const { createFakeSession } = await import('./fixtures/fake-browser.js');
  const url = 'https://github.com/demo/repo/settings/security_analysis';
  const tool = '/demo/repo/security/code-scanning/tools/CodeQL/status';
  const session = createFakeSession({
    start: url,
    routes: {
      [url]: `<a href="${tool}#1"></a><a href="${tool}#2"></a><a href="https://example.org${tool}"></a>`,
    },
  });
  const original = globalThis.fetch;
  const calls = [];
  try {
    globalThis.DOMParser = DOMParser;
    globalThis.fetch = (href) => {
      calls.push(href);
      return Promise.resolve({
        ok: true,
        text: () =>
          '<html><body><li>Workflow runs failing <a href="/demo/repo/actions/workflows/security.yml">security.yml</a></li></body></html>',
      });
    };
    const result = await toolStatus(session, { owner: 'demo', name: 'repo' });
    expect(calls).toEqual([`https://github.com${tool}`]);
    expect(result[0].workflow).toBe(path);
    expect(result[0].status).toBe('Workflow runs failing');
  } finally {
    globalThis.fetch = original;
    delete globalThis.DOMParser;
  }
});
