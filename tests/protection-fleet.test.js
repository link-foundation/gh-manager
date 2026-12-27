import { it } from 'test-anywhere';
import assert from 'node:assert/strict';
import { protectionRuleset, repository } from './fixtures/protection-api.js';
import { cleanup, migration, classic } from './fixtures/classic-inventory.js';

function inventory() {
  const repositories = [],
    rulesets = {},
    refs = new Map();
  function group(count, branch, patterns, archived = false, local = false) {
    for (let i = 0; i < count; i++) {
      const name = `repo${repositories.length}`;
      repositories.push(
        repository(name, {
          id: repositories.length + 1,
          archived,
          default_branch: branch,
        })
      );
      refs.set(
        name,
        patterns.map((pattern) =>
          classic(pattern, {
            id: `${name}-${pattern}`,
            matchingRefs: { totalCount: 1, nodes: [{ name: pattern }] },
          })
        )
      );
      if (local) {
        rulesets[`/repos/acme/${name}/rulesets`] = [
          protectionRuleset({ source: `acme/${name}` }),
        ];
      }
    }
  }
  group(29, 'main', ['master']);
  group(15, 'main', []);
  group(13, 'main', ['main']);
  group(11, 'main', ['master', 'main']);
  group(1, 'master', ['main', 'master']);
  group(1, 'main', [], false, true);
  group(1, 'master', []);
  group(7, 'main', ['master'], true);
  group(5, 'master', ['master'], true);
  group(3, 'main', ['main', 'master'], true);
  group(1, 'main', [], true);
  group(1, 'main', ['main'], true);
  return { repositories, rulesets, refs };
}

for (const route of ['perRepository', 'organizationOnly']) {
  for (const includeLiveBranches of [false, true]) {
    it(`replays 88 repositories via ${route} with includeLiveBranches=${includeLiveBranches}`, async () => {
      const options = inventory();
      const { repositories, refs } = options;
      const { api, manager, deleted, writes } = migration(options);
      const protect = (extra) =>
        manager.protect(
          { org: 'acme' },
          { ...cleanup, [route]: true, includeLiveBranches, ...extra }
        );
      const savedPlan = JSON.parse(
        JSON.stringify(await protect({ dryRun: true }))
      );
      const lists = () =>
        api.calls.filter((call) => call.path.includes('/rulesets?')).length;
      const count = route === 'organizationOnly' ? 72 : 71;
      assert.equal(lists(), count);
      assert.equal(
        api.calls.filter((call) =>
          call.path.includes('/rulesets/7?includes_parents=true')
        ).length,
        1
      );
      assert.equal(writes().length, 0);
      assert.equal(
        savedPlan.repositories.filter((entry) => entry.action === 'skipped')
          .length,
        17
      );
      assert.equal(
        savedPlan.repositories.filter((entry) => entry.backup).length,
        71
      );
      for (const entry of savedPlan.repositories.filter(
        (item) => item.backup
      )) {
        assert.deepEqual(entry.approvedIds, []);
        entry.approvedIds = entry.candidateIds;
      }
      const verify = (result) =>
        assert.equal(
          result.repositories.filter(
            (entry) => entry.verified && entry.ordinaryPushesAllowed
          ).length,
          71
        );
      verify(await protect({ savedPlan }));
      assert.ok(lists() > count * 2);
      assert.equal(deleted.length, includeLiveBranches ? 66 : 25);
      for (const id of deleted) {
        const [name, branch] = id.split('-');
        const repo = repositories.find((item) => item.name === name);
        assert.ok(
          !repo.archived &&
            (includeLiveBranches || repo.default_branch === branch)
        );
      }
      const mutations = writes().length;
      assert.equal(
        mutations,
        deleted.length + (route === 'organizationOnly' ? 1 : 71)
      );
      const left = (archived) =>
        repositories
          .filter((repo) => repo.archived === archived)
          .reduce((sum, repo) => sum + refs.get(repo.name).length, 0);
      assert.equal(left(false), includeLiveBranches ? 0 : 41);
      assert.equal(left(true), 19);
      assert.ok(!api.calls.some((call) => call.method === 'DELETE'));
      verify(await protect({ savedPlan }));
      assert.equal(writes().length, mutations);
    });
  }
}
