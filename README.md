# gh-manager

A globally installable CLI for the GitHub operations the REST and GraphQL APIs
do not expose: flipping container package visibility, deleting packages in bulk,
managing package-level permissions, and switching a repository's code security
settings, the dependency graph among them.

GitHub has no endpoint for any of those. The only place they exist is the web
UI, so gh-manager drives a real browser for the writes, and uses the API for the
reads and for verifying that a write actually landed.
Actions secrets and branch protections use supported API writes.

```bash
npm i -g @link-foundation/gh-manager
gh-manager auth login
gh-manager package public box box-dind --org link-foundation
```

## Features

- Organization, repository and environment Actions secrets: encrypted storage, organization fallback and Actions-log health checks.
- Protect every branch of an organization, user or repository against deletion and force pushes, with safe API fallbacks.

- **One login, reused**: a dedicated Chrome profile in `~/.gh-manager/`
  survives SSO and 2FA, which a personal access token cannot carry
- **Hybrid strategy**: API reads, browser writes, API re-read to verify
- **Whatever GitHub left out of its API**: the dependency graph toggle has no
  REST or GraphQL endpoint at all, so the settings page is the only way to set
  it. A successful SBOM probe can also confirm it is on
- **No false "no packages found"**: an empty API listing falls back to
  enumerating the packages the browser can see
- **Safe bulk operations**: patterns are resolved against the packages that
  exist, the resolved list is always printed, and nothing destructive runs
  without a confirmation or an explicit `--yes`
- **Meaningful exit codes**: a pipeline can branch on the reason, not the text
- **Loud failures**: an unexpected page writes a screenshot and the HTML to
  `~/.gh-manager/logs/` and exits non-zero

## Install

```bash
npm i -g @link-foundation/gh-manager
gh-manager --version
```

Node.js 26.14.0 and newer, plus a browser you already have. The session is an
installed Chrome started by
[browser-commander](https://www.npmjs.com/package/browser-commander) with a
dedicated `--user-data-dir`; `--channel msedge|brave|chromium` picks another
one, and `--engine` picks the automation engine (`playwright` by default).

## Quick start

```bash
# Sign in once. A browser window opens; finish the login (SSO, 2FA, whatever
# your organization requires) and the session is stored in the managed profile.
gh-manager auth login

# Remember the organization so later commands do not repeat --org.
gh-manager config set org link-foundation

# What is there?
gh-manager package list

# Make two packages public, verified through the API afterwards.
gh-manager package public box box-dind

# Delete everything matching a glob, showing the plan first.
gh-manager package delete --pattern 'box-test-*' --dry-run
gh-manager package delete --pattern 'box-test-*'

# Turn on the dependency graph a dependency-review workflow needs.
gh-manager security dependency-graph link-foundation/gh-manager --enable
```

## How it works

| Operation                    | Read          | Write         | Verify                             |
| ---------------------------- | ------------- | ------------- | ---------------------------------- |
| List packages                | API → browser | —             | —                                  |
| Change visibility            | API           | Browser       | API, then page                     |
| Delete a package             | API           | Browser       | API, then page                     |
| List or change permissions   | Browser       | Browser       | Page re-read                       |
| Read code security settings  | API → browser | —             | —                                  |
| Set the dependency graph     | SBOM probe    | Browser       | SBOM, then page                    |
| Set another security setting | API           | API → browser | API, then page                     |
| Protect branches             | API           | API           | Ruleset and effective branch rules |

`GET /orgs/{org}/packages?package_type=container` answers with an empty array
for a token without the package scopes. gh-manager treats an empty listing as
"the API cannot see them", not as "there are none", and enumerates the packages
page in the browser instead. The output says which source was used.

Verification is equally explicit. After a write, the API is re-read until it
agrees, for up to 15 seconds. If the API cannot see the package at all — no
token, or a token without scopes — that is reported as an absence of evidence
and the page itself is read instead. A change that cannot be confirmed either
way fails with `VERIFICATION_FAILED` (exit code 6); it is never reported as a
success.

The dependency graph is the one setting with no endpoint on either side. Its
state is probed with `GET /repos/{owner}/{repo}/dependency-graph/sbom`, which
answers with a document while the graph is on and `404` while it is off. GitHub
builds that document in the background, so a `404` right after the toggle was
flipped is not evidence that the flip failed; when the SBOM has not appeared
within the verification window, the settings page is read again and the command
says which of the two confirmed the change.

## Commands

The grammar is `gh-manager <domain> <verb> [targets...] [flags]`. Run
`gh-manager --help` for the domain list, or `gh-manager <domain> --help` for a
domain.

### protect

```bash
gh-manager protect --org link-foundation
gh-manager protect --user konard
gh-manager protect link-foundation/gh-manager
gh-manager protect --org link-foundation --dry-run
gh-manager protect link-foundation/gh-manager --name guard --rule pull_request --yes
gh-manager protect link-foundation/gh-manager --from rules.json
```

Creates an active branch ruleset named `protection`, covering `~ALL` branches
with no exclusions or bypass actors. Its two default rules restrict deletions
and block force pushes. Normal pushes, branch creation, pull requests, and
release bots remain allowed. Stricter rules are additive and opt-in: repeat
`--rule` for `pull_request` (one approval), `required_signatures`,
`required_linear_history`, `creation` or `update`. Rules needing custom
parameters use `--from` with a JSON file:

```json
{
  "name": "protection",
  "rules": [
    {
      "type": "required_status_checks",
      "parameters": {
        "required_status_checks": [{ "context": "build" }],
        "strict_required_status_checks_policy": true
      }
    }
  ]
}
```

The default rules are always retained. JSON accepts `name`, `rules`, and
optional `target: "branch"` and `enforcement: "active"`; coverage and bypass
actors stay fixed to protect all branches. `--name` overrides the JSON name.

For an organization, the command first tries one organization ruleset covering
all current and future repositories. GitHub's actual API response determines
availability. The all-branch command can fall back to repository rulesets.
A 403 requiring a plan upgrade stops the operation and explains how to select
the repository route explicitly. Organization rulesets require org admin access and
`admin:org` for classic tokens (`gh auth refresh -s admin:org`). Repository
rulesets require repository admin access or Administration write permission;
private repositories require appropriate token access. The command uses an
API token, resolved in the same way as other commands.

For a user, it lists owned public repositories and, when the token belongs to
that user, also enumerates owned private repositories through the authenticated
API. To include private repositories, use that user's token. Archived
repositories are skipped with a reason; forks are identified separately and
protected when writable. Repository enumeration follows all pagination pages.

An existing active ruleset covering all branches with the requested rules and
no bypass actors reports `already protected`. A local ruleset with the selected
name is updated only after showing its before/after diff and confirming. Extra
rules, check requirements and review requirements are preserved. Conflicting
parameters fail with guidance to choose a separate name. Inherited rulesets
are never edited. A concurrent edit detected before writing stops that update.

If repository rulesets are unavailable, the command plans classic protection
for every current branch, preserving its checks, reviews and restrictions.
Classic protection cannot cover future branches; rerun to include new ones.
If classic protection is also unavailable, the repository is reported as a
failure and the bulk run continues. Extra rules that cannot be represented
safely by this fallback are reported without writing.

Bulk changes and updates require confirmation, or `--yes` in noninteractive
runs. The resolved list and actions appear before consent; a fallback plan is
shown and confirmed separately. `--dry-run` only reads and prints the plan,
including each repository's create, update, already protected or skipped
status. A dry run cannot predict an error GitHub returns only on creation.
`--json` returns the plan/results as one JSON document. Writes are verified by
re-reading the ruleset and sampling the current default branch in each repository.
This checks active rules and requested parameters, including required check
contexts and app bindings. It does not enumerate or verify every branch.
An empty repository verifies the ruleset and reports that no branch is available
to probe. Classic protection is re-read for every branch. `--timeout <seconds>`
sets the verification window (default 15); failed verification exits `6`.

Library consumers can use `createProtectionManager({ rest })` with
`plan(target, options)` or `protect(target, options)`:

```js
const manager = createProtectionManager({ rest: createRestClient({ token }) });
const plan = await manager.plan({ org: 'link-foundation' });
const result = await manager.protect(
  { repo: { owner: 'link-foundation', name: 'gh-manager' } },
  { dryRun: true }
);
```

For bulk writes or updates, pass a `confirm(plan)` callback that returns consent
and an optional `onPlan(plan)` callback to display the reviewed plan. Inspect
`repositories` for per-repository failures and their `exitCode`, as one failure
does not cancel the rest. See [the read-only organization preview](examples/protect-repositories.js).

#### Default-branch history protection

```bash
gh-manager protect --org acme --default-branch --organization-only --dry-run
gh-manager protect --org acme --organization-only --from examples/default-branch-history.json
gh-manager protect --org acme --default-branch --per-repository --dry-run
gh-manager protect acme/demo --default-branch
```

With `--default-branch`, the organization route installs one active branch
ruleset covering `~ALL` repositories, including future ones. Its only ref
is `~DEFAULT_BRANCH`, which follows renames and default changes. It has no
exclusions or bypass actors and only blocks deletion and force pushes.
The [example policy](examples/default-branch-history.json) also selects this
mode with `--org`. For a single repository, specify `--default-branch`
explicitly to distinguish this operation from a scoped drift audit.

`--organization-only` forbids fallback, including for all-branch policies.
Dynamic protection never falls back automatically. An upgrade-required 403 or 422
reports the organization ruleset capability separately from missing access.
Choose `--per-repository` with `--org` to install local rulesets instead.
These track renamed defaults, but rerun for newly created repositories.
A same-name active history-only `~ALL` rule with no bypasses can be narrowed
after reviewing its diff. Mixed policies are preserved. The dynamic route
never writes classic protections. The selectors `--branch` and `--ruleset`
require a scoped `--from` audit for one repository.

Verification reads the saved scope, checks both rules by ruleset ID on the
current default, and checks that the same ID is absent on a synthetic
non-default branch. GitHub evaluates that name without creating a branch.
A verified ID can coexist with broader policies. When other rules cover the
sample, `aggregateCoverage: "partial"` and `remainingRulesets` identify those
restrictions. Other effective restrictions and classic protection can still block pushes.
`ordinaryPushesAllowed` reports what branch protection permits for a writer.
No test push occurs. Repository permissions, token scopes and workflow logic
still apply. In particular, **`github.ref_protected` can remain true** with
history-only rules. A workflow that gates pushes on that flag alone may
continue to refuse ordinary pushes.

#### Reviewed classic cleanup

```bash
umask 077
gh-manager protect --org acme --default-branch --organization-only \
  --cleanup-classic --dry-run --json > backup.json
cp backup.json reviewed.json
# Review each repository and edit only approvedIds in reviewed.json.
gh-manager protect --org acme --default-branch --organization-only \
  --cleanup-classic --plan reviewed.json --json > results.json
```

Use the same target and route for both commands. A single repository,
`--user`, and explicit `--per-repository` also work. Keep the original backup
private. It includes classic patterns and actor IDs from paginated GraphQL,
including obsolete names, plus repository and inherited rulesets. Inspect
`backup.classic`, the proposed ruleset diff and `candidateIds`. Copy only
approved IDs into each repository's initially empty `approvedIds` array.
`--yes` confirms a reviewed plan and cannot select additional IDs.

By default, only literal default or stale patterns that restrict pushes with
empty allowances and no separate blocking policy are eligible. To review live
non-default branches too, add **`--include-live-branches` to both commands**
(library option `includeLiveBranches: true`). Inspect each candidate's branch,
ID and protections lost. For a live non-default branch, `remaining` lists
other effective ruleset restrictions and matching classic rules. Removing a classic rule can allow force pushes and
deletion on that branch. The replacement protects only the current default.
The command never deletes branches. Wildcards, mixed restrictions, tags and
inherited policies stay in place. Review `retainedIds` and the ruleset backup
for remaining restrictions. An unapproved classic default blocker stops an apply.
A missing, new, transferred or newly archived repository requires fresh review.
Archived repositories are skipped. Cleanup needs a default branch
and administrative access. It verifies the replacement before deletion,
rechecks the inventory around each ID and reports any remaining blockers.
The GitHub deletion mutation has no conditional version field. Avoid
concurrent administration while applying the plan.

Inspect `deletedIds`, `alreadyAbsentIds`, `verifiedBranch` and failures per
repository. Retry the same reviewed file after interruption. A changed
default, edited rule or changed scope requires a fresh preview and review.
Library callers use `defaultBranch`, `organizationOnly` or `perRepository`,
and `cleanupClassic` with `dryRun: true`, then supply the reviewed result
as `savedPlan` with a `confirm` callback. Use `rulesetWrite` and `classicWrites`
to distinguish rejected, acknowledged, reconciled and unknown outcomes. Inspect
GitHub before retrying an unknown write. A lost deletion acknowledgement stops
cleanup even if the ID can be confirmed absent. No mutation is automatically
retried. Pass an AbortSignal as `signal` when creating the manager to cancel a
bulk operation. `requestTimeout` bounds each API request including body reads
(default 15000 ms). A zero verification timeout allows one immediate read
with a 50 ms deadline.

#### Reviewed scoped rulesets and required-check drift

```bash
gh-manager protect link-foundation/links-notation \
  --from .github/main-ruleset.json --dry-run --json > plan.json
gh-manager protect link-foundation/links-notation \
  --from .github/main-ruleset.json --plan plan.json
gh-manager doctor link-foundation/links-notation --from .github/main-ruleset.json
gh-manager doctor link-foundation/links-notation --from .github/main-ruleset.json --fix --yes
```

For a repository without `--default-branch`, a `--from` document with
`conditions.ref_name` is a reviewed ruleset for the
branches it names, such as a main-only `required_status_checks` policy. Its
`bypass_actors` must be empty. `--branch` selects the audited branch (default:
the branch when the policy names exactly one, else the default branch).
`--ruleset <id>` picks the repository ruleset to repair when several qualify.

The audit reads the effective rules on the branch (repository and inherited
organization rulesets), every ruleset, classic branch protection, the workflow
files at the branch head and that commit's check runs. It reports:

- required contexts that are missing, or bound to a different app integration;
- rules that are inactive (`evaluate`/`disabled`) or weaker than the policy,
  such as lost strict (same-commit) validation;
- unreadable evidence, such as hidden bypass actors or effective rules;
- scope drift between the policy and the ruleset that would be repaired;
- check names no workflow at the head commit produces, or that only a
  push-only workflow or a matrix job produces, with file/line evidence;
- check runs that come from a different app than the required binding.

The repair edits one existing repository ruleset in place: the one named in
`--ruleset`, the one with the policy's name, or the one already enforcing the
branch's required checks. It keeps the ruleset's conditions, bypass actors,
stronger parameters, extra rules and existing app bindings, adds only the
missing contexts and settings, and never removes checks. A new ruleset with the
policy's own conditions is created only when no repository ruleset covers the
branch. Several candidates, a target that does not cover the branch, checks
enforced by an organization ruleset or classic protection, and checks blocked
by workflow or check-run evidence are reported for manual action.

The dry-run plan carries a fingerprint of the ruleset it read. `--plan` applies
only that reviewed plan and refuses it once the ruleset changed. Before writing,
the ruleset is re-read again so a concurrent edit stops the update. After
writing, both the saved ruleset and the branch's effective rules are re-read
until every intended check is enforced. A repeated run reports `no change`.
Without Administration permission, or when GitHub denies the write, the plan
reports the browser settings page and the `gh api --method PUT` fallback using
the plan's `after` object; nothing is retried. Ruleset repairs never rerun
workflows: enforcing a check does not fix the failure behind it.

### auth

```bash
gh-manager auth login    # open a browser window and wait for the sign-in
gh-manager auth status   # check API and browser identities independently
gh-manager auth logout   # delete the managed browser profile
```

`auth login` needs a visible window, so it refuses `--headless`. It waits up to
300 seconds by default; raise that with `--timeout <seconds>`.

### package

```bash
gh-manager package list --org link-foundation
gh-manager package public box box-dind --org link-foundation
gh-manager package private --pattern 'box*' --org link-foundation
gh-manager package internal box --org link-foundation
gh-manager package delete box-test --org link-foundation --dry-run
```

`--account <login>` targets a user account instead of an organization.
`--package-type <type>` selects the ecosystem (`container` by default).

`delete` always asks for a confirmation, even for a single explicitly named
package. The visibility verbs ask only when the list came from a pattern,
because a typed name is already a decision. `--yes` answers in advance, which
is what a non-interactive run needs; without a TTY and without `--yes`, the
command aborts rather than assuming consent.

### permissions

```bash
gh-manager permissions list --pattern 'box*' --org link-foundation
gh-manager permissions grant box --team maintainers --role write --org link-foundation
gh-manager permissions revoke --pattern 'box*' --user someone --org link-foundation
gh-manager permissions sync --from policy.json --org link-foundation --dry-run
```

Roles are `read`, `write`, and `admin`. `--team` and `--user` may be repeated.
`revoke` always asks; `grant` asks for pattern runs.

Because access is usually spoken about as a property of a package, the same
verbs are also reachable under `package`, and the two spellings are the same
command:

```bash
gh-manager package permissions list --pattern 'box*' --org link-foundation
```

### doctor

```bash
gh-manager doctor owner/repo
gh-manager doctor owner/repo --actions-secrets --json
gh-manager doctor --user konard
gh-manager doctor --org link-foundation --json
gh-manager doctor --org link-foundation --fix --yes
gh-manager doctor owner/repo --fix --yes --no-rerun
gh-manager doctor owner/repo --fix --dry-run --json
```

Doctor reads repository workflow YAML and the latest default-branch run of each
workflow file. It skips GitHub-generated workflows such as Dependabot updates
and Pages builds before requesting runs. Doctor reports Pages, dependency
graph, Dependabot alert, and advanced/default CodeQL
conflicts with file/line or failed-run URL/log-line evidence, current and required
states, and whether it can fix them. It scans every accessible repository in a
user or organization, including forks and archives, and continues after an
individual repository error. Accessible private repositories are included through authenticated owner and
collaborator discovery.

Reports are read-only. `--fix` shows the concrete plan and asks for confirmation;
`--yes` accepts it. Repairs use the security and Pages gateways and verify the
result. Page-only graph changes use a signed-in browser when the API cannot
write. Failed jobs are rerun only when their logs identify a setting that was
actually changed and verified; `--no-rerun` opts out. Static evidence alone does
not rerun unrelated failures. Unresolved findings, unavailable evidence, policy
restrictions, and repository errors produce a nonzero exit. An advanced scanning
workflow with an entitlement/permissions problem needs manual action, since
enabling default setup would block that workflow's uploads.

JSON reports count unresolved configuration findings (`unresolvedFindings`)
and errors such as inaccessible workflows or logs (`scanErrors`) separately.
`remaining` is their sum. See each repository's `findings` and `errors` for details.

`--from <reviewed ruleset>` adds the [required-check drift audit](#reviewed-scoped-rulesets-and-required-check-drift)
for the selected branch (`--branch`, `--ruleset`) to each scanned repository.
Its findings have `source: "branch-rules"`; `--fix` applies the same
scope-preserving ruleset repair and never reruns workflows for it.

#### Actions secret diagnosis

Use `--actions-secrets` or `doctor.scan({ repo }, { actionsSecrets: true })`
to discover secret names from explicit workflow guards. Each repository's
`actionsSecrets` report links the default-branch run, job, and commit separately
from the branch tip and its check count. Doctor reads the workflow at the
run SHA, matches the job and steps, and reports branch and event conditions.
When the commit identifies a single merged PR, Doctor compares the same
workflow, job key and secret at that PR head.

`inventory-only` means inventory passed while the guard and provider audit
were skipped. Only a completed audit step supplies an audit result.
`audit-failed` reports the step outcome and does not identify a vulnerability.
Ambiguous or unavailable step evidence cannot establish an audit verdict.

A failed guard naming the secret or authentication rejection in a matching
failed step triggers a metadata check. Doctor checks static environments,
repository and inherited names, and organization visibility when needed.
`missing` requires readable inventories. `inaccessible` covers incomplete
access and organization secrets unavailable to the repository.
`present-but-unavailable` means the guard reported an absent value despite
current metadata. `present-but-rejected` requires authentication failure
evidence. Metadata describes current configuration and cannot verify a value
or prove what was configured during a past run.

These findings are manual, even with `--fix`. Doctor never provisions an
account, writes a secret, or requests a rerun for a secret finding. After
verifying configuration and access, rerun only the linked job. The report
omits script and log contents. Other settings retain their usual repair behavior.

### pages

```bash
gh-manager pages status owner/repo --json
gh-manager pages source owner/repo --actions --yes
gh-manager pages source owner/repo --branch main:/docs --dry-run
gh-manager pages source owner/repo --branch gh-pages --yes
```

Pages sources support GitHub Actions or a branch at `/` (the default) or `/docs`.
The manager creates an absent site with POST and updates an existing site with
PUT, then re-reads the API to verify the requested source. Changes use the same
confirmation, `--yes`, `--dry-run`, and `--json` behavior as security settings.

A verified source confirms configuration only. For a failed deployment, run
`gh-manager doctor owner/repo --json` and inspect `diagnostics[].blockers[].pages`
in the repository report. Full `repo status` and `security status` show the same
evidence alongside the failing job link. The report checks the current source,
the run's matching artifacts and expiry, and the deployment step at the run SHA.
An empty artifact list means no match. A null list means metadata was unavailable.
A deployment HTTP 404 has several possible causes. A logged version different
from the commit or a custom script that hashes its build version can warrant
checking `pages_build_version`. This diagnosis never requests another enablement.

The library exports `createPagesManager`, `pagesSource`, and `createDoctor`;
see [the read-only diagnosis example](examples/diagnose-repository.js) and
[the requirement inventory and research](docs/issue-24.md).

### security

```bash
gh-manager security status owner/repo --feature dependency-graph --json
gh-manager security advanced owner/repo
gh-manager security advanced owner/repo --enable --dry-run --json
gh-manager security advanced owner/repo --enable --yes
gh-manager security advanced owner/repo --enable --yes --rerun
gh-manager repo status owner/repo --json
gh-manager doctor owner/repo --actor LOGIN --prm-profile /path/to/dedicated/prm/profile
```

Use `--feature` to read one setting. Features with an API reader stay on the
API even when the answer is inconclusive. A page-only setting uses the browser.
A successful SBOM supplies positive evidence for the graph. HTTP 403 can mean
inaccessible and 404 can mean unavailable. Check `probe` and `httpStatus` before
acting. Focused checks of API-backed features use only the API by default.
Add `--prm-profile /path/to/profile` to let an inconclusive probe fall back to
the named switch in an owned background tab. The browser login must match the
verified API user. A page reading retains the probe, HTTP status and
`probeReason`. A confirmed, unlocked disabled switch includes the enable
`command` for review. Status never executes it. Add `--api-only` with
`--feature` to suppress all browser access, even with a profile.

For a hidden toggle track, the driver checks the marked button's accessible
name, availability and current pressed state before one DOM click. If navigation
interrupts verification, it waits for the document and repeats only the read,
including the URL and account checks. After a click timeout or interrupted
dispatch, security setters recheck the switch in the same tab.
If the requested state is confirmed, JSON includes `reconciled: true`,
`changed: false` and `changedBy: null`. The state and `verifiedBy` describe
what was observed. The tool cannot tell who changed it and never repeats
the click during recovery.

`security advanced` previews private vulnerability reporting on public repositories,
Dependabot alerts, security updates, the dependency graph and grouped security
updates. It leaves paid options, code scanning and all other controls alone.
Only `--enable` applies the preset. Repeat the command to resume after an
interruption. It rechecks prerequisites, skips established protections and verifies
each change. Add `--rerun` to request retries of failed jobs with explicit log
evidence for a verified change. Recheck status after the retry finishes.

`repo status`, full `security status` and Doctor include `advanced.settings`,
`advanced.warnings` and `advanced.ready`. Pending, inaccessible, paused and
policy-blocked settings require attention. A missing `paused` field means GitHub
did not supply it. A paused updater can still show `enabled: true`.
Optional warnings are separate from `diagnostics[].blockers`. The latter
includes job links and, for proven missing prerequisites, a targeted command.
Inspect `diagnostics[].codeql` for the workflow, latest default-branch evidence,
historical configurations, analysis errors and sibling job failures.

Use `--prm-profile` only with a trusted, dedicated running PRM profile. Supply
its Chromium user data directory. The CLI checks saved browser IDs against
the running browser and can discover a fixed port from the matching profile
process. Playwright preserves the existing download and emulation settings.
Unsupported browser context operations are reported separately from unreachable
sessions, without printing endpoint details. The CLI retries a stale attachment
once and opens its own background settings
tab, even when a matching tab exists. The GitHub API user must match the page.
If prompted, finish authentication in PRM and rerun the command. The CLI
does not copy cookies, start PRM or fall back to a different account.
See the [security evidence and regression matrix](docs/issue-90.md).

```bash
gh-manager security status link-foundation/gh-manager
gh-manager security dependency-graph link-foundation/gh-manager --enable
gh-manager security vulnerability-alerts link-foundation/gh-manager --enable --yes
gh-manager security automated-security-fixes link-foundation/gh-manager --enable
gh-manager security secret-scanning link-foundation/gh-manager --enable
gh-manager security push-protection link-foundation/gh-manager --disable
```

Additional security verbs use the same flags:

```bash
gh-manager security private-vulnerability-reporting owner/repo --enable --yes
gh-manager security non-provider-patterns owner/repo --enable
gh-manager security validity-checks owner/repo --disable
gh-manager security code-scanning-default-setup owner/repo --enable
gh-manager security grouped-security-updates owner/repo --enable
gh-manager security dependabot-self-hosted-runners owner/repo --disable
gh-manager security dependabot-actions-runners owner/repo --enable
gh-manager security copilot-autofix owner/repo --enable
# A newly discovered page toggle can be addressed by its exact heading:
gh-manager security page-setting owner/repo --name 'Future security feature' --enable
```

Default setup refuses an advanced CodeQL analyze or SARIF upload workflow,
explaining that default setup blocks advanced uploads. `security status` includes
page-only settings, discovers additional named rows, and reports their state.
It marks differences from GitHub product defaults for public/private/internal
visibility. JSON includes `defaultState`, `differsFromDefault` (null if unknown),
and `visibility`. Organization configuration can override product defaults.
The enabled defaults for Copilot Autofix and Dependabot on Actions runners assume
CodeQL eligibility and Actions availability, respectively. Unknown states,
missing controls and policy restrictions remain explicit.

These are the toggles of `/settings/security_analysis`. Targets are
repositories, written as `<owner>/<repo>` or as `<repo>` together with `--org`
or `--account`; a pattern is refused, so every repository is named.

The dependency graph is why the domain exists. A repository whose graph is off
fails `actions/dependency-review` with "Dependency review is not supported on
this repository", and GitHub publishes no REST endpoint, no GraphQL mutation,
and no `gh` command for the toggle — only the page. gh-manager clicks it and
then asks for the SBOM the graph makes possible, and can verify a lagging graph on the settings page.

Every change asks for a confirmation, however the repository was named: turning
a protection off removes it, and turning one on can start alerting a whole
organization. `--yes` answers in advance, and `--dry-run` prints the plan and
stops.

A setting that already has the wanted state is reported as such and exits `0`,
so re-running a command is never an error. `--json` reports which of the two
happened, along with what performed the change and what proved it:

```bash
$ gh-manager security dependency-graph link-foundation/gh-manager --enable --yes --json
[
  {
    "target": "link-foundation/gh-manager",
    "ok": true,
    "feature": "dependency-graph",
    "state": "enabled",
    "changed": true,
    "changedBy": "browser",
    "verifiedBy": "api"
  }
]
```

Several settings depend on another one, and GitHub refuses them with a bare `422`
when the dependency is missing, so gh-manager names the missing one before
anything is touched: Dependabot security updates need Dependabot alerts, and
push protection, non-provider patterns, and validity checks need secret scanning.

A toggle an organization or enterprise policy owns cannot be flipped from a
repository at all. gh-manager refuses it with the screenshot and the page HTML
in `~/.gh-manager/logs/` and a non-zero exit, rather than reporting a change it
did not make. To set these switches across an organization, GitHub does offer an
API: [code security configurations](https://docs.github.com/en/rest/code-security/configurations).

### secret

Actions secrets use the authenticated GitHub REST API and libsodium sealed-box encryption. Values enter through stdin or caller callbacks and never appear in results, dry runs or debug logs. Secret names, reasons, validation and failure patterns belong to the caller.

```bash
# Try selected organization scope first; fall back to each repository on refusal.
gh-manager secret ensure CUSTOM_TOKEN --org link-foundation --repos gh-manager,project < token.txt
gh-manager secret list --org link-foundation --repo gh-manager --json
gh-manager secret get-metadata CUSTOM_TOKEN --org link-foundation

# Explicit repository or environment storage.
gh-manager secret set CUSTOM_TOKEN --repo link-foundation/project < token.txt
gh-manager secret set CUSTOM_TOKEN --repo link-foundation/project --env production < token.txt

# Inspect the latest default-branch runs of workflows referencing this name.
gh-manager secret health CUSTOM_TOKEN --org link-foundation --failure-pattern 'CUSTOM_AUTH_ERROR' --json
gh-manager secret health CUSTOM_TOKEN --repo link-foundation/project --json
# Record a replacement's registry expiry when storing it.
gh-manager secret set CUSTOM_TOKEN --org link-foundation --repos project --expires-at '<ISO-date>' < token.txt
# Dispatch a workflow, or rerun its latest run, wait, then classify the evidence.
gh-manager secret test CUSTOM_TOKEN --repo link-foundation/project --timeout 300
# A caller can explicitly report a broken secret after inspecting its health.
gh-manager secret ensure CUSTOM_TOKEN --repo link-foundation/project --broken --reason 'Actions authentication failure' < token.txt

gh-manager secret audit --org link-foundation --json
gh-manager secret delete CUSTOM_TOKEN --repo link-foundation/project --dry-run
# Cleanup takes explicit names and a reason; execution requires a verification callback.
gh-manager secret cleanup OLD_TOKEN --repo link-foundation/project --reason 'Caller migration' --validator ./validator.mjs --dry-run
```

`ensure` leaves existing secrets unchanged when health is `ok` or `unknown`, unless a caller validator or recorded expiry establishes that replacement is needed. Organization ensure uses `selected` visibility and `--repos`; on organization permission, plan or personal-account refusal it reports `path: "repository"`, a fallback reason, and one result per repository. Explicit `set` overwrites the chosen scope. Repository secrets override organization secrets with the same name.

Health returns `ok`, `auth-failing`, `expiring`, `expired` or `unknown`, plus workflow/job/step evidence. It reads the companion `NAME_EXPIRES_AT` Actions variable and includes `expiresAt` and a separate `expiry` assessment with its source scope. A date within seven days reports `expiring` even when the last publish passed; a date at or before the current time reports `expired`. `--rotate-before` (seconds) or library option `rotateBeforeMs` changes the window. Expired metadata takes precedence over authentication failures; authentication failures take precedence over an upcoming expiry. Missing organization metadata emits an "Expiry unknown; record it with secret set ... --expires-at" warning to stderr and the JSON `warnings` array, including when repository health finds a visible organization secret. Malformed and unreadable metadata have distinct reasons; workflow evidence remains available. Repository health reads repository metadata first, then accessible organization variables when there is no repository secret override.

Only a failed step that uses the secret and has a matching log line is `auth-failing`; generic patterns include 401, 403, unauthorized, bad credentials, expired and invalid token. Successful secret steps can be `ok` even when unrelated steps fail. No runs, skipped steps, unresolved names, unreadable evidence and non-authentication failures are `unknown`. Static dot and bracket references and environment aliases are supported. Health follows local and remote reusable workflows, explicit secret aliases, `secrets: inherit` and nested calls. Local calls use the caller's run commit; remote calls use the SHA in the run's `referenced_workflows` or an explicit commit SHA. Missing pins, unreadable calls, cycles and ambiguous names remain unknown. Called jobs with environments are resolved when readable environment metadata confirms no same-name override; overrides, dynamic names and unreadable environment metadata remain unknown. Skipped reusable invocations report `workflow-call-not-executed`. Resolution is bounded to ten workflow levels and 100 visits. Dynamic references, secret values forwarded as inputs, and composite action internals require separate inspection. Logs are GitHub-masked and additionally redact common credential forms.

Health selects the latest run of each referencing workflow on the repository's default branch; `--branch` overrides that selection. Expired logs (HTTP 410) produce `unknown` evidence with `reason: "logs-expired"`; absent/deleted logs (HTTP 404) use `reason: "logs-unavailable"`. Runs older than 90 days are reported as expired without fetching jobs or logs. Set `--retention-days` (or library option `retentionDays`) to your repository/organization retention period. A recent rerun uses its updated timestamp. Missing timestamps leave availability to the API. GitHub's [log retention settings](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/remove-workflow-artifacts#setting-the-retention-period-for-an-artifact) can differ between repositories.

Organization health and failure scans continue after repository errors. JSON results include each affected repository's `error` and `unknown` status, alongside available evidence. Progress (`n/total repositories`) and a repository-error count go to stderr, keeping stdout parseable under `--json`. An organization inventory failure still raises an error because there is no repository list to scan.

`secret test` uses `workflow_dispatch` when supported, otherwise reruns the last run. `--input name=value` supplies dispatch inputs. Polling is bounded by `--timeout` (seconds); a timeout returns `unknown` evidence. A rerun must have a newer attempt before its result is accepted. Health/testing operate on organization/repository scope, not environment-specific secret attribution.

All writes support `--dry-run`. Set/delete dry runs make no requests; ensure/cleanup read metadata but never read stdin or invoke callbacks. Delete/cleanup request confirmation unless `--yes` is supplied. `--org` plus `--repo` filters list/get-metadata/audit; storage uses one scope. `--env` requires `--repo`.

`--validator ./validator.mjs` is a generic local ES module with optional `validate`, `acquire`, `revokePrevious`, and cleanup `verify` exports. gh-manager runs these hooks without deciding what they check. Callbacks receive secret name, scope and metadata; candidate validation receives the value only in memory. Callback errors are sanitized. Optional caller expiry is recorded in `NAME_EXPIRES_AT` at matching scope/access; `--rotate-before` changes the seven-day rotation window. Secret and expiry writes are separate requests, so a metadata failure can leave the new ciphertext stored; revocation does not run after failed verification.

Audit parses default-branch workflow YAML, ignoring comments. Dynamic references, unreadable workflows and partial organization inventories make unmatched names only _possibly unused_; audit never deletes them. `RELEASE_PR_TOKEN` users can request a GitHub App plan:

```bash
gh-manager secret setup-app --org link-foundation --dry-run
gh-manager secret setup-app --org link-foundation --app-id 123 --repos gh-manager < app-key.pem
```

Organization secrets need `admin:org` (and `repo` for private repositories), or fine-grained Organization secrets permissions. Repository secrets need Secrets permissions; environment secrets need Environments permissions. Companion metadata needs Variables permissions. Private workflow data needs Actions read permission; dispatch/rerun needs Actions write.

For `secret set`, `ensure` and `setup-app`, an organization HTTP 403 with a token discovered from `gh auth token` for the active, verified account starts `gh auth refresh -h github.com -s admin:org` once in an interactive terminal, reads the named account again and retries only if the host and numeric GitHub user ID still match. Cancellation, missing identity evidence or a changed actor leaves the previous client intact. Select the intended actor again before retrying. Authentication prompts go to stderr so `--json` stays parseable. The user completes GitHub's authentication flow; no manual command restart is needed. Explicit tokens, environment tokens, unattended processes and dry runs retain permission recovery guidance. This route requests the required scope; it does not use the organization browser form.

### repo and runs

Discover repositories, selected files, Actions runs and log evidence without cloning:

```bash
gh-manager repo list --org link-foundation --json
gh-manager repo list --user konard --include-archived --include-forks --json
gh-manager repo issues --user A-ST-RA --json
gh-manager repo issues --org link-foundation --json
gh-manager repo files link-foundation/project --match '**/manifest.json' --match '.github/workflows/*.yml' --content
gh-manager runs list link-foundation/project --workflow release.yml --branch main --status failure
gh-manager runs logs https://github.com/link-foundation/project/actions/runs/123 --grep 'CALLER_ERROR'
gh-manager runs logs 123 --repo link-foundation/project --grep 'CALLER_ERROR'
gh-manager runs failures --org link-foundation --grep 'CALLER_ERROR' --json
```

`repo issues` lists open issues across all repositories owned by exactly one
`--user` or `--org`, including forks and archived repositories by default.
Use `--no-include-forks` or `--no-include-archived` to exclude them. Repository
and issue pages are fully paginated; pull requests are excluded. Each issue
retains GitHub's fields and adds `repository` (`owner/name`). An empty result is
`[]`; API errors fail the command rather than returning an incomplete list.
Public repositories are available without a token; private repositories require
a token with access. The same operation is available as
`repos({ rest }).issues({ user: 'A-ST-RA' })` in the library.

Repository listing omits archived repositories and forks by default. File globs support `*`, `?` and `**`; content is read by immutable blob SHA, with subtree traversal when GitHub truncates a recursive tree. Run listing follows pagination. `runs failures` inspects the latest default-branch run of each workflow before checking failure logs, so a recovered workflow is not reported from an older failure. It shares health's `--retention-days` cutoff.

`runs failures` outputs an object with `matches` (workflow failures with matching lines), `unavailableLogs` (counts grouped by repository and unavailable-log reason), `errors` (repository/workflow errors), and `repositories` (matching-line, unavailable-log and error counts for every scanned repository). Matching evidence is retained when another job's log is unavailable. Missing logs contribute counts without placeholder jobs or text. An unavailable/expired whole run counts as one; otherwise each missing job log counts as one. The library's `runs.failures()` keeps its detailed array of `failure`/`unknown` findings; `runs.failureReport()` returns the compact CLI report.

`runs logs` keeps its array of matched lines and includes typed `{ status: "logs-expired" | "logs-unavailable", runId, url, ... }` entries for unavailable logs. Library `rest.text` and `runs.jobLog` return a string on success or `{ status, httpStatus, path }` for HTTP 404/410; callers should narrow the result before parsing text. Authentication, rate-limit and server errors remain errors and are collected by bulk scans. Signed download URLs and API tokens never appear in unavailable-log results.

### Actions variables and verified repairs

Use caller-supplied non-secret values independently of secret expiry metadata or
local CLI defaults:

```sh
gh-manager variable ensure NUGET_USER --value actual-registry-profile --repo owner/project --json
gh-manager variable get NUGET_USER --repo owner/project --effective
gh-manager variable list --repo owner/project --env production
gh-manager variable ensure CUSTOM_NAME --value arbitrary-value --org owner --repos project,other
gh-manager variable delete CUSTOM_NAME --repo owner/project --dry-run
gh-manager repair verify ./repair-evidence.json --timeout 600 --interval 2 --progress --json
gh-manager repair monitor ./result.json --json
gh-manager runs progress owner/project 123 --job 'prepare / publish' --json
```

`createVariableManager({ rest, scope })` provides `list`, `get`, `effective`,
`ensure` and `delete` for repository, environment and organization variables.
Equal state skips writes; ensure verifies saved values and effective precedence
for the caller's consumer contexts. Existing selected organization access is
preserved. Permission errors and read-back mismatches remain failures.

`createRepairVerifier({ rest }).verify(evidence)` accepts the affected workflow,
run/job IDs and actual verified changes. It skips no-ops, restarts only affected
CI, and waits within a finite timeout for a fresh attempt with final SHA,
conclusion and job evidence. Workflow code changes require an updated revision;
missing job permissions are code prerequisites. Registry policy and OIDC
publication verification stay with the caller.

Repair timeouts retain queue and runner evidence with a read-only monitoring
reference. The [recovery guide](docs/actions-variables-and-repair.md#observing-active-runs)
covers polling, optional step comparisons, reusable workflows, targeted annotations
and opt-in REST read retries.

Actions job-list outages use bounded retries and validated check-run discovery.
Selected job IDs are refreshed between attempts; incomplete evidence reports
`infrastructure-unavailable` with the run URL and a next action. See the
[recovery contract](docs/actions-variables-and-repair.md#job-list-infrastructure-recovery)
and [read-only discovery example](examples/discover-actions-jobs.js).

See the [complete API/CLI contract and regression inventory](docs/actions-variables-and-repair.md)
and [programmatic example](examples/ensure-actions-variable.js). Shared organization
secret cleanup now also requires a complete consumer audit, in addition to caller
verification that OIDC and workflow consumers are ready.

### Stable library API

The package entry exports typed `secrets`, `health`, `repos`, and `runs` factory aliases, plus `createSecretManager`, `createSecretHealth`, `createRepoManager`, and `createRunManager`. These services use an injected REST client and are supported for programmatic use:

```js
import {
  createRestClient,
  secrets,
  health,
  repos,
  runs,
} from '@link-foundation/gh-manager';
const options = { rest: createRestClient({ token: process.env.GH_TOKEN }) };
const repositories = await repos(options).list({ org: 'link-foundation' });
const files = await repos(options).files('link-foundation/project', {
  match: ['**/manifest.json', '.github/workflows/*.yml'],
  content: true,
});
const state = await health(options).health('CUSTOM_TOKEN', {
  scope: { repo: { owner: 'link-foundation', name: 'project' } },
  failurePatterns: ['CALLER_AUTH_ERROR'],
});
```

See [the programmatic secret cycle](examples/ensure-publishing-secret.js), [API types](src/index.d.ts), and [the requirement/research report](docs/case-studies/issue-15/README.md). Factory options accept `rest` and optional debug logging; health additionally accepts injectable clock/sleep. CLI timeouts use seconds; library polling durations use milliseconds. API permission errors carry HTTP status; unreadable health evidence is `unknown`.

Migration: built-in publishing-policy maps/functions and `--registry` were removed. Replace policy queries in the caller, pass explicit cleanup names/reason and a generic `verify` hook, and use `SecretCallbackContext` instead of `RegistrySecretContext`. Existing GitHub Packages and browser APIs remain available. gh-manager never invokes package-registry-manager; callers own their publishing integrations.

### config

```bash
gh-manager config list
gh-manager config set org link-foundation
gh-manager config get org
gh-manager config unset org
```

`config list` also prints the path of the file it read.

Stored keys: `org`, `account`, `engine`, `channel`, `headless`, `packageType`.
Flags always win over what is stored.

## Targets, patterns, and safety

Targets are package names, or a `--pattern`. The two cannot be combined, and a
command that gets neither is a usage error.

- `--pattern 'box*'` is a **glob** by default: `*` matches any run of
  characters, `?` matches exactly one, and every other character is literal.
  A glob is anchored, so `box*` matches `box-dind` but `dind` matches nothing.
- `--regex` switches the same flag to a JavaScript regular expression, which is
  **not** anchored: `--pattern 'box' --regex` matches `sandbox` too. Anchor it
  yourself when that matters: `--pattern '^box(-dind)?$' --regex`.
- Both forms match case-insensitively.
- A pattern is always expanded against the packages that actually exist, and
  the resolved list is printed before anything is touched.
- A pattern that matches nothing exits with `NO_MATCHES` (4) and names the
  pattern and how many packages were considered. It never silently succeeds.
- An over-broad pattern (`*`, `**`, `.*`, `.+`, `^.*$`) is refused unless
  `--all` is passed, so a typo cannot expand to "everything".
- `--dry-run` prints the plan and stops before acting.

## Policy files

`permissions sync --from policy.json` converges package access onto a file:

```json
{
  "packages": [
    {
      "pattern": "box*",
      "teams": { "maintainers": "admin", "reviewers": "read" },
      "users": { "konard": "write" }
    },
    {
      "names": ["gh-manager"],
      "exclusive": false,
      "teams": { "maintainers": "write" }
    }
  ]
}
```

Each entry selects packages by `name`, `names`, or `pattern`. Grantees the
entry omits are revoked, which is what makes the file a policy and not a wish
list; set `"exclusive": false` when an entry should only add. Roles are
case-insensitive. Combine with `--dry-run` to see the grants and revokes a file
implies before applying it.

## Exit codes

| Code | Name                  | Meaning                                              |
| ---- | --------------------- | ---------------------------------------------------- |
| 0    | `SUCCESS`             | Every requested operation completed and was verified |
| 1    | `FAILURE`             | An operation failed (browser, GitHub, unexpected UI) |
| 2    | `USAGE`               | The command line was wrong                           |
| 3    | `AUTH`                | No usable browser session or token                   |
| 4    | `NO_MATCHES`          | The targets or pattern resolved to nothing           |
| 5    | `ABORTED`             | A confirmation was declined                          |
| 6    | `VERIFICATION_FAILED` | The action ran but could not be confirmed            |
| 7    | `SELECTION_REQUIRED`  | Select a GitHub actor and resume                     |

In a bulk run one failure does not cancel the rest: the remaining packages are
still processed, the failures are listed, and the exit code reports the first
one.

## Application directory

```
~/.gh-manager/
├── config.json      # stored defaults
├── chrome-profile/  # the persistent browser profile
└── logs/            # failure screenshots and page dumps
```

Override the location with `--app-dir <path>` or `GH_MANAGER_HOME`, which is
what a CI runner or a second account needs.

## Authentication

Two independent credentials, used for different things.

**The browser session** handles operations without an API endpoint. It is created once by
`gh-manager auth login` and stored in the managed Chrome profile. gh-manager
never sees a password.

**The API token** supports reads, writes and verification. Some operations can fall back to the browser. It is resolved in this
order:

1. `--token <value>`
2. `GH_MANAGER_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`
3. A github.com account from `gh auth status --json hosts`, read with `gh auth token --hostname github.com --user LOGIN`

### Select a GitHub actor

`--actor LOGIN` selects the API user independently of `--account` (package owner),
`--org`, the browser profile and any registry principal. Only `--host github.com`
is supported. With an explicit token or environment credential the login becomes
an assertion against that credential. A mismatch stops the command.

With multiple eligible gh users, the command prints numbered masked labels and
exits 7 before prompts, browser activity, secret input or mutations. Even
`--yes` needs a choice. JSON or redirected output supplies
`status: "selection_required"`, `host`, `choices`, `resume` and `expiresAt`
(Unix milliseconds). Relay the labels and repeat the same command with the
reference and number. For example, to choose the second account, run

```sh
gh-manager package list --org acme --json
gh-manager package list --org acme --json --resume "$reference" --choice 2
```

Use choice 0 to cancel (exit 5). References are single-use, valid for five
minutes in the same working directory and app directory, and bound to the
command, settings and targets. Files under `choices/` contain account identities
and a scope digest without credentials. Restart selection after expiration or
a changed identity. Each choice checks the saved numeric ID against GitHub.

`gh-manager auth status --api-only --json` verifies API access without opening
the browser. Ordinary status reports `api`, `browser` and `relationship` and
succeeds when either channel works. Bot or installation access can coexist
with a separate human browser user. Use `--same-user` for status or an operation
requiring matching human logins. A mismatch or missing evidence then exits 3.

See [the package-registry-manager adapter](examples/registry-github.js) for a
complete integration with `githubServices`. Call the exported
`resolveActor({ operation, actor, resume, choice })` before a batch. Include the
registry, repository, owner, action and targets in the stable operation string.
Relay only a `selection_required` result to agents. On `selected`, use
`result.rest ?? createRestClient({ token: result.token.token })` for GitHub
services and retries. Supply the selected token as `GH_TOKEN` only in the child
environment of github.com gh commands. Never log the selected result or change
the global gh account. Keep registry authentication separate.

## Headless and CI

`--headless` runs the browser without a window, and every verb except
`auth login` supports it. A CI run needs three things:

1. An application directory holding a profile that is already signed in. Point
   `GH_MANAGER_HOME` at it, or restore it from a secret; the profile is the
   credential, so treat it as one.
2. `--yes`, because a destructive verb refuses to assume consent when there is
   no TTY.
3. A token in the environment, so changes are verified through the API rather
   than through a page read.

```bash
GH_MANAGER_HOME=/secure/gh-manager \
  gh-manager package public box --org link-foundation --headless --yes
```

If the profile has expired, the run fails with `AUTH` (3) and a screenshot,
which is the signal to refresh it with an interactive `gh-manager auth login`.

## When something goes wrong

Every page interaction waits for a condition and gives up with a clear message
instead of sleeping and hoping. When a page does not look the way the driver
expects, the failure writes `<label>.png` and `<label>.html` to
`~/.gh-manager/logs/` and names them in the error.

- `--verbose` prints the navigation and page-state trace.
- `--json` prints machine-readable output for `package list`,
  `permissions list`, `config list`, `security status`, and every `security`
  change verb.
- All the GitHub selectors live in `src/browser/selectors.js`, so a UI change
  is a one-file fix.

## Known limitations

- Package **visibility** is a container-registry concept; npm and other
  ecosystems expose a different settings page, so `container` is both the
  default and the tested path.
- The browser drivers target the current GitHub UI. A redesign needs
  `src/browser/selectors.js` updated; the tests in `tests/browser-*.test.js`
  run against fixture pages and will fail loudly when a driver stops matching.
- `auth login` cannot run headless, by design.
- The API can only confirm the graph through the SBOM endpoint, which
  documents no `ref` parameter: it answers for the default branch, and only
  once GitHub has built the document. A change the SBOM has not caught up with
  is confirmed by re-reading the settings page, and the output says so.
- Repository-level security toggles are refused when an organization or
  enterprise policy owns them. That is GitHub's rule, not a gh-manager
  limitation; the organization-wide equivalent is the code security
  configurations API.

## Library use

The package is also importable, which is how the tests and
`examples/basic-usage.js` exercise the pure parts (pattern resolution, policy
parsing, access diffing) with no browser and no token:

```js
import {
  matchPackageNames,
  parsePolicy,
  runCli,
} from '@link-foundation/gh-manager';
```

`runCli(argv, options)` returns an exit code and never calls `process.exit`, so
a whole command line can be run in process.
`examples/enable-dependency-graph.js` does exactly that, turning the dependency
graph on for a list of repositories and branching on the code each one returns.

## Development

```bash
# Install dependencies
bun install

# Run tests
bun test --timeout 30000

# Or with other runtimes:
npm test
npm ci --ignore-scripts
deno test -A --frozen

# Lint code
bun run lint

# Format code
bun run format

# Check all (lint + format + zero new duplication relative to origin/main)
bun run check

# Try the pure parts without a browser
node examples/basic-usage.js

# Turn the dependency graph on for one or more repositories
node examples/enable-dependency-graph.js owner/repo

# See what the API can say about a repository's security settings
GITHUB_TOKEN=$(gh auth token) node experiments/security-settings-endpoints.mjs owner/repo

# Build the universal React example app
npm install --prefix examples/universal-app
npm run example:web:build
npm run example:desktop:package
```

The duplication check compares code with `origin/main` and rejects new clones of at least 50 tokens. Fetch `origin/main` before running it. Existing duplication is reported without blocking changes; an empty scan fails.

## Project Structure

```
.
├── .changeset/           # Changeset configuration
├── .github/workflows/    # GitHub Actions CI/CD
├── .husky/               # Git hooks (pre-commit)
├── bin/gh-manager.js     # CLI entry point
├── examples/             # Usage examples
│   └── universal-app/    # React + GitHub Pages + Electron + Capacitor app
├── scripts/              # Build and release scripts
├── src/
│   ├── browser/          # Page drivers and every GitHub selector
│   ├── cli/              # Argument parsing, prompts, entry point
│   ├── domains/          # Command domains: auth, package, permissions, security, config
│   ├── github/           # REST client and token discovery
│   ├── packages/         # The hybrid API/browser gateway
│   ├── permissions/      # Policy parsing and access diffing
│   ├── security/         # Code security settings: features, API, gateway
│   ├── index.js          # Library entry point
│   └── index.d.ts        # TypeScript definitions
├── tests/                # Test files
├── eslint.config.js      # ESLint configuration
├── .prettierrc           # Prettier configuration
├── bunfig.toml           # Bun configuration
├── deno.json             # Deno configuration
└── package.json          # Node.js package manifest
```

## Design Choices

### Multi-Runtime Support

gh-manager runs on all major JavaScript runtimes:

- **Bun**: Primary runtime with highest performance, uses native test support (`bun test`)
- **Node.js**: Alternative runtime, uses built-in test runner (`node --test`)
- **Deno**: Secure runtime with built-in TypeScript support (`deno test`)

The [test-anywhere](https://github.com/link-foundation/test-anywhere) framework provides a unified testing API that works identically across all runtimes.

### Package Manager Agnostic

While `package.json` is the source of truth for dependencies, any of these work:

- **bun**: Primary choice, uses `bun.lockb`
- **npm**: Uses `package-lock.json`
- **yarn**: Uses `yarn.lock`
- **pnpm**: Uses `pnpm-lock.yaml`
- **deno**: Uses the audited module tree from `npm ci` in manual mode via `deno.json`

CI uses npm as the package manager. Commit the lockfile alongside dependency changes.

### Universal App Example

`examples/universal-app` is a Vite React app that imports `matchPackageNames`
and `isOverBroadPattern` from `src/patterns.js` and lets you try a pattern against
a list of package names, including the over-broad check that protects bulk
operations. The same static build is used by:

- GitHub Pages (`npm run example:web:build`)
- Electron desktop packaging (`npm run example:desktop:package`)
- Capacitor Android/iOS sync (`npm run example:mobile:sync`)

The example app has its own `package.json` and lockfile, so React, Electron,
and Capacitor stay out of the published CLI package.

See [examples/universal-app/README.md](examples/universal-app/README.md) for
local web, desktop, Android, and iOS testing instructions.

### Code Quality

- **ESLint**: Configured with recommended rules + Prettier integration
- **Prettier**: Consistent code formatting
- **Husky + lint-staged**: Pre-commit hooks ensure code quality
- **File size limit**: Files must stay under 1500 lines for maintainability (enforced via ESLint and CI)

### Release Workflow

The release workflow uses [Changesets](https://github.com/changesets/changesets) for version management:

1. **Creating a changeset**: Run `bun run changeset` to document changes
2. **PR validation**: CI checks for valid changeset in each PR
3. **Automated versioning**: Merging to `main` triggers version bump
4. **npm publishing**: Automated via OIDC trusted publishing (no tokens needed)
5. **Optional Docker Hub publishing**: When configured, waits for the exact npm version and tags the Docker image with that version
6. **GitHub releases**: Auto-created with formatted release notes

> **First publish:** Use `package-registry-manager setup --registry npm --package @link-foundation/gh-manager --execute` to sign in through the browser, publish the first version and attach trusted publishing. Release jobs use OIDC and require no stored npm token.

#### Manual Releases

Manual runs default to **checks**, which tests the selected revision without publishing. To start a release, select one of the following modes.

- **Instant release**: Immediately bump version and publish
- **Changeset PR**: Create a PR with changeset for review

### CI/CD Pipeline

Open a draft PR and push changes to run fast checks and Linux Node tests.
Mark the PR ready for review to run the complete runtime and desktop matrices.
After another push, switch back to draft and mark ready again for a fresh matrix.
Pushes to main validate the release revision before publishing.

The terminal status job rejects missing required jobs, abandoned matrices and
unexplained cancellations. Set `PIPELINE_STATUS_VERBOSE=1` for cancellation
diagnostics. The recovery workflow checks runner annotations and can retry
a confirmed hosted runner shortage twice. The macOS jobs use Intel hosts to
avoid the affected ARM queue. The desktop build targets Apple Silicon.

**Fast checks** (~7-30s each, run first for fastest feedback):

1. **Test compilation**: Syntax-checks all `.mjs` files with `node --check`
2. **Lint, format & secrets scan**: ESLint, Prettier, jscpd, and [secretlint](https://github.com/secretlint/secretlint) for credential leak detection
3. **File line limits**: Enforces the 1500-line limit on JavaScript (`.js`, `.mjs`, `.cjs`) and Markdown (`.md`) files plus `release.yml`
4. **Changeset check**: Validates PR has exactly one changeset (added by that PR)
5. **Version check**: Blocks manual version changes in `package.json`
6. **Documentation validation**: Checks required doc files (doc line limits are enforced by the file line limits check)

**Slow checks** (only run after all fast checks pass):

7. **Test matrix**: 3 runtimes × 3 OS = 9 test combinations
8. **Broken link checks**: Validates all links in Markdown/HTML files (separate workflow)

**Release** (on merge to main):

9. **Changeset merge**: Combines multiple pending changesets at release time
10. **Release**: Automated versioning and npm publishing
11. **Optional Docker publish**: Publishes Docker Hub `latest` and npm-version tags after the npm package is visible

#### Reasonable Timeouts

Every CI job declares an explicit `timeout-minutes` so hung steps fail
in minutes instead of reaching the GitHub Actions default of six hours.
Fast checks use 5-10 minute caps, release jobs use 65 minutes, and the
link checker uses 10 minutes for external network variance.

That cap is a backstop, never the deadline: GitHub reports a job it
kills as **cancelled**, not **failed**. Long steps therefore own an
explicit budget via `scripts/run-with-budget-warning.sh`, which warns at
70% of the budget and fails the step with exit code 124 when it expires.
See [CI-TIMEOUT-BUDGETS.md](docs/CI-TIMEOUT-BUDGETS.md).

Individual tests are also capped inside supported runners:
`npm test` runs `node --test --test-timeout=30000`, and the CI Bun
runner uses `bun test --timeout 30000`. The use-m integration has its own
100-second deadline for the network probe, retries and package install. Both defaults bound a _single test_, not
the suite, which is why the suite budget above exists. Deno does not
provide a single global per-test timeout flag, so Deno tests are
protected by their step budget and the matrix job backstop.

See [BEST-PRACTICES.md](docs/BEST-PRACTICES.md) for detailed explanations of each practice.

#### Robust Changeset Handling

The CI/CD pipeline is designed to handle concurrent PRs gracefully:

- **PR Validation**: Only validates changesets **added by the current PR**, not pre-existing ones from other merged PRs. This prevents false failures when multiple PRs merge before a release cycle completes.

- **Release-time Merging**: If multiple changesets exist when releasing, they are automatically merged into a single changeset with:
  - The highest version bump type (major > minor > patch)
  - All descriptions preserved in chronological order

This design decouples PR validation from the need to pull changes from the default branch, reducing conflicts and ensuring that even if CI/CD fails, all unpublished changesets will still get published when the error is resolved.

### Deploying the example app

The `example-app.yml` workflow deploys the universal example app to GitHub
Pages on relevant pushes to `main`. Select **GitHub Actions** as the source
under **Settings → Pages**. The prerequisite job explains missing setup.
The deployment script verifies the published page against the built artifact.

### Auto-regenerated preview screenshots

The `example-app.yml` workflow calls `preview-images.yml` to boot
the built example app in a headless Chromium via
[`browser-commander`](https://www.npmjs.com/package/browser-commander) +
Playwright and writes fresh screenshots to
`docs/screenshots/example-app/example-app-{locale}-{theme}.png` on every
relevant push to `main` and on `workflow_dispatch`. When changesets are pending,
the release workflow regenerates previews after publication so a screenshot
commit cannot invalidate the release during CI. Manual and queued preview
writes also check for pending changesets, including after a rebase. If
preflight fails, [retry the pending release](docs/CONTRIBUTING.md#retry-pending-changesets-on-current-main)
to resume regeneration. The job reports whether a preview commit landed
and uses the official Playwright container with Chromium preinstalled.

The same script is available locally:

```bash
npm install --prefix examples/universal-app
npm run example:web:preview-images
# Verbose probe of <html data-theme>, <html lang>, and PNG signatures:
PREVIEW_VERBOSE=1 npm run example:web:preview-images
```

The matrix defaults to `{en, ru} × {light, dark}`. The shipped example app
has no localization or theme toggle yet, so every cell currently renders
the same UI — when a fork adds either, the matrix produces real per-cell
variants without script edits.

### Broken Link Checker

The link checker workflow (`.github/workflows/links.yml`) validates all links in Markdown and HTML files:

1. **Detection**: Uses [lychee](https://github.com/lycheeverse/lychee) to scan all `*.md` and `*.html` files
2. **Web Archive fallback**: For any broken links found, automatically checks the [Wayback Machine](https://web.archive.org) for archived versions
3. **Actionable suggestions**: Reports one of three outcomes for each broken link:
   - **Archived**: Suggests the Web Archive URL as a replacement
   - **Not archived**: Clearly reports the link is unrecoverable
4. **Scheduled checks**: Runs weekly to catch links that break over time (even if no files changed)
5. **Evidence**: The workflow uploads a link report and fails on unresolved live links.

Add regex patterns to `.lycheeignore` to exclude URLs from checks (e.g., local dev URLs, example.com, known rate-limited sites).

## Configuration

### Package Name

The published name lives in `package.json` (`@link-foundation/gh-manager`) and
in `.changeset/config.json`. Release scripts read it from `package.json` at
runtime, so there are no package-name constants to keep in sync.

### Optional Docker Hub Publishing

Docker publishing is disabled by default. To enable it for a project that ships
a Docker image, add a `Dockerfile` and configure these GitHub Actions settings:

| Setting              | Type               | Description                                                                           |
| -------------------- | ------------------ | ------------------------------------------------------------------------------------- |
| `DOCKERHUB_IMAGE`    | Variable           | Docker Hub image name, for example `namespace/image`. This enables Docker publishing. |
| `DOCKERHUB_USERNAME` | Variable           | Docker Hub username used by `docker/login-action`.                                    |
| `DOCKERHUB_TOKEN`    | Secret             | Docker Hub access token used for registry authentication.                             |
| `DOCKER_CONTEXT`     | Variable, optional | Docker build context. Defaults to `.`.                                                |
| `DOCKERFILE`         | Variable, optional | Dockerfile path. Defaults to `./Dockerfile`.                                          |

When enabled, the release workflow waits until the exact published npm version
is visible in the npm registry, then publishes Docker Hub tags for `latest` and
that same version. The Docker build also receives `NPM_PACKAGE_VERSION` as a
build argument so Dockerfiles can install the matching published package.

### ESLint Rules

Customize ESLint in `eslint.config.js`. Current configuration:

- ES Modules support
- Prettier integration
- No console restrictions (common in CLI tools)
- Strict equality enforcement
- Async/await best practices
- **Strict unused variables rule**: No exceptions - all unused variables, arguments, and caught errors must be removed (no `_` prefix exceptions)

### Prettier Options

Configured in `.prettierrc`:

- Single quotes
- Semicolons
- 2-space indentation
- 80-character line width
- ES5 trailing commas
- LF line endings

## Scripts Reference

| Script                               | Description                                           |
| ------------------------------------ | ----------------------------------------------------- |
| `bun test --timeout 30000`           | Run tests with Bun and a 30s per-test cap             |
| `npm test`                           | Run tests with Node.js and a 30s per-test cap         |
| `bun run lint`                       | Check code with ESLint                                |
| `bun run lint:fix`                   | Fix ESLint issues automatically                       |
| `bun run format`                     | Format code with Prettier                             |
| `bun run format:check`               | Check formatting without changing files               |
| `bun run check`                      | Run all checks (lint + format)                        |
| `npm run example:web:dev`            | Start the universal app Vite dev server               |
| `npm run example:web:build`          | Build the universal app static web bundle             |
| `npm run example:web:preview-images` | Regenerate preview screenshots via browser-commander  |
| `npm run example:desktop:package`    | Package the Electron desktop app locally              |
| `npm run example:mobile:sync`        | Build and sync the app bundle into Capacitor projects |
| `bun run changeset`                  | Create a new changeset                                |

## Contributing

See [CONTRIBUTING.md](docs/CONTRIBUTING.md) for detailed contribution guidelines.

Quick steps:

1. Fork the repository
2. Create a feature branch: `git checkout -b feature/my-feature`
3. Make your changes
4. Create a changeset: `bun run changeset`
5. Commit your changes (pre-commit hooks will run automatically)
6. Push and create a Pull Request

## Best Practices

This template implements CI/CD best practices for AI-driven development. See [BEST-PRACTICES.md](docs/BEST-PRACTICES.md) for details on:

- File size limits for AI readability
- Automated formatting and linting
- Multi-runtime and cross-platform testing
- Changeset-based versioning
- Concurrency control for CI/CD pipelines

## License

[Unlicense](LICENSE) - Public Domain
