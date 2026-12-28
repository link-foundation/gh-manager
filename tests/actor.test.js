import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'test-anywhere';
import { runCli, resolveActor } from '../src/index.js';
import { createRunContext } from '../src/cli/context.js';
import { apiCommand } from './fixtures/cli.js';

async function scenario(test) {
  const home = mkdtempSync(join(tmpdir(), 'actor-'));
  const users = [
    { login: 'alice', id: 11 },
    { login: 'bravo', id: 22 },
  ];
  const events = [];
  const deps = {
    listAccounts: () => users,
    readCliToken: (login) =>
      users.some((user) => user.login === login) ? `private-${login}` : null,
    createRest: ({ token }) => ({
      request: (path) => {
        events.push([token, path]);
        return users.find((user) => token === `private-${user.login}`);
      },
      send: () => events.push([token, 'write']),
    }),
    confirm: () => events.push('prompt'),
  };
  const domains = [
    {
      name: 'release',
      verbs: {
        publish: {
          run: async (context) => {
            await context.confirm();
            await context.rest.send();
          },
        },
      },
    },
  ];
  async function invoke(extra = [], owner = 'packages') {
    const lines = [];
    const code = await runCli(
      [
        'release',
        'publish',
        'box',
        '--account',
        owner,
        '--yes',
        '--json',
        ...extra,
      ],
      {
        home,
        env: {},
        deps,
        domains,
        stdout: (line) => lines.push(line),
        stderr: (line) => lines.push(line),
      }
    );
    expect(lines.join('')).not.toContain('private-');
    return { code, lines };
  }
  try {
    const result = await invoke();
    expect(result.code).toBe(7);
    expect(result.lines.length).toBe(1);
    expect(result.lines[0]).not.toContain(home);
    expect(result.lines[0]).not.toContain('settings');
    const { status, choices, resume } = JSON.parse(result.lines[0]);
    expect(status).toBe('selection_required');
    expect(choices.map((c) => c.number)).toEqual([1, 2]);
    expect(events).toEqual([
      ['private-alice', '/user'],
      ['private-bravo', '/user'],
    ]);
    events.length = 0;
    await test({
      users,
      events,
      invoke,
      home,
      ref: resume,
      args: ['--resume', resume, '--choice', '2'],
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe('GitHub actor selection', () => {
  it('resumes the second choice once despite reordering, independently of the owner', async () => {
    await scenario(async ({ users, events, invoke, args }) => {
      users.reverse();
      expect((await invoke(args)).code).toBe(0);
      expect(events).toEqual([
        ['private-bravo', '/user'],
        'prompt',
        ['private-bravo', 'write'],
      ]);
      expect((await invoke(args)).code).toBe(3);
    });
  });
  for (const reason of [
    'cancel',
    'invalid',
    'owner',
    'expired',
    'missing',
    'changed',
  ]) {
    it(`stops without prompts or writes for ${reason}`, async () => {
      await scenario(async ({ users, events, invoke, args, home, ref }) => {
        if (reason === 'cancel') {
          args[3] = '0';
        }
        if (reason === 'invalid') {
          args[3] = '3';
        }
        if (reason === 'missing') {
          users.pop();
        }
        if (reason === 'changed') {
          users[1].id++;
        }
        if (reason === 'expired') {
          const file = join(home, '.gh-manager', 'choices', ref);
          writeFileSync(
            file,
            JSON.stringify({
              ...JSON.parse(readFileSync(file, 'utf8')),
              expiresAt: 1,
            })
          );
        }
        const result = await invoke(
          args,
          reason === 'owner' ? 'other' : undefined
        );
        expect(result.code).toBe(reason === 'cancel' ? 5 : 3);
        expect(events.length).toBe(reason === 'changed' ? 1 : 0);
      });
    });
  }
  it('pins explicit CI credentials and checks an actor assertion without gh', async () => {
    const selected = await resolveActor({
      actor: 'ALICE',
      env: { GH_TOKEN: 'ci' },
      createRest: ({ token }) => ({
        request: () => ({ login: token === 'ci' ? 'alice' : 'other', id: 1 }),
      }),
    });
    expect(selected.actor.login).toBe('alice');
    expect(selected.token.source).toBe('GH_TOKEN');
  });
});

describe('authentication status', () => {
  for (const [flags, login, api, relationship, code] of [
    [['--api-only'], null, 'alice', 'unknown', 0],
    [[], null, 'alice', 'unknown', 0],
    [[], 'alice', null, 'unknown', 0],
    [[], null, null, 'unknown', 3],
    [['--same-user'], 'bravo', 'alice', 'mismatch', 3],
    [['--same-user'], 'ALICE', 'alice', 'same_user', 0],
    [[], 'alice', 'app[bot]', 'separate_roles', 0],
  ]) {
    it(`reports ${[flags, login, api].join('/')}`, async () => {
      let requests = 0;
      let opens = 0;
      const result = await apiCommand(
        ['auth', 'status', '--json', ...flags],
        {
          rest: {
            request: (path) => {
              requests++;
              if (!api) {
                throw new Error('https://private.invalid/');
              }
              return path === '/user' ? { login: api, id: 1 } : null;
            },
          },
        },
        {
          openSession: () => {
            opens++;
            return {
              commander: {
                goto: () => {},
                getUrl: () => '',
                evaluate: () => ({ login }),
              },
              close: () => {},
            };
          },
        }
      );
      expect(result.code).toBe(code);
      expect(requests).toBe(1);
      expect(opens).toBe(flags.includes('--api-only') ? 0 : 1);
      const report = JSON.parse(result.output);
      expect(report.api.available).toBe(Boolean(api));
      expect(report.browser.available).toBe(Boolean(login));
      expect(report.relationship).toBe(relationship);
      expect(result.output + result.errors).not.toContain('private');
    });
  }
});

describe('organization recovery', () => {
  for (const next of [22, null, 11, 'cancel', 'other-host']) {
    it(`validates rotated credentials before committing ${next}`, async () => {
      const context = createRunContext({
        env: {},
        stderr: () => {},
        deps: {
          resolveToken: () => ({ token: 'original', source: 'gh auth token' }),
          refreshGhAuth: ({ host, actor }) =>
            host === 'github.com' && actor === 'alice' && next !== 'cancel'
              ? 'replacement'
              : null,
          createRest: ({ token }) => ({
            host:
              token === 'replacement' && next === 'other-host'
                ? 'other.example'
                : 'github.com',
            request: () => ({
              id: token === 'original' || next === 'other-host' ? 11 : next,
              login: 'alice',
            }),
          }),
        },
      });
      const before = context.rest;
      const candidate = await context.recoverOrganizationAuth();
      expect(Boolean(candidate)).toBe(next === 11);
      expect(context.rest === before).toBe(next !== 11);
      expect(context.token.token).toBe(
        next === 11 ? 'replacement' : 'original'
      );
    });
  }
});

it('rejects host changes and a conflicting explicit login before opening a browser', async () => {
  const rest = { request: () => ({ login: 'alice', id: 1 }) };
  for (const [flag, value, code] of [
    ['--host', 'other.example', 2],
    ['--actor', 'bravo', 3],
  ]) {
    const result = await apiCommand(['auth', 'status', flag, value], { rest });
    expect(result.code).toBe(code);
  }
});

it('verifies installation access separately without exposing private repositories', async () => {
  const rest = {
    request: (path) =>
      path === '/user' ? null : { repositories: [{ name: 'private-repo' }] },
  };
  const result = await apiCommand(
    ['auth', 'status', '--api-only', '--json'],
    { rest },
    { resolveToken: () => ({ token: 'ghs_fixture', source: 'GITHUB_TOKEN' }) }
  );
  expect(result.code).toBe(0);
  expect(JSON.parse(result.output).api.actor.role).toBe('installation');
  expect(result.output).not.toContain('private-repo');
  expect(result.output).not.toContain('ghs_fixture');
});

it('never starts recovery without an immutable original actor ID', async () => {
  let attempts = 0;
  const context = createRunContext({
    stderr: () => {},
    deps: {
      resolveToken: () => ({ token: 'old', source: 'gh auth token' }),
      createRest: () => ({ request: () => ({ login: 'alice' }) }),
      refreshGhAuth: () => attempts++,
    },
  });
  expect(await context.recoverOrganizationAuth()).toBe(null);
  expect(attempts).toBe(0);
});
