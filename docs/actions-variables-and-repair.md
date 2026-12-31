# Actions variables and verified repair-to-CI

`createVariableManager` and `createRepairVerifier` are stable exports from
`@link-foundation/gh-manager`. A publishing manager supplies the real account
profile, desired variable name/value/scope, affected CI evidence and verified
changes. gh-manager has no registry account discovery, policy creation or
credential fallback logic.

## Variable API and CLI

```js
import {
  createRestClient,
  createVariableManager,
} from '@link-foundation/gh-manager';

const rest = createRestClient({ token: process.env.GH_TOKEN });
const variables = createVariableManager({
  rest,
  scope: { repo: 'owner/project' },
});
const change = await variables.ensure('NUGET_USER', 'actual-registry-profile');
if (!change.verified) throw new Error(change.reason);
// Repeating ensure returns changed:false and freshly verifies effective state.
await variables.list();
await variables.get('NUGET_USER');
await variables.effective('NUGET_USER');
await variables.delete('CALLER_CHOSEN_OBSOLETE_VARIABLE', { dryRun: true });
```

```sh
gh-manager variable ensure NUGET_USER --value actual-registry-profile --repo owner/project --json
gh-manager variable ensure CUSTOM_NAME --value arbitrary-value --repo owner/project --env production --dry-run
gh-manager variable ensure CUSTOM_NAME --value arbitrary-value --org owner --visibility selected --repos project,other
gh-manager variable list --repo owner/project
gh-manager variable get CUSTOM_NAME --repo owner/project --env production --effective
gh-manager variable delete CUSTOM_NAME --repo owner/project --yes
```

Use exactly one scope: `{ repo: 'owner/project' }`,
`{ repo: { owner: 'owner', name: 'project' }, environment: 'production' }`, or
`{ org: 'owner' }`. An environment must already exist; ensuring a variable does
not create or change environment protection rules. Values are **non-secret**,
may be empty, and are limited to 48 KiB. Use the secret API for credentials.
Names are normalized to uppercase and cannot start with a digit or `GITHUB_`.
These commands never modify gh-manager's local `config set` defaults.

`get` reads only the selected scope. `effective` reads applicable organization
variables through the repository endpoint, then repository and supplied
environment state. The result includes the winning `value`, `scope`, and all
`candidates`, in ascending precedence. Repository values override organization
values; an environment value wins for a job using that environment. GitHub only
makes environment variables available after the job starts; this does not prove
that a workflow's earlier expressions or explicit `env` assignments use that
value. See [GitHub's variable precedence rules](https://docs.github.com/en/actions/reference/workflows-and-actions/variables#configuration-variable-precedence).

Repository/environment `ensure` verifies its own consumer context. Organization
`ensure` verifies repository contexts supplied in `repos`; use
`contexts: [{ repo: 'owner/project', environment: 'production' }]` to specify
other consumer contexts in the library. Without consumer contexts, an
organization ensure verifies only organization state, and `effective` is empty.
The caller must supply every environment it needs checked. A shadowed desired
value returns `verified:false` with `reason:'effective-state-mismatch'`; the CLI
exits 6. A repeated equal ensure performs only reads and returns `changed:false`.

Existing organization visibility and selected repositories are retained.
Explicit `repos` adds selected grants without removing other consumers.
New organization variables default to `selected` and require repository names;
creating `all` or `private` visibility requires an explicit caller choice.
Ensure refuses to change an existing visibility policy. A permission failure
never widens visibility or silently switches to repository variables.

Read access requires fine-grained **Variables** permission at repository or
organization scope, or **Environments** permission for environment variables.
Changes need write access. Classic organization tokens need `admin:org`, with
`repo` for private repositories. Errors preserve HTTP status and name the needed
permission. A single-variable 404 is absence only if inventory access succeeds;
403, inaccessible inventories, immutable policies and unsupported settings stay
errors. Writes are followed by read-back checks of values, visibility and selected
grants. `verificationTimeout` defaults to 15000 ms. A mismatch exits 6. Dry runs
read and validate but perform no writes and cannot provide verified repair evidence
for a proposed change. See the [official variable REST API](https://docs.github.com/en/rest/actions/variables).

Every operation added here has a supported REST API. There is no browser fallback
for denied variable access. Existing security/package gateways continue to use
browser-commander and state verification for settings with no usable API.
Authentication or authorization denial is never configuration success.

## Repair evidence and final CI verification

```js
import { createRepairVerifier } from '@link-foundation/gh-manager';

const result = await createRepairVerifier({ rest }).verify({
  repo: 'owner/project',
  workflow: 'release.yml',
  runId: 123456,
  jobIds: [987654],
  changes: [change], // an actual verified ensure result, not a dry-run plan
  requiredPermissions: [
    { job: 'publish', permission: 'id-token', level: 'write' },
  ],
  timeout: 600000,
});
if (result.status !== 'success') {
  // A skipped no-op or prerequisite is not evidence of successful CI.
  console.log(result);
}
```

The caller supplies the run and affected failed job IDs, discovered with `runs`.
Their workflow, membership and failed status are checked again before starting
CI. Every supplied change must be verified. A no-op skips all CI writes. The
verifier requests individual job reruns, including GitHub's automatic dependent
job reruns, and waits between attempts. It refreshes job identities before each
request, including IDs supplied from older attempts. A successful selected job
is skipped. An active attempt is polled within the caller's deadline. No other
workflow is selected. A concurrent rerun rejection remains an error.

Settings-only repair reuses the failed run's SHA. It waits for an incremented
`run_attempt` and reads the jobs of that exact attempt. Successful HTTP acceptance
is insufficient: `success:true` requires a completed successful run and successful
execution of every affected job. Skipped/missing jobs, failed CI, a changed SHA,
and timeout cannot become success. Results include `runId`, `runAttempt`, `sha`,
`conclusion`, `runUrl`, and job/step evidence. A subset may fix the selected job
while another job keeps the overall run conclusion failed; that result remains
`success:false`.

### Observing active runs

`repair verify` waits up to ten minutes by default. The initial interval is
two seconds. Unchanged observations double the interval up to one minute
(or the caller's interval if longer). Changes to the attempt, run status,
update time, conclusion, job state or runner reset the delay. The CLI accepts
`--timeout` and `--interval` in seconds. The API and evidence file use
milliseconds. Identical concurrent calls to one verifier share an operation.
Concurrent observers sharing a REST client also share in-flight run reads.
No completed response is cached for a later pre-write check.

The response retains `runStatus`, `createdAt`, `startedAt`, `updatedAt` and
`runAttempt`. A timeout includes `acquisition` from that attempt's jobs.

| Value           | Evidence                                                                                        |
| --------------- | ----------------------------------------------------------------------------------------------- |
| `no-jobs-yet`   | A complete empty list                                                                           |
| `jobs-listed`   | Jobs exist without an observed active runner                                                    |
| `runner-active` | An in-progress job or runner assignment                                                         |
| `unavailable`   | Incomplete, inaccessible or unobserved inventory, including a zero-timeout run-only observation |

An unchanged queued run without runner evidence at the deadline reports
`reason: 'stalled-queue'` when inventory is available. A server pause beyond
the deadline reports `rate-limited`. The poller respects Retry-After, waits for
exhausted budgets to reset and spaces out reads when the budget is low.
No timeout dispatches or cancels work.

When the run ID is known, retain the returned `resume` object. Pass it to
`verifier.monitor(result.resume, { timeout: 600000 })` or save the entire
JSON result and run `gh-manager repair monitor result.json --json`. Monitoring
only reads GitHub. It checks the recorded run ID, workflow, SHA when known,
attempt boundary and any selected job names. Before job selection, a reference
tracks the overall run. A dispatch that returned no ID and could not be
uniquely attributed has no safe reference.

### Comparing selected job chains

```sh
gh-manager runs progress owner/project 123456 --job 'prepare / publish' --before-attempt 1 --after-attempt 2 --json
gh-manager repair verify evidence.json --dry-run --progress --json
node examples/compare-actions-attempts.js owner/project 123456 'prepare / publish'
```

`runs.progress(repo, runId, { jobNames, beforeAttempt, afterAttempt })`
defaults to the latest and preceding attempts. Repeat `--job` for multiple
exact names. Set `progress: true` in repair evidence or pass `--progress`.
Dry runs compare the caller's selected IDs to the current selection and
describe the planned operation. A real repair keeps the caller's original
job even if GitHub assigns a replacement ID. For renamed jobs, provide
`jobNames` in the same order as the affected jobs.

Each comparison contains `before` and `after`, job and numbered step
identifiers, caller repository, workflow path, SHA, branch, event and attempt.
Unique step names connect the two attempts even if numbering changes.
`recoveredSteps` requires explicit success. `remainingFailures` persisted,
`newFailures` appeared, and `unresolved` contains earlier failures now missing,
skipped or unfinished. Duplicate identities are ambiguous. Insufficient
evidence is unavailable. These states never imply a successful repair.

The workflow chain follows static job calls in pinned workflow files,
including local `./` and `$/` calls. Referenced workflows are reported
separately because siblings can appear in any order. Dynamic or inaccessible
calls may remain unresolved. The selected job's check supplies failure
annotations from the first 100 entries, flagged when possibly truncated.
Messages are limited to 1000 characters after credential and URL query
redaction. Raw details and full logs are excluded. Private repositories
need Actions read access, plus Contents for workflow resolution and Checks
for annotations. Interpreting provider-specific failures stays with the caller.

### Transient reads

Use `createRestClient({ token, readRetries: 1 })` to allow one extra read.
The range is 0 (default) to 3. GET and HEAD share a budget across transport
and decoding. Retryable conditions include recognized socket and timeout
codes, invalid JSON, HTTP 408, 429 and 5xx. Backoff starts at 250 ms and
doubles. Server delays over five seconds are surfaced to the caller.
The configured budget replaces the job service's default 5xx retry loop.
Pass `{ signal }` to `request`, `send` or `text` to cancel transport and backoff.
Writes, aborts and access denials never trigger transport replay.

Invalid JSON on a successful data read raises `GitHubApiError` with
`code: 'INVALID_JSON'` and the original HTTP status. Network errors expose
only allowlisted codes or `TRANSPORT_ERROR`. No response fragment or raw
cause is attached. HTTP 204, 205, empty mutation responses and explicitly
allowed 404s still return null.

### Job-list infrastructure recovery

`createRunManager({ rest, log }).jobs(repo, runId)` preserves its array result.
By default, both latest-view and `.jobs(repo, runId, { attempt })` reads retry transient HTTP
5xx failures twice (250 ms, then 500 ms). Mutations and authorization errors are
never automatically retried. Debug messages use the optional logger and are off
by default.

For a large run, supply a single budget to cover every page, retry wait,
check-run lookup, individual job and final run validation.

```js
const jobs = await runs.jobs(repo, runId, {
  attempt: 3,
  timeoutMs: 60000,
  signal: controller.signal,
  onProgress: (event) => console.error(JSON.stringify(event)),
});
```

An optional `deadline` is an absolute Unix timestamp in milliseconds. The
earlier limit wins. Omitting both limits keeps existing timing behavior.
The effective wait must fit a JavaScript timer (at most 2,147,483,647 ms).
Custom REST clients should honor the supplied signal to stop underlying I/O.
Discovery rejects promptly even if a custom client ignores it.

`onProgress` receives `request`, `page`, `retry` and `fallback` events.
The source identifies `jobs`, `check_runs`, `run` or an individual `job`.
Pages are one-based, with a cumulative count per inventory and a total when
available. Retries include the retry number, wait in milliseconds and a safe
reason. Events omit URLs, headers, job names, response bodies and raw errors.
Only the failed page is retried. If transient 5xx errors persist at 100 jobs
per page, discovery switches once to 25 for the rest of the list, keeping
the attempt endpoint or latest filter. For example, after 100 jobs, it
resumes at page 5 of size 25. The fallback event reports the new `perPage`
and page. Each size uses the same bounded retry policy and shares the
original deadline. Conflicting run or requested attempt IDs and duplicate
jobs are rejected.

Treat `JobsUnavailableError` as unknown, including `job-discovery-timeout`,
`job-discovery-cancelled` and `incomplete-job-inventory`. Counts in progress
events cannot establish that there are no failed jobs. Discovery rejects
duplicate IDs, changing totals and truncated pages. When GitHub reports a
total, recovery must match it and include previously seen IDs. Without a
total, recovery discards partial pages and relies on independently validated
check runs.

If the job list remains unavailable, discovery reads all source commit check-runs
with `filter=all`, selects the run's check suite, and validates each Actions URL
and individual job response against the exact repository, run ID, SHA and attempt.
Pagination must be complete. Another run on the same SHA cannot supply evidence.
Historical identities are resolved by job name and highest validated attempt;
duplicate names within an attempt are ambiguous and stop recovery. The run is
read again to detect an attempt changing during discovery. Earlier jobs carried
forward by partial reruns keep their original `run_attempt`.

Recovered jobs retain raw `run_id`, `run_attempt`, `head_sha`, status and URLs,
plus `discovery: { source: 'check-runs', checkRunId, runAttempt }`. Individual job
log matches carry `source: 'job-log'`, `jobAttempt` and `sha`. No run-attempt ZIP
is used as a substitute for the selected job's current log. In particular, a
successful historical log cannot establish that a newer attempt passed.

Incomplete or unreadable fallback evidence throws the exported
`JobsUnavailableError`, whose `.evidence` includes
`status: 'infrastructure-unavailable'`, `reason`, `runUrl`, `runAttempt`, `sha`
and `nextAction`. `repair verify` returns those fields with `success:false` and
exit code 6; log discovery returns the unavailable evidence and bulk scans keep
it in their error reports. Missing jobs never imply healthy CI. An outage never
changes selected job retries into a run-wide retry. Doctor also requests only
causal job reruns after verified setting repairs.

The [read-only job discovery example](../examples/discover-actions-jobs.js)
prints these fields. Private repositories require Actions read permission and
Checks read permission for the fallback; inaccessible evidence stays unavailable.

```sh
node examples/discover-actions-jobs.js owner/project 123456 3
node --test --test-timeout=30000 tests/job-recovery.test.js tests/repair-verification.test.js tests/repair-cli.test.js tests/doctor.test.js
```

For changed workflow code, add a verified workflow change and an explicit new
revision:

```js
const request = {
  repo: 'owner/project',
  workflow: 'release.yml',
  runId: 123456,
  jobIds: [987654],
  changes: [change, { kind: 'workflow', changed: true, verified: true }],
  revision: { ref: 'main', sha: '0123456789012345678901234567890123456789' },
  timeout: 600000,
};
const result = await createRepairVerifier({ rest }).verify(request);
```

The ref must resolve to that full SHA and differ from the old run. The verifier
reads workflow code at the new SHA, checks dispatch support, and dispatches once.
It uses the dispatch response's run ID when available; older 204 responses use a
before/after inventory restricted to new run IDs at the expected SHA. Concurrent
ambiguous runs remain unverified. A moving ref that produces another SHA fails
verification. There is no fallback to rerunning old code. See
[workflow dispatch](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event)
and [rerun APIs](https://docs.github.com/en/rest/actions/workflow-runs#re-run-failed-jobs-from-a-workflow-run).

For push-only workflows, the caller can start the new revision after settings
verification (for example by merging its code PR), then supply `newRunId` to
monitor that run without dispatching. It must match the workflow and updated SHA.
Use `jobNames` if the new code renamed affected jobs. Without a dispatch trigger
or caller-started run, the result is an explicit code prerequisite. Library polling
budgets are milliseconds (`timeout:0` performs one observation); CLI `--timeout`
is seconds. HTTP request duration is governed by the supplied REST transport.

Caller-supplied `requiredPermissions` are checked against the named job in the
workflow at the tested SHA. Missing `id-token: write`, for example, returns
`status:'prerequisite'` and identifies the workflow/job/permission to change through
a code PR. Repository-wide default workflow permissions are never broadened.
Registry policy and actual OIDC exchange/publication verification stay with the
caller; successful GitHub CI alone does not establish package installability.

The CLI reads the same input object from a JSON file:

```sh
gh-manager repair verify ./repair-evidence.json --timeout 600 --json
gh-manager repair verify ./repair-evidence.json --dry-run --json
```

Success, skipped and dry-run commands exit 0; callers must inspect `status` to
distinguish them. Failed, timed out, unverified or prerequisite results exit 6.
API errors remain nonzero. The JSON file must represent actual verified changes;
it is evidence supplied by the caller, not an instruction to repair settings.
`--verbose` enables request-path and orchestration tracing without dumping tokens.

## Obsolete secrets

Repair verification never deletes secrets. Invoke generic `secret.cleanup` only
**after the caller has verified actual OIDC publication and workflow consumers**,
using explicit names, a reason, and a `verify` callback. A callback returning false
retains the secrets. Organization cleanup additionally audits every selected
repository; all/private visibility requires a provably complete organization
inventory. Remaining references, inherited/dynamic consumers, unreadable files,
or incomplete repository visibility retain the shared secret. The audit does not
prove external credential revocation; that remains a caller responsibility.

## Requirement and regression inventory

| Issue #29 requirement                                       | Implementation                               | Verification                                                                                |
| ----------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Caller-named CRUD at all scopes                             | `createVariableManager`, `variable` CLI      | `variables.test.js`, `variables-cli.test.js`                                                |
| Effective precedence, equal-state no-op, selected grants    | `effective`, `ensure`                        | Scope/override, unchanged-write-count and grant-preservation cases                          |
| Permission/not-found/unavailable/immutable/mismatch/dry-run | Verified REST variable API                   | 401/403/404/409/422, inaccessible inventory and ignored-write cases                         |
| Only verified relevant CI, bounded final evidence           | `createRepairVerifier`, `repair verify`      | `repair-verification.test.js`, `repair-cli.test.js`                                         |
| Updated workflow SHA                                        | Dispatch or monitor caller-started run       | `repair-revision.test.js`: new SHA, stale ref, wrong SHA, 204 response and missing dispatch |
| Minimum changes                                             | No-op skip, explicit workflow/job evidence   | No POST on no-op, unrelated workflow refusal, subset job rerun                              |
| Job permission as a code prerequisite                       | Caller-driven permission inspection          | Missing job `id-token` case, no default-permission writes                                   |
| Safe caller-directed cleanup                                | Existing callback plus complete shared audit | `shared-secret-cleanup.test.js`, existing callback refusal tests                            |
| No registry policy/long-lived credentials                   | Generic APIs and external caller boundary    | No registry login/dependency or token acquisition added                                     |

The two downstream issues linked in #29 are consumer context. They request changes
in their own repositories; no required child issue is part of this PR. The initial
regressions failed because both public factories were absent. Focused reproduction:

```sh
node --test tests/variables.test.js tests/variables-cli.test.js tests/repair-verification.test.js tests/repair-revision.test.js tests/repair-cli.test.js tests/shared-secret-cleanup.test.js
```
