/**
 * The `security` domain: a repository's "Code security and analysis" toggles.
 *
 * The dependency graph is why this domain exists. A repository whose graph is
 * off fails `actions/dependency-review` with "Dependency review is not
 * supported on this repository", and GitHub offers no endpoint to turn it on —
 * only the settings page. The neighbouring toggles do have endpoints, so each
 * verb takes the shortest honest route: the API where one exists, the browser
 * where it does not, and a re-read either way before reporting success.
 */

import { CliError, EXIT_CODES, exitCodeForError } from '../exit-codes.js';
import { repoSlug, resolveRepoTargets } from '../github/repo.js';
import { repoPath } from '../github/rest.js';
import { retryResolvedJobs } from '../doctor/repair.js';
import { logRequirements } from '../doctor/logs.js';
import { isWorkflowFile } from '../doctor/workflows.js';
import { inspectRepository } from '../doctor/inspect.js';
import { createRepoManager } from '../github/repos.js';
import { createRunManager } from '../github/runs.js';
import { printDiagnostics } from '../security/diagnostics.js';
import { advanced } from '../security/advanced.js';
import {
  SECURITY_FEATURES,
  findSecurityFeature,
} from '../security/features.js';
import { applyAll, confirmPlan, printJson, reportDryRun } from './targets.js';

/**
 * Read which state the command line asks for.
 * @param {Object} context - Run context
 * @param {Object} feature - Feature definition
 * @returns {boolean} True for `--enable`, false for `--disable`
 */
function wantedState(context, feature) {
  const enable = Boolean(context.flags.enable);
  const disable = Boolean(context.flags.disable);

  if (enable === disable) {
    throw new CliError(
      `Say which way to set "${feature.label}": \`gh-manager security ${feature.id} <owner>/<repo> --enable\` or \`--disable\`.`,
      EXIT_CODES.USAGE
    );
  }

  return enable;
}

/**
 * Describe where a reading came from, for the status listing.
 * @param {string} source - 'api', 'page', or 'none'
 * @returns {string} Human readable suffix
 */
function describeSource(source) {
  if (source === 'api') {
    return '';
  }

  return source === 'page'
    ? '  (read from the settings page)'
    : '  (neither the API nor the page could report it)';
}

/**
 * Report the state of every feature of every named repository.
 * @param {Object} context - Run context
 * @returns {Promise<number>} Exit code
 */
function details(feature) {
  const probe = feature.probe
    ? `  GET ${feature.probe} HTTP ${feature.httpStatus} ${
        feature.probeReason ?? ''
      }`
    : '';
  const pause =
    typeof feature.paused === 'boolean' ? `  paused=${feature.paused}` : '';
  const condition =
    feature.condition && feature.condition !== feature.state
      ? `  ${feature.condition}`
      : '';
  return (
    probe + pause + condition + (feature.warning ? `  ${feature.warning}` : '')
  );
}

export function printSecurity(log, entry) {
  const width = Math.max(
    ...SECURITY_FEATURES.map((feature) => feature.id.length)
  );
  const reasons = new Set();
  for (const feature of entry.features ?? entry.advanced.settings) {
    const suffix =
      feature.differsFromDefault === true
        ? `  (differs from default: ${feature.defaultState})`
        : feature.defaultState === 'unknown'
          ? '  (default unknown)'
          : '';
    log.info(
      `  ${feature.id.padEnd(width)}  ${feature.state}${suffix}${describeSource(
        feature.source
      )}${details(feature)}`
    );
    if (feature.command) {
      log.info(`  ${feature.command}`);
    }
    if (feature.reason || feature.error) {
      reasons.add(feature.error ?? feature.reason);
    }
  }
  for (const reason of reasons) {
    log.warn(reason);
  }
  for (const warning of entry.advanced?.warnings ?? []) {
    log.warn(`  ${warning}`);
  }
}

async function readReport(context, repo, feature, preset, apply) {
  const gateway = context.security(repo);
  const repository = repoSlug(repo);
  if (feature) {
    const { apiOnly, prmProfile } = context.flags;
    const row = await gateway.readStatus(feature, {
      apiOnly: apiOnly || (Boolean(feature.read) && !prmProfile),
      focused: true,
    });
    if (row.state === 'disabled' && !row.locked && row.source === 'page') {
      row.command = `gh-manager security ${feature.id} ${repository} --enable`;
    }
    return { repository, features: [row] };
  }
  const metadata = await context.rest.send(repoPath(repo));
  if (preset) {
    if (!metadata.ok) {
      throw new CliError(
        `Cannot verify repository applicability, HTTP ${metadata.status}`
      );
    }
    const entry = {
      repository,
      advanced: await advanced(gateway, metadata.body, { apply }),
    };
    if (apply && context.flags.rerun) {
      try {
        await retryAdvanced(context, repo, entry, metadata.body.default_branch);
      } catch (error) {
        entry.errors = [{ error: error.message }];
      }
    }
    return entry;
  }
  const features = await gateway.readAll(metadata);
  const entry = {
    repository,
    features,
    advanced: await advanced(gateway, metadata.body ?? {}, { features }),
  };
  if (metadata.body?.default_branch) {
    await addDiagnostics(context, repo, metadata.body, entry);
  }
  return entry;
}

export async function status(context, preset = false) {
  const repos = resolveRepoTargets(context);
  const { flags } = context;
  const { feature, apply } = await planSecurity(context, preset, repos);
  const report = [];
  let code = EXIT_CODES.SUCCESS;
  for (const repo of repos) {
    try {
      const entry = await readReport(context, repo, feature, preset, apply);
      report.push(entry);
      if (apply && (!entry.advanced.ready || entry.errors?.length)) {
        code = EXIT_CODES.FAILURE;
      }
    } catch (error) {
      code = exitCodeForError(error);
      context.log.error(`${repoSlug(repo)} ${error.message}`);
    }
  }
  if (flags.json) {
    printJson(context, report);
  } else {
    for (const entry of report) {
      context.log.info(entry.repository);
      printSecurity(context.log, entry);
      printDiagnostics(context.log, entry);
      printRetries(context.log, entry);
    }
  }
  return code;
}

/**
 * Turn one feature on or off for every named repository.
 * @param {Object} context - Run context
 * @param {Object} feature - Feature definition
 * @returns {Promise<number>} Exit code
 */
async function setFeature(context, feature) {
  const enabled = wantedState(context, feature);
  const repos = resolveRepoTargets(context);
  const action = enabled ? 'Enabling' : 'Disabling';

  await confirmPlan(context, {
    title: `${action} "${feature.label}" on ${repos.length} repository(ies):`,
    items: repos.map(repoSlug),
    // Security settings are asked about however the repository was named:
    // turning one off removes a protection, and turning one on can start
    // alerting a whole organization.
    always: true,
  });

  if (
    reportDryRun(
      context,
      repos.map((repo) => ({
        target: repoSlug(repo),
        dryRun: true,
        feature: feature.id,
        state: enabled ? 'enabled' : 'disabled',
      }))
    )
  ) {
    return EXIT_CODES.SUCCESS;
  }

  return applyAll(context, {
    items: repos,
    label: repoSlug,
    run: (repo) => context.security(repo).setFeature({ feature, enabled }),
    describe: (repo, result) =>
      result.reconciled
        ? `${repoSlug(repo)}: "${feature.label}" confirmed ${result.state} through the ${result.verifiedBy} after a click timeout. Change attribution is unknown.`
        : result.changed
          ? `${repoSlug(repo)}: "${feature.label}" is now ${result.state}, set through the ${result.changedBy} and verified through the ${result.verifiedBy}.`
          : `${repoSlug(repo)}: "${feature.label}" was already ${result.state}.`,
  });
}

/**
 * Build the verb that flips one feature.
 * @param {Object} feature - Feature definition
 * @returns {{summary: string, run: Function}} Verb definition
 */
function featureVerb(feature) {
  return {
    summary: `${feature.label}: ${feature.summary} (--enable or --disable)`,
    run: (context) => setFeature(context, feature),
  };
}

/** The `security` command domain. */
export const securityDomain = {
  name: 'security',
  summary: "Read and set a repository's code security settings",
  usage: [
    'gh-manager security status <owner>/<repo> [--feature <id> [--api-only]] [--json] [--prm-profile <directory>]',
    'gh-manager security advanced <owner>/<repo> [--enable --yes] [--rerun] [--dry-run] [--json]',
    'gh-manager security dependency-graph <owner>/<repo> --enable',
    'gh-manager security vulnerability-alerts <owner>/<repo> --enable --yes',
    'gh-manager security secret-scanning <owner>/<repo> --disable',
    '',
    'Targets are repositories, named as <owner>/<repo>, or as <repo> together',
    'with --org or --account. Every change asks for confirmation unless --yes',
    'is given, and is reported only after a read confirmed it.',
  ],
  verbs: {
    'page-setting': {
      summary: 'Set an additional page-only toggle by --name <exact heading>',
      run: (context) => {
        const label = context.flags.name?.trim();
        if (!label) {
          throw new CliError(
            'Supply --name with the exact security setting heading.',
            EXIT_CODES.USAGE
          );
        }
        const heading = label.toLowerCase().replace(/\s+/g, ' ');
        const known = SECURITY_FEATURES.find((feature) =>
          feature.headings.includes(heading)
        );
        return setFeature(
          context,
          known ?? {
            id: `page-${encodeURIComponent(heading)}`,
            label,
            headings: [heading],
            read: null,
            write: null,
          }
        );
      },
    },
    advanced: {
      summary: 'Preview or enable the five dependency and reporting settings',
      run: (context) => status(context, true),
    },
    status: {
      summary: 'Show every code security setting of a repository',
      run: status,
    },
    ...Object.fromEntries(
      SECURITY_FEATURES.map((feature) => [feature.id, featureVerb(feature)])
    ),
  },
};

async function addDiagnostics(context, repo, snapshot, entry) {
  const { rest, log } = context;
  const result = await inspectRepository(repo, {
    rest,
    log,
    snapshot,
    baseline: entry.advanced,
    repos: createRepoManager({ rest, log }),
    runs: createRunManager({ rest, log }),
    gateway: () => context.security(repo),
  });
  entry.diagnostics = result.diagnostics;
  entry.errors = result.errors;
}

function printRetries(log, entry) {
  for (const retry of entry.reruns ?? []) {
    log.info(`Run ${retry.runId} ${retry.job ?? ''} ${retry.status}`);
  }
  for (const issue of entry.errors ?? []) {
    log.warn(issue.error ?? issue.reason);
  }
}

async function retryAdvanced({ rest, log }, repo, entry, branch) {
  const changed = entry.advanced.settings.filter(
    (row) => row.result?.changed && row.condition === 'enabled'
  );
  entry.reruns = [];
  entry.errors = [];
  if (!changed.length) {
    return;
  }
  const runs = createRunManager({ rest, log });
  const failures = await runs.failuresForRepository(repo, {
    branch,
    includeWorkflow: isWorkflowFile,
  });
  const requirements = failures.flatMap(logRequirements);
  entry.errors = failures
    .filter((item) => item.status === 'unknown')
    .map(({ runId, reason }) => ({ runId, reason }));
  const findings = changed.map((row) => ({
    result: row.result,
    resolved: true,
    evidence: requirements
      .filter((item) => item.setting === row.id)
      .map((item) => item.evidence),
  }));
  await retryResolvedJobs({ ...entry, findings }, { runs, rest });
}

async function planSecurity(context, preset, repos) {
  const { flags } = context;
  const feature = flags.feature ? findSecurityFeature(flags.feature) : null;
  if (preset && (flags.disable || feature)) {
    throw new CliError(
      'Use security advanced with no switches to preview or --enable to apply.',
      EXIT_CODES.USAGE
    );
  }
  const apply = preset && flags.enable && !flags.dryRun;
  if (apply) {
    await confirmPlan(context, {
      title: flags.rerun
        ? 'Enable the five settings and retry affected failed jobs'
        : 'Enable the five advanced security settings',
      items: repos.map(repoSlug),
      always: true,
    });
  }
  return { feature, apply };
}
