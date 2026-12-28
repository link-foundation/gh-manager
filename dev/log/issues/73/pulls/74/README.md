# Issue 73 and PR 74

The baseline is fca0a8a, following Dependabot merges 59–65. The issue and its only comment are preserved here. GitHub listed no required sub-issues, inline reviews, submitted reviews or conversation comments at intake.

## Reproduction and scope

The numbered gzip files preserve the original GitHub logs. Line numbers refer to decompressed text. The Checks run was still queued on macOS, so its six completed failing job logs are stored by job ID.

| Requirement | Evidence, options and implementation | Verification |
| --- | --- | --- |
| Investigate every merged change | [Workflows](https://github.com/link-foundation/gh-manager/actions/runs/52312046974) line 870 rejects the new zizmor action against the old compatibility map. The action ships a frozen version list. Read its [latest lock](https://github.com/zizmorcore/zizmor-action/blob/v0.9.2/support/locks/zizmor-latest.txt) and match both passes, the offline policy and local reproduction command. | Run `node scripts/check-ci-workflows.mjs` at the baseline and again here. The original error becomes a pass. The CI policy tests also refuse unsupported pairs. |
| Repair runtime failures | [Checks](https://github.com/link-foundation/gh-manager/actions/runs/52312153353), Node job 161804645508 lines 2324 and 2528, and Deno job 161804645328 lines 2055 and 2222. The tests still assumed outdated Node types and zizmor. Remove the three stale compatibility exceptions and check both production and development tools against the registry. | `node --test tests/tool-freshness.test.js tests/workflows-lint.test.js` reproduces both failures at fca0a8a. Both pass after the change. The mock still detects unknown version drift and invalid responses. |
| Repair preview install | [Example app](https://github.com/link-foundation/gh-manager/actions/runs/52312152664) lines 2315–2344. Node 24.14.1 is below several tool floors. npm 11.11.0 rejects the linked adapter. In the baseline example directory run `npx --yes npm@11.11.0 ci --ignore-scripts --dry-run --no-audit`. The same lock works with 11.21.3 and 12.2.3. | Select Node and npm before installation. Use the audited root lock for both browser packages and match the Playwright image to it. tests/universal-app.test.js and tests/workflow-reliability.test.js guard install order, lock use, image digest agreement and version. |
| Update JS, TS, Shell, tools and locks | [npm.tsv](npm.tsv) lists the union of all registry packages in the three locks before and after, including nested and platform packages. Empty cells mean absent. The last column gives actual parent ranges excluding latest. Keep those API contracts until their owners migrate. The local temp adapter has no dependencies. Shell tools and Actions are below. | Rebuild the table with `python experiments/issue73.py` after installing the root dependencies. The two passes use npm registry latest metadata and semver range checks. npm-check-updates, npm update and clean installs covered all three roots. Deno manual mode still has an empty v5 lock. No independent native project, Dockerfile or additional package lock is tracked. |
| Remove redundant workarounds, preserve behavior and security | Remove the second browser install, obsolete install decisions, unused root overrides and redundant release-time CLI upgrade. npm 12 runs before dependency installation. unzip-stream 0.4 removes a legacy Buffer dependency tree. Keep explicit archive CRC and destination checks and the tested temp adapter. | The desktop and artifact probes pass with pending deprecations treated as errors. audit1.json, audit2.json and audit3.json cover root, app and SDK respectively, each with zero advisories. The duplication baseline refresh covers reviewed workflow setup and version fingerprints. Thresholds remain unchanged. |
| Update Actions and maintain coverage | Check release tags and SHA references across all workflow and composite files, including both cache operations and all CodeQL entry points. Keep the weekly Dependabot jobs, including the private adapter directory. Renovate is an alternative if grouping becomes necessary. | The first PR run found actionlint 1.7.12 missing GitHub's [Xcode 27 label](https://github.com/actions/runner-images/issues/15397), actionlint.log.gz line 183. Declare the missing Xcode and Ubuntu labels in actionlint.yaml. Local actionlint passes with the existing concurrency policy. |
| Verify release and report upstream | Keep the changeset major because the supported Node floor changes. Keep publication and native signing behind existing triggers. The PR links the upstream reports and tracks hosted results. | Local Node, Bun and Deno suites passed. See the PR for the latest counts. Use the existing Bun CI command because the intentional SIGTERM escalation fixture takes about six seconds. ESLint, formatting, duplication, npm pack, Vite build, Linux ARM64 Electron packaging and generation and sync of both native projects passed. Platform builds require the corresponding hosted toolchains. Only a subsequent main run can establish post-merge status. |

## Action and tool registry snapshot, 2026-12-28

GitHub Releases or the project's release tags supplied the action versions. Already pinned commit hashes were resolved against the release tags. Docker Hub supplied BuildKit, MCR supplied the Playwright index digest and PyPI supplied the lint tools. npm and project releases supplied the other tools.

| Component | Baseline | Latest stable selected |
| --- | --- | --- |
| actions/cache restore and save | 6.1.0 | 6.1.0 |
| actions/checkout | v7 | 7.0.1 |
| actions/configure-pages | v6 | 6.0.0 |
| actions/dependency-review-action | v5 | 5.0.1 |
| actions/setup-java | v6 | 6.3.0 |
| actions/setup-node | v7 | 7.2.0 |
| android-actions/setup-android | 4.0.4 | 4.0.4 |
| denoland/setup-deno | 2.0.5 | 2.0.5 |
| docker/build-push-action | v7 | 7.4.0 |
| docker/login-action | v4 | 4.8.0 |
| docker/metadata-action | v6 | 6.2.0 |
| docker/setup-buildx-action | v4 | 4.4.1 |
| github/codeql-action init, autobuild and analyze | v4 | 4.39.7 |
| oven-sh/setup-bun | 2.2.0 | 2.2.0 |
| peter-evans/create-pull-request | 8.1.4 | 8.1.4 |
| zizmorcore/zizmor-action | 0.9.2 | 0.9.2 |
| zizmor | 1.30.1 | 1.33.1 |
| rhysd/actionlint | 1.7.12 | 1.7.12 |
| moby/buildkit | buildx-stable-1 | 0.35.2 |
| Playwright noble image and preview npm package | 1.59.1 | 1.66.1 |
| Preview browser-commander | 0.8.1 | 0.37.2 |
| Node.js | 24.x | 26.15.1, Node 27 is alpha. The SDK JavaScript action uses GitHub's node24 action runtime. |
| npm | 11 | 12.2.3 |
| Bun | 1.x | 1.5.0 |
| Deno | 2.x | 2.9.10 |
| Temurin Java | 21 | 27, supported by the generated Gradle 9.8.2 wrapper |
| Xcode | macOS 15 default | Xcode 27 runner |
| [GitHub runner images](https://github.com/actions/runner-images) | Ubuntu 24.04 (x64 and ARM), macOS 15 Intel, Windows 2025 | Ubuntu 26.04 (x64 and ARM), macOS 26 Intel, Windows 2025 |
| shellcheck-py | 0.11.0.1 | 0.12.0.1 |
| Secretlint | 15.4.0 | 15.5.0 |
| Lychee | 0.24.2 | 0.25.0 |
| GitHub CLI for preview | 2.103.3 | 2.108.0 |

## Migration notes

- [React 19](https://react.dev/blog/2024/04/25/react-19-upgrade-guide) uses the existing createRoot entry point. [Vite 7](https://v7.vite.dev/guide/migration), [Vite 8](https://vite.dev/guide/migration) and [plugin-react 5 and 6](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react/CHANGELOG.md) support the existing plugin defaults. Rolldown and Oxc replace the Babel and esbuild transform dependencies. The relative and Pages asset bases remain intact.
- [Capacitor 8](https://capacitorjs.com/docs/updating/8-0) and [9](https://capacitorjs.com/docs/updating/9-0) generate current native templates. Verified Android target 37 and the Swift package sync. [Electron 44 and 45](https://www.electronjs.org/docs/latest/breaking-changes) removed APIs the isolated BrowserWindow and preload do not use.
- [glob 15](https://github.com/isaacs/node-glob/releases/tag/v15.0.0) retains iteration. [glob-parent 7](https://github.com/gulpjs/glob-parent/releases/tag/v7.0.0) dropped Windows separator conversion. Normalize before discovery and exercise both spellings in the archive probe.
- [npm 12](https://github.com/npm/cli/blob/latest/CHANGELOG.md) blocks unapproved lifecycle scripts. The audited policy and archive size validator support the new install and pack behavior. [Node releases](https://nodejs.org/dist/index.json) and the browser-commander engine requirement determine the tested runtime and consumer floor.
- [Dependency guide](https://github.com/link-assistant/hive-mind/blob/main/docs/DEPENDENCY-UPDATE-BEST-PRACTICES.md) informed the audit and exception inventory. The [Gradle compatibility matrix](https://docs.gradle.org/9.8.2/userguide/compatibility.html) covers Java 27.

## Follow-up verification

- ShellCheck 0.12.0.1 reported SC2337 on all three response classifiers in scripts/check-dependency-graph.sh. A short-circuiting grep can close its pipe before printf finishes, making pipefail discard a match. In tests/dependency-graph.test.js the bounded 256 KiB fixture returned unavailable before the fix and disabled after switching to here strings. All five classification tests and the repository-wide ShellCheck pass.
- Run both zizmor 1.33.1 audits from workflows.yml. The new npm action now rejects line breaks before adding a native path to GITHUB_PATH. The reusable npm audit follows the existing local-action syntax exception until [actionlint supports the alternate syntax](https://github.com/rhysd/actionlint/issues/711). Both online audits passed. The workflow regression test checks the parsed Bash heredoc. Running the composite with the bundled npm selected 12.2.3.
- Run npm ci --dry-run without --ignore-scripts to see implicit node-gyp hooks. The explicit better-sqlite3 denial is necessary even though its lock entry lacks hasInstallScript. The install check is clean with the denial. The browser and SQLite smoke test passed with locally cached Chromium headless shell revision 1255 via CHROMIUM_PATH. Hosted tests use the runner's Google Chrome.
- The scheduled freshness check now scans all three locks and composite actions. It found no direct version drift. Live deprecation checks queried 224 root, 122 SDK and 347 example versions with zero deprecations or lookup failures. Secretlint scanned 756 tracked regular files, including decompressed evidence.
- Use semver 7.8.6 for CLI version ordering and the dependency table. The existing comparator sorted numeric prerelease identifiers lexically. The new test covers rc.10 versus rc.2 and confirms setup leaves an already current CLI untouched.
- The npm 12.2.3 `npm outdated --all --json` check exposed one additional eligible update. xml2js accepted sax 2, but npm shared sax 1.8.1 with builder-util-runtime while elementtree used 1.1.4. The [upgrade guide](https://github.com/isaacs/sax-js/blob/v2.0.1/UPGRADING.md) confirms continued support for the callbacks all three use. The updated desktop check failed against the previous lock because duplicate attributes went undetected. It passes on 2.0.1, as do app packaging and Capacitor sync. See [electron-builder](https://github.com/electron-userland/electron-builder/issues/10844) and [native-run](https://github.com/ionic-team/native-run/issues/416). Across the three installed Linux ARM64 trees, no current version now differs from npm's wanted version. The lock inventory includes optional platform packages as well and records 174 names with at least one constrained older copy.
