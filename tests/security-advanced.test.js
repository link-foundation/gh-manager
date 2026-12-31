import { describe, it, expect } from 'test-anywhere';
import { runCommand } from './fixtures/cli-runner.js';
import { securityGitHub } from './fixtures/github-security-pages.js';
import { createFakeSession } from './fixtures/fake-browser.js';
import { createSecurityGateway } from '../src/security/gateway.js';
import { findSecurityFeature } from '../src/security/features.js';
import { advanced } from '../src/security/advanced.js';
import { doctorApi } from './fixtures/doctor-api.js';

const slug = 'link-foundation/gh-manager';
const fixes = 'automated-security-fixes';
const grouped = 'grouped-security-updates';
const graph = 'dependency-graph';
const log = { debug: () => {} };
function setup(options) {
  const github = securityGitHub(options);
  const session = createFakeSession({ routes: github.routes });
  const gateway = createSecurityGateway({
    ...github,
    log,
    getSession: () => Promise.resolve(session),
    verificationTimeout: 0,
  });
  return { github, session, gateway };
}

describe('advanced security checks', () => {
  for (const status of [403, 404]) {
    it(`exposes HTTP ${status} in one focused request without a session`, async () => {
      const github = securityGitHub();
      const paths = [];
      github.rest.send = (path) => {
        paths.push(path);
        return Promise.resolve({ status, ok: false });
      };
      const result = await runCommand(
        ['security', 'status', slug, '--feature', graph, '--json'],
        { github }
      );
      const [row] = JSON.parse(result.output)[0].features;
      expect(paths).toEqual([`/repos/${slug}/dependency-graph/sbom`]);
      expect(row.probe).toBe(paths[0]);
      expect(row.httpStatus).toBe(status);
      expect(row.state).toBe('unknown');
      expect(result.sessions.length).toBe(0);
    });
  }
  for (const [enabled, paused] of [
    [true, true],
    [true, false],
    [false, false],
    [true, undefined],
  ]) {
    it(`retains enabled=${enabled} paused=${paused}`, async () => {
      const { github, gateway } = setup();
      const send = github.rest.send;
      github.rest.send = (path, options) =>
        path.endsWith(fixes)
          ? Promise.resolve({
              ok: true,
              status: 200,
              body: { enabled, paused },
            })
          : send(path, options);
      const status = await gateway.readFeature(findSecurityFeature(fixes));
      expect(status.enabled).toBe(enabled);
      expect(status.paused).toBe(paused);
      expect(Object.hasOwn(status, 'paused')).toBe(paused !== undefined);
      if (paused) {
        const result = await runCommand(
          ['security', fixes, slug, '--enable', '--yes'],
          { github }
        );
        expect(result.code).toBe(1);
        expect(result.errors).toContain('paused');
        const text = await runCommand(
          ['security', 'status', slug, '--feature', fixes],
          { github }
        );
        expect(text.output).toContain('paused=true');
        expect((await advanced(gateway, {})).ready).toBe(false);
      }
    });
  }
  it('uses one metadata read per inventory and reuses the page before clicking', async () => {
    const { gateway, github, session } = setup();
    const reads = () =>
      github.rest.fetchImpl.calls.filter(
        (call) => call.path === `/repos/${slug}` && call.method === 'GET'
      ).length;
    const goto = session.commander.goto;
    let navigations = 0;
    session.commander.goto = (options) => {
      navigations++;
      return goto(options);
    };
    await gateway.readAll();
    expect(reads()).toBe(1);
    const result = await gateway.setFeature({
      feature: findSecurityFeature(grouped),
      enabled: true,
    });
    expect(result.verifiedBy).toBe('page');
    expect(navigations).toBe(1);
    github.state.features[grouped] = 'disabled';
    const second = await gateway.readAll();
    expect(second.find((row) => row.id === grouped).state).toBe('disabled');
    expect(reads()).toBe(2);
  });
  it('previews five controls, rechecks implicit graph changes and writes nothing on repeat', async () => {
    const github = securityGitHub();
    const send = github.rest.send;
    github.rest.send = async (path, options) => {
      const response = await send(path, options);
      if (path.endsWith('vulnerability-alerts') && options?.method === 'PUT') {
        github.state.features[graph] = 'enabled';
      }
      return response;
    };
    const command = ['security', 'advanced', slug, '--json'];
    const writes = () =>
      github.rest.fetchImpl.calls.filter((call) => call.method !== 'GET')
        .length;
    const preview = await runCommand(command, { github });
    expect(JSON.parse(preview.output)[0].advanced.settings.length).toBe(5);
    expect(writes()).toBe(0);
    for (let i = 0; i < 2; i++) {
      const result = await runCommand([...command, '--enable', '--yes'], {
        github,
      });
      expect(JSON.parse(result.output)[0].advanced.ready).toBe(true);
      expect(writes()).toBe(3);
      expect(github.state.clicks).toEqual([
        { feature: grouped, action: 'enable' },
      ]);
    }
  });
  it('skips private reporting for private repositories and respects policy', async () => {
    const { gateway } = setup({ locked: [grouped] });
    const report = await advanced(gateway, { private: true });
    expect(report.settings[0].condition).toBe('unsupported');
    expect(report.settings.at(-1).condition).toBe('organization-managed');
  });
  for (const command of [
    ['repo', 'status'],
    ['security', 'status'],
    ['doctor'],
  ]) {
    it(`separates actual job evidence from optional warnings in ${command.join(' ')}`, async () => {
      const github = doctorApi({
        log: 'Dependency graph is disabled',
        otherFailure: true,
      });
      const result = await runCommand([...command, 'acme/one', '--json'], {
        github,
      });
      const report = JSON.parse(result.output);
      const entry = (report.repositories ?? report)[0];
      const job = entry.diagnostics[0].blockers.find((item) => item.id === 2);
      expect(job.command).toBe(
        'gh-manager security advanced acme/one --enable --yes'
      );
      expect(job.url).toContain('/job/2');
      expect(entry.advanced.warnings.length > 0).toBe(true);
      expect(github.writes()).toEqual([]);
    });
  }
});

it('retries only a verified graph failure when explicitly authorized', async () => {
  const github = doctorApi({
    log: 'The dependency graph of acme/one is disabled',
    otherFailure: true,
  });
  const send = github.rest.send;
  github.rest.send = (path, options) => {
    if (
      path.endsWith('automated-security-fixes') ||
      path.endsWith('private-vulnerability-reporting')
    ) {
      return Promise.resolve({
        status: 200,
        ok: true,
        body: { enabled: true },
      });
    }
    if (path.endsWith('/sbom') && github.state.features[graph] === 'enabled') {
      return Promise.resolve({ status: 200, ok: true, body: { sbom: {} } });
    }
    return send(path, options);
  };
  const command = [
    'security',
    'advanced',
    'acme/one',
    '--enable',
    '--yes',
    '--rerun',
    '--json',
  ];
  const result = await runCommand(command, { github });
  expect(JSON.parse(result.output)[0].reruns.map((job) => job.jobId)).toEqual([
    2,
  ]);
  const second = await runCommand(command, { github });
  expect(JSON.parse(second.output)[0].reruns).toEqual([]);
  expect(
    github.writes().filter((call) => call.path.endsWith('/rerun')).length
  ).toBe(1);
});
