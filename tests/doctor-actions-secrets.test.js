import { URLSearchParams } from 'node:url';
import { describe, it, expect } from 'test-anywhere';
import { createDoctor } from '../src/doctor/manager.js';
import { doctorApi } from './fixtures/doctor-api.js';
import { runCommand } from './fixtures/cli-runner.js';

const path = '.github/workflows/ci.yml';
const name = 'PROVIDER_ACCESS';
const sha = 'a'.repeat(40);
const prSha = 'b'.repeat(40);
const tip = 'c'.repeat(40);
const condition =
  "github.ref == 'refs/heads/main' && github.event_name != 'pull_request'";
const workflow = `on:
  push:
    branches: [main]
  pull_request:
jobs:
  native:
    name: \${{ ${condition} && 'Native audit' || 'Native inventory only' }}
    steps:
      - name: Validate inventory
        run: inventory
      - name: Check configuration
        if: ${condition}
        env:
          CONFIGURED: \${{ secrets.PROVIDER_ACCESS != '' }}
        run: |
          if [[ "$CONFIGURED" != true ]]; then
            echo "::error::Please set PROVIDER_ACCESS in Actions secrets"
            exit 1
          fi
      - name: Audit dependencies
        if: ${condition}
        env:
          CREDENTIAL: \${{ secrets['PROVIDER_ACCESS'] }}
        run: |
          if ! audit; then
            echo "::error::Check provider availability and token activation"
            exit 1
          fi
`;
const start = '2026-12-29T09:33:16Z';
const message = 'Please set PROVIDER_ACCESS in Actions secrets';
const errorLog = (text) =>
  `echo "::error::${message}"\n2026-12-29T09:33:16.14Z ##[error]${text} withheld-value`;
const metadata = { name, value: 'withheld-value' };

function job(id, guard, audit) {
  return {
    id,
    name: id === 4 ? 'Native inventory only' : 'Native audit',
    conclusion: [guard, audit].includes('failure') ? 'failure' : 'success',
    steps: [
      'Validate inventory',
      'Check configuration',
      'Audit dependencies',
    ].map((step, i) => ({
      name: step,
      number: i + 3,
      conclusion: ['success', guard, audit][i],
      started_at: start,
      completed_at: start,
    })),
  };
}

function fixture({
  workflows,
  own = [],
  environment = [],
  mergeSha = sha,
  total,
  duplicate = false,
  inherited = [],
  org = [],
  log = errorLog(message),
  guard = 'failure',
  audit = 'skipped',
  source = workflow,
  prJob = job(4, 'skipped', 'skipped'),
} = {}) {
  const main = job(2, guard, audit);
  const api = doctorApi({
    workflows,
    files: { [path]: '# tip changed' },
    log,
    conclusion: main.conclusion,
  });
  Object.assign(api.run, { event: 'push', head_sha: sha });
  const read = api.rest.request;
  api.rest.request = async (url, options) => {
    const [route, query] = url.replace('/repos/acme/one/', '').split('?');
    const params = new URLSearchParams(query);
    api.calls.push({ path: route, method: options?.method ?? 'GET' });
    const lists = {
      'environments/production/secrets': environment,
      'actions/secrets': own,
      'actions/organization-secrets': inherited,
      '/orgs/acme/actions/secrets': org,
    };
    if (Object.hasOwn(lists, route)) {
      if (!lists[route]) {
        throw Object.assign(new Error('withheld-value'), { status: 403 });
      }
      const list = lists[route];
      const offset = (Number(params.get('page')) - 1) * 100;
      return {
        secrets: list.slice(offset, offset + 100),
        total_count: total ?? list.length,
      };
    }
    switch (route) {
      case 'actions/workflows/ci.yml/runs':
        if (params.get('event') === 'pull_request') {
          expect(params.get('head_sha')).toBe(prSha);
          return {
            workflow_runs: [
              {
                id: 3,
                head_sha: prSha,
                head_branch: 'feature',
                event: 'pull_request',
                conclusion: 'success',
              },
            ],
          };
        }
        break;
      case 'actions/runs/1/jobs':
        return { jobs: duplicate ? [main, { ...main, id: 11 }] : [main] };
      case 'actions/runs/3/jobs':
        return { jobs: [prJob] };
      case 'commits/main':
        return { sha: tip };
      case `commits/${tip}/check-runs`:
        return { total_count: 0, check_runs: [] };
      case `commits/${sha}/pulls`:
        return [
          { number: 9, merge_commit_sha: mergeSha, head: { sha: prSha } },
        ];
      case `contents/${path}`:
        expect([sha, prSha].includes(params.get('ref'))).toBe(true);
        return {
          encoding: 'base64',
          content: Buffer.from(source).toString('base64'),
        };
    }
    return read(url, options);
  };
  return api;
}
async function scan(options) {
  const api = fixture(options);
  const report = await createDoctor({ rest: api.rest }).scan(
    { repo: 'acme/one' },
    {
      actionsSecrets: true,
      fix: true,
      confirm: () => true,
    }
  );
  expect(api.writes()).toEqual([]);
  expect(JSON.stringify(report).includes('withheld-value')).toBe(false);
  return report.repositories[0];
}
describe('Doctor workflow inventory', () => {
  it('checks only repository workflows in a mixed Actions inventory', async () => {
    const api = fixture({
      workflows: [
        { id: 8, path: 'dynamic/dependabot/dependabot-updates' },
        { id: 7, path },
        { id: 9, path: 'dynamic/dependabot/update-graph' },
        { id: 10, path: 'dynamic/pages/pages-build-deployment' },
      ],
    });
    const cli = await runCommand(
      ['doctor', 'acme/one', '--actions-secrets', '--json'],
      { github: api }
    );
    const report = JSON.parse(cli.output);
    const [entry] = report.repositories;
    expect(report.remaining).toBe(1);
    expect(entry.errors).toEqual([]);
    expect(entry.findings[0].context).toBe(name);
    expect(entry.findings[0].current).toBe('missing');
    expect(entry.actionsSecrets[0].pullRequest.coverage).toBe('inventory-only');
    expect(
      api.calls
        .filter((c) => c.path.startsWith('actions/workflows'))
        .map((c) => c.path)
    ).toEqual([
      'actions/workflows',
      'actions/workflows/ci.yml/runs',
      'actions/workflows/ci.yml/runs',
    ]);
    expect(
      api.calls.filter((c) => c.path === 'actions/runs/1/jobs').length
    ).toBe(1);
    expect(api.writes()).toEqual([]);
  });

  it('keeps real workflow access errors separate from configuration findings', async () => {
    const api = fixture({
      workflows: [
        { id: 8, path: '.github/workflows/private.yaml' },
        { id: 7, path },
        { id: 7, path },
      ],
    });
    const read = api.rest.request;
    api.rest.request = async (url, options) => {
      if (url.includes('/private.yaml/runs')) {
        throw Object.assign(new Error('HTTP 404'), { status: 404 });
      }
      return read(url, options);
    };
    const report = await createDoctor({ rest: api.rest }).scan(
      { repo: 'acme/one' },
      { actionsSecrets: true }
    );
    const [entry] = report.repositories;
    expect(entry.errors[0].workflow).toBe('.github/workflows/private.yaml');
    expect(entry.errors[0].error).toBe('HTTP 404');
    expect(entry.findings.length).toBe(1);
    expect(report.unresolvedFindings).toBe(1);
    expect(report.scanErrors).toBe(1);
    expect(report.exitCode).toBe(1);
  });

  it('reports a denied job inventory once without retrying it for secret evidence', async () => {
    const api = fixture();
    const read = api.rest.request;
    let attempts = 0;
    api.rest.request = async (url, options) => {
      if (url.includes('/runs/1/jobs')) {
        attempts++;
        throw Object.assign(new Error('HTTP 403'), { status: 403 });
      }
      return read(url, options);
    };
    const cli = await runCommand(['doctor', 'acme/one', '--actions-secrets'], {
      github: api,
    });
    expect(attempts).toBe(1);
    expect(cli.code).toBe(1);
    expect(cli.errors).toContain('HTTP 403');
    expect(cli.output).toContain('0 unresolved finding(s), 1 scan error(s)');
  });
});

describe('Doctor Actions secret correlation', () => {
  it('links the actual guard failure, inventory-only PR and unchecked version tip without a write', async () => {
    const entry = await scan();
    expect(entry.findings.length).toBe(1);
    const [finding] = entry.findings;
    expect(finding.current).toBe('missing');
    expect(finding.fixable).toBe(false);
    expect(finding.reason.includes('only')).toBe(true);
    expect(entry.reruns).toEqual([]);
    expect(entry.actionsSecrets.length).toBe(1);
    const [item] = entry.actionsSecrets;
    expect(item.name).toBe(name);
    expect(item.defaultRun.guard.number).toBe(4);
    expect(item.defaultRun.guard.condition).toBe(condition);
    expect(item.defaultRun.event).toBe('push');
    expect(item.defaultRun.pushBranches).toEqual(['main']);
    expect(item.defaultRun.logLine).toBe(2);
    expect(item.defaultRun.coverage).toBe('configuration-failed');
    expect(item.defaultRun.audit.conclusion).toBe('skipped');
    expect(item.defaultRun.jobUrl).toBe(
      'https://github.com/acme/one/actions/runs/1/job/2'
    );
    expect(item.defaultRun.commitUrl.endsWith(sha)).toBe(true);
    expect(item.tip.commitUrl.endsWith(tip)).toBe(true);
    expect(item.tip.checkRuns).toBe(0);
    expect(item.pullRequest.coverage).toBe('inventory-only');
    expect(item.pullRequest.sha).toBe(prSha);
    expect(item.scopes).toEqual({
      repository: 'missing',
      inherited: 'missing',
      organization: 'missing',
    });
  });

  for (const [label, options, state] of [
    ['incomplete listing', { total: 1 }, 'inaccessible'],
    [
      'environment secret',
      {
        source: workflow.replace(
          '  native:',
          '  native:\n    environment: production'
        ),
        environment: [metadata],
      },
      'present-but-unavailable',
    ],
    [
      'name on a second page',
      {
        own: [
          ...Array.from({ length: 100 }, (_, i) => ({ name: `OTHER_${i}` })),
          metadata,
        ],
      },
      'present-but-unavailable',
    ],
    ['unreadable repository', { own: null }, 'inaccessible'],
    ['unreadable inherited inventory', { inherited: null }, 'inaccessible'],
    ['unshared organization secret', { org: [metadata] }, 'inaccessible'],
    [
      'inherited but empty at runtime',
      { inherited: [metadata] },
      'present-but-unavailable',
    ],
    [
      'rejected by provider',
      {
        own: [metadata],
        guard: 'success',
        audit: 'failure',
        log: errorLog('401 Unauthorized'),
      },
      'present-but-rejected',
    ],
  ]) {
    it(label, async () => {
      const entry = await scan(options);
      expect(entry.findings[0]?.current).toBe(state);
    });
  }
});
describe('Doctor secret evidence and CLI', () => {
  it('does not treat an echoed command or an unrelated failed step as a missing secret', async () => {
    for (const options of [
      { log: errorLog('Network failed') },
      { audit: 'failure', guard: 'success' },
    ]) {
      const entry = await scan(options);
      expect(entry.findings).toEqual([]);
    }
  });
  it('discards command groups and numeric inventory data in the same second', async () => {
    const log = [
      '{"part":401}',
      '##[group]Run check',
      'if test -z "$TOKEN"; then echo "::error::Please set PROVIDER_ACCESS"; fi',
      '##[endgroup]',
      '##[error]Network failed',
    ].join('\n');
    const entry = await scan({ log });
    expect(entry.findings).toEqual([]);
  });
  it('requires named rejection evidence when multiple credentials are in scope', async () => {
    const source = workflow.replace(
      '          CREDENTIAL:',
      '          OTHER: ${{ secrets.OTHER }}\n          CREDENTIAL:'
    );
    const entry = await scan({
      source,
      own: [metadata],
      guard: 'success',
      audit: 'failure',
      log: errorLog('401 Unauthorized'),
    });
    expect(entry.findings).toEqual([]);
  });
  it('does not attribute unrelated PRs or ambiguous jobs', async () => {
    const entry = await scan({ mergeSha: prSha });
    expect(entry.actionsSecrets[0].pullRequest).toBe(undefined);
    expect((await scan({ duplicate: true })).findings).toEqual([]);
  });
  it('ignores evidence outside the failed step and never assumes a provider finding', async () => {
    const entry = await scan({
      guard: 'success',
      audit: 'failure',
      log: errorLog('401 Unauthorized').replace('09:33:16', '09:33:15'),
    });
    expect(entry.findings).toEqual([]);
    expect(entry.actionsSecrets[0].defaultRun.coverage).toBe('audit-failed');
  });
  it('does not return log contents with partial log errors', async () => {
    const api = fixture();
    const original = api.rest.request;
    api.rest.request = async (url, options) => {
      const response = await original(url, options);
      if (url.includes('/runs/1/jobs')) {
        response.jobs.push({
          id: 5,
          name: 'Unavailable',
          conclusion: 'failure',
        });
      }
      return response;
    };
    const cli = await runCommand(
      ['doctor', 'acme/one', '--actions-secrets', '--json'],
      { github: api }
    );
    expect(cli.code).toBe(1);
    expect(JSON.parse(cli.output).repositories[0].errors.length).toBe(1);
    expect((cli.output + cli.errors).includes('withheld-value')).toBe(false);
  });
  it('reports a successful audit separately from skipped or failed coverage', async () => {
    const entry = await scan({
      guard: 'success',
      audit: 'success',
      prJob: job(4, 'success', 'success'),
    });
    expect(entry.findings).toEqual([]);
    expect(entry.actionsSecrets[0].defaultRun.coverage).toBe('audit-passed');
    expect(entry.actionsSecrets[0].pullRequest.coverage).toBe('audit-passed');
  });
  it('requires opt-in and renders safe CLI evidence', async () => {
    const api = fixture();
    const original = await runCommand(['doctor', 'acme/one'], { github: api });
    expect(original.code).toBe(0);
    expect(api.calls.some((call) => call.path.endsWith('secrets'))).toBe(false);
    const cli = await runCommand(['doctor', 'acme/one', '--actions-secrets'], {
      github: api,
    });
    expect(cli.code).toBe(1);
    for (const value of [
      name,
      'inventory-only',
      sha,
      tip,
      'Check configuration',
      'missing',
    ]) {
      expect(cli.output.includes(value)).toBe(true);
    }
    expect((cli.output + cli.errors).includes('withheld-value')).toBe(false);
  });
});
