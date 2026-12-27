import { it } from 'test-anywhere';
import assert from 'node:assert/strict';
import {
  classic,
  cleanup,
  migration,
  path,
  target,
} from './fixtures/classic-inventory.js';
import { protectionRuleset, repository } from './fixtures/protection-api.js';
import { runCommand } from './fixtures/cli-runner.js';

const live = { includeLiveBranches: true };
const org = { org: 'acme' };
const orgPath = '/orgs/acme/rulesets';
const match = (name) => ({ totalCount: 1, nodes: [{ name }] });
const dynamic = { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } };
const first = (result) => result.repositories[0];

it('requires live-branch opt-in on both commands and explicit eligible IDs', async () => {
  const { api, patterns, review, apply, writes, deleted } = migration();
  patterns[1].matchingRefs = match('master');
  patterns[1].allowsForcePushes = false;
  patterns[3].matchingRefs = match('other');
  const ids = ['id-main', 'id-master'];
  const safe = await review(ids);
  assert.deepEqual(first(safe).candidateIds, ['id-main']);
  assert.equal(first(await apply(safe)).action, 'failed');
  await assert.rejects(apply(safe, live), /review/);
  const preview = await runCommand(
    [
      'protect',
      'acme/one',
      '--cleanup-classic',
      '--include-live-branches',
      '--default-branch',
      '--dry-run',
    ],
    { github: api }
  );
  assert.match(preview.output, /master \(live\).*id-master.*force-push/);
  const saved = await review(ids, live);
  assert.deepEqual(first(saved).candidateIds, ids);
  await assert.rejects(apply(saved), /review/);
  for (const extra of ['id-other', 'id-release/*', 'id-main']) {
    const invalid = await review([...ids, extra], live);
    assert.equal(first(await apply(invalid, live)).action, 'failed');
  }
  assert.equal(writes().length, 0);
  const result = first(await apply(saved, live));
  assert.deepEqual(result.retainedIds, ['id-other', 'id-release/*']);
  assert.deepEqual(first(await apply(saved, live)).alreadyAbsentIds, ids);
  assert.deepEqual(deleted, ids);
});

it('refuses changed live matches, permissions, IDs, and defaults after confirmation before any write', async () => {
  for (const organization of [false, true]) {
    for (const drift of [
      'rename',
      'edit',
      'access',
      'identity',
      'metadata',
      'matching',
      'new',
      'ruleset',
    ]) {
      const current = protectionRuleset(
        organization
          ? {
              source_type: 'Organization',
              source: 'acme',
              conditions: {
                ref_name: { include: ['~ALL'], exclude: [] },
                repository_name: { include: ['~ALL'], exclude: [] },
              },
            }
          : {}
      );
      const options = {
        rulesets: { [organization ? orgPath : path]: [current] },
      };
      const { manager, api, writes, patterns } = migration(options);
      patterns[1].matchingRefs = match('master');
      const run = (args) =>
        manager.protect(organization ? org : target, {
          ...cleanup,
          ...live,
          ...args,
        });
      const savedPlan = await run({ dryRun: true });
      first(savedPlan).approvedIds = first(savedPlan).candidateIds;
      assert.equal(
        (savedPlan.organization ?? first(savedPlan)).action,
        'update'
      );
      const result = await run({
        savedPlan,
        confirm() {
          if (drift === 'rename') {
            api.repositories[0].default_branch = 'master';
          }
          if (drift === 'edit') {
            patterns[1].requiresStatusChecks = true;
          }
          if (drift === 'access') {
            options.denyRead = true;
          }
          if (drift === 'identity') {
            options.repoId = 'another';
          }
          if (drift === 'metadata') {
            api.repositories[0].id = 99;
          }
          if (drift === 'matching') {
            patterns[1].matchingRefs = { totalCount: 0, nodes: [] };
          }
          if (drift === 'new') {
            patterns.push(classic('next'));
          }
          if (drift === 'ruleset') {
            current.enforcement = 'disabled';
          }
          return true;
        },
      });
      assert.equal((result.organization ?? first(result)).action, 'failed');
      assert.equal(writes().length, 0);
    }
  }
});

it('reconciles reviewed and current repository membership before either bulk route', async () => {
  for (const perRepository of [true, false]) {
    for (const change of [
      'missing',
      'archive',
      'transfer',
      'identity',
      'new',
    ]) {
      const repos = [
        repository('one', { id: 1 }),
        repository('two', { id: 2 }),
      ];
      const { manager, writes } = migration({ repositories: repos });
      const run = (options) =>
        manager.protect(org, { ...cleanup, perRepository, ...options });
      const savedPlan = await run({ dryRun: true });
      for (const entry of savedPlan.repositories) {
        entry.approvedIds = ['id-main'];
      }
      if (change === 'missing') {
        repos.pop();
      }
      if (change === 'archive') {
        repos[1].archived = true;
      }
      if (change === 'transfer') {
        repos[1] = repository('other', { id: 2 });
      }
      if (change === 'identity') {
        repos[1].id = 3;
      }
      if (change === 'new') {
        repos.push(repository('new', { id: 3 }));
      }
      const result = await run({ savedPlan });
      assert.ok(
        result.repositories.some(
          (entry) =>
            entry.exitCode &&
            entry.repository === (change === 'new' ? 'acme/new' : 'acme/two')
        )
      );
      assert.equal(writes().length, 0);
    }
  }
});

it('discloses an unapproved blocker and stops before creating or narrowing', async () => {
  for (const sets of [
    [],
    [protectionRuleset()],
    [protectionRuleset({ conditions: dynamic })],
  ]) {
    const { review, apply, writes } = migration({ rulesets: { [path]: sets } });
    const plan = await review([]);
    assert.deepEqual(first(plan).blockers, ['id-main']);
    assert.equal(first(await apply(plan)).action, 'failed');
    assert.equal(writes().length, 0);
  }
});

it('requires consistent classic evidence at preview and at readback', async () => {
  for (const mutate of [
    (repo) => {
      repo.defaultBranchRef.branchProtectionRule = null;
    },
    (repo) => {
      repo.defaultBranchRef.branchProtectionRule = false;
    },
    (repo) => {
      repo.defaultBranchRef.branchProtectionRule = classic('other');
    },
    (repo) => {
      delete repo.defaultBranchRef.branchProtectionRule.id;
    },
    (repo) => {
      repo.defaultBranchRef.branchProtectionRule.restrictsPushes = false;
    },
    (repo) => {
      repo.branchProtectionRules.totalCount++;
    },
    (repo) => {
      repo.branchProtectionRules.nodes.push(
        repo.branchProtectionRules.nodes[0]
      );
    },
    (repo) => {
      repo.defaultBranchRef = null;
    },
  ]) {
    const { api, review, writes } = migration();
    const send = api.rest.send;
    api.rest.send = async (...args) => {
      const result = await send(...args);
      const repo = result.body?.data?.repository;
      if (repo) {
        mutate(repo);
      }
      return result;
    };
    const entry = first(await review());
    assert.equal(entry.action, 'failed');
    assert.equal(writes().length, 0);
  }
  const { api, review, apply, deleted } = migration();
  const saved = await review();
  const send = api.rest.send;
  api.rest.send = async (...args) => {
    const result = await send(...args);
    if (deleted.length && result.body?.data?.repository) {
      result.body.data.repository.defaultBranchRef.branchProtectionRule =
        classic('main');
    }
    return result;
  };
  const entry = first(await apply(saved));
  assert.match(entry.reason, /Unknown/);
  assert.ok(!entry.ordinaryPushesAllowed);
});

it('reuses only the current preview across paginated inherited and local rulesets', async () => {
  const sets = Array.from({ length: 101 }, (_, id) =>
    protectionRuleset({ id: id + 1, name: `policy-${id}` })
  );
  const { api, review } = migration({ rulesets: { [path]: sets } });
  for (let i = 0; i < 2; i++) {
    const prior = api.calls.length;
    const entry = first(await review());
    assert.equal(entry.backup.rulesets.length, 101);
    const calls = api.calls
      .slice(prior)
      .filter((call) => call.path.startsWith(path));
    assert.equal(calls.length, 103);
    assert.ok(
      calls.every((call) => call.path.includes('includes_parents=true'))
    );
    sets[0].name = 'edited';
  }
});

it('reports aggregate overlap and avoids inherited or concurrent equivalent policies', async () => {
  const inherited = protectionRuleset({
    source_type: 'Organization',
    source: 'acme',
    name: 'parent',
    conditions: dynamic,
  });
  const local = protectionRuleset({ name: 'other', id: 8 });
  const { manager, writes } = migration({
    patterns: [],
    rulesets: { [path]: [local, inherited] },
  });
  const entry = first(await manager.protect(target, { defaultBranch: true }));
  assert.equal(entry.id, inherited.id);
  assert.equal(entry.aggregateCoverage, 'partial');
  assert.equal(entry.remainingRulesets[0].source, 'acme/one');
  assert.equal(writes().length, 0);
  const next = migration({ patterns: [] });
  const result = await next.manager.protect(target, {
    defaultBranch: true,
    onPlan() {
      next.api.rulesets.set(path, [
        { ...inherited, source_type: 'Repository', source: 'acme/one' },
      ]);
    },
  });
  assert.equal(first(result).action, 'failed');
  assert.equal(next.writes().length, 0);
});

it('rejects invalid effective policy evidence and preserves all classic IDs', async () => {
  for (const state of [
    'inactive',
    'other-id',
    'missing',
    'type',
    'extra',
    'empty',
    'leak',
  ]) {
    const { api, review, apply, deleted } = migration();
    const send = api.rest.send;
    api.rest.send = async (path, options) => {
      const result = await send(path, options);
      const rules = result.body;
      if (path.includes('/rules/branches/main')) {
        if (state === 'inactive') {
          rules[0].enforcement = 'evaluate';
        }
        if (state === 'other-id') {
          rules[0].ruleset_id = 777;
        }
        if (state === 'missing') {
          rules.pop();
        }
        if (state === 'type') {
          rules[0].type = 'creation';
        }
        if (state === 'empty') {
          rules.length = 0;
        }
        if (state === 'extra') {
          rules.push({ type: 'update', ruleset_id: 777 });
        }
      }
      if (
        state === 'leak' &&
        path.includes('/rules/branches/gh-manager-probe')
      ) {
        rules.push({ type: 'deletion', ruleset_id: 100 });
      }
      return result;
    };
    assert.equal(first(await apply(await review())).action, 'failed');
    assert.deepEqual(deleted, []);
  }
});

it('reconciles missing acknowledgements without retrying a write or echoing credentials', async () => {
  for (const deleting of [false, true]) {
    for (const stage of ['disconnect', 'invalid', 'unreadable', 'after']) {
      const { api, review, apply, deleted, writes } = migration();
      const saved = await review(['id-main', 'id-master']);
      const send = api.rest.send;
      let attempted = false;
      api.rest.send = async (path, options) => {
        if (attempted && ['unreadable', 'after'].includes(stage)) {
          throw Error('readback unavailable token=private-marker');
        }
        const result = await send(path, options);
        if (
          deleting
            ? options.body?.query?.includes('mutation')
            : options.method === 'POST' && path !== '/graphql'
        ) {
          attempted = true;
          if (stage === 'invalid') {
            result.body = {};
          } else if (stage !== 'after') {
            throw Error('lost response token=private-marker');
          }
        }
        return result;
      };
      const entry = first(await apply(saved));
      const attempt = deleting ? entry.classicWrites[0] : entry.rulesetWrite;
      assert.equal(
        attempt.outcome,
        stage === 'unreadable'
          ? 'unknown'
          : stage === 'after'
            ? 'acknowledged'
            : 'reconciled'
      );
      assert.ok(!JSON.stringify(entry).includes('private-marker'));
      if (deleting || stage === 'unreadable' || stage === 'after') {
        assert.equal(entry.action, 'failed');
        assert.equal(deleted.length, deleting ? 1 : 0);
      }
      api.rest.send = send;
      assert.equal(first(await apply(saved)).verified, true);
      assert.deepEqual(deleted, ['id-main', 'id-master']);
      assert.equal(writes().length, 3);
    }
  }
});

it('lists remaining live restrictions separately from the ruleset being narrowed', async () => {
  const { review, patterns } = migration({
    rulesets: {
      [path]: [
        protectionRuleset(),
        protectionRuleset({ id: 8, name: 'other' }),
      ],
    },
  });
  patterns[1].matchingRefs = match('master');
  patterns[2] = classic('mast*', { matchingRefs: match('master') });
  const { candidates } = first(await review([], live));
  assert.deepEqual(
    candidates.find((item) => item.branch === 'master').remaining,
    [
      'ruleset #8 deletion',
      'ruleset #8 non_fast_forward',
      'classic mast* (id-mast*)',
    ]
  );
});

it('checks paginated wildcards and exact precedence with and without cleanup', async () => {
  for (const mode of [
    'exact',
    'wildcard',
    'unrelated',
    'wrong',
    'omitted',
    'partial',
  ]) {
    const name = mode === 'unrelated' ? 'release/b' : 'main';
    const wildcard = classic(mode === 'unrelated' ? 'release/*' : '*', {
      matchingRefs: { totalCount: 2, nodes: [{ name: 'release/a' }] },
    });
    const patterns = [wildcard];
    if (['exact', 'wrong'].includes(mode)) {
      patterns.push(classic('main'));
    }
    const { api, manager, writes } = migration({ patterns });
    const send = api.rest.send;
    api.rest.send = async (url, options) => {
      if (options.body?.query?.includes('ClassicMatches')) {
        const second = options.body.variables.cursor !== null;
        const matchingRefs = {
          totalCount: 2,
          nodes: [
            { name: second ? name : 'release/a', id: second ? 'b' : 'a' },
          ],
          pageInfo: { hasNextPage: !second, endCursor: 'second' },
        };
        return { ok: true, body: { data: { node: { matchingRefs } } } };
      }
      const result = await send(url, options);
      if (url === '/graphql') {
        if (['wildcard', 'wrong'].includes(mode)) {
          result.body.data.repository.defaultBranchRef.branchProtectionRule =
            wildcard;
        }
        if (mode === 'partial') {
          result.body.errors = [{ message: 'Incomplete data' }];
        }
      }
      return result;
    };
    for (const cleanupClassic of [true, false]) {
      const entry = first(
        await manager.protect(target, {
          defaultBranch: true,
          cleanupClassic,
          dryRun: true,
        })
      );
      const invalid = ['wrong', 'omitted', 'partial'].includes(mode);
      assert.equal(
        entry.action === 'failed',
        invalid || (!cleanupClassic && mode !== 'unrelated'),
        mode
      );
      if (invalid) {
        assert.match(entry.reason, /Unknown|Incomplete/);
      }
    }
    assert.equal(writes().length, 0);
  }
});

it('reports affected targets when replay loses repository or list access', async () => {
  for (const selection of [target, org]) {
    let lost = false;
    const { manager, writes } = migration({
      reject: ({ path }) =>
        lost && ['/repos/acme/one', '/orgs/acme/repos'].includes(path)
          ? { status: 404, message: 'Not Found' }
          : null,
    });
    const savedPlan = await manager.protect(selection, {
      ...cleanup,
      dryRun: true,
    });
    first(savedPlan).approvedIds = ['id-main'];
    lost = true;
    const result = await manager.protect(selection, { ...cleanup, savedPlan });
    assert.equal(first(result).repository, 'acme/one');
    assert.equal(first(result).action, 'failed');
    assert.equal(first(result).exitCode, 3);
    assert.equal(writes().length, 0);
  }
});
