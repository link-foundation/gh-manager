import { readFile } from 'node:fs/promises';
import { CliError, EXIT_CODES } from '../exit-codes.js';
import { printDiagnostics } from '../security/diagnostics.js';
import { printSecurity } from './security.js';
import { createDoctor } from '../doctor/manager.js';
import { isScopedDocument } from '../protection/scoped.js';
import { printJson } from './targets.js';

/** Read the reviewed scoped ruleset document passed with --from. */
async function readPolicy(path) {
  if (!path) {
    return undefined;
  }
  let document;
  try {
    document = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    throw new CliError(
      `Cannot read protection policy: ${error.message}`,
      EXIT_CODES.USAGE
    );
  }
  if (!isScopedDocument(document)) {
    throw new CliError(
      'Doctor --from expects a reviewed ruleset document with conditions.ref_name.',
      EXIT_CODES.USAGE
    );
  }
  return document;
}

function evidenceLine(evidence) {
  const where = evidence.file ?? evidence.runUrl ?? evidence.sha;
  return `${where}${evidence.line === undefined ? '' : `:${evidence.line}`}: ${evidence.text}`;
}

async function diagnose(context) {
  const { flags, targets } = context;
  if (targets.length > 1 || (flags.users?.length ?? 0) > 1) {
    throw new CliError(
      'Select one repository, --org, or --user.',
      EXIT_CODES.USAGE
    );
  }
  const policy = await readPolicy(flags.from);
  if (!policy && (flags.branch || flags.ruleset !== undefined)) {
    throw new CliError(
      '--branch and --ruleset need --from <reviewed ruleset>.',
      EXIT_CODES.USAGE
    );
  }
  const doctor = createDoctor({
    rest: context.rest,
    log: context.log,
    getSession: context.getSession,
    security: (repo) => context.security(repo),
  });
  const result = await doctor.scan(
    { repo: targets[0], org: flags.org, user: flags.users?.[0] },
    {
      actionsSecrets: Boolean(flags.actionsSecrets),
      fix: Boolean(flags.fix),
      dryRun: Boolean(flags.dryRun),
      rerun: flags.rerun !== false,
      policy,
      branch: flags.branch,
      rulesetId: flags.ruleset,
      confirm: (plan) =>
        context.confirm(
          `${JSON.stringify(plan, null, 2)}\nApply these ${plan.length} verified settings repairs${flags.rerun === false ? '' : ' and rerun affected failed workflows'}?`
        ),
    }
  );
  if (flags.json) {
    printJson(context, result);
  } else {
    printReport(context, result);
  }
  return result.exitCode;
}
export const doctorDomain = {
  name: 'doctor',
  summary: 'Diagnose CI repository settings from workflows and failing logs',
  defaultVerb: 'scan',
  usage: [
    'gh-manager doctor <owner>/<repo> [--actions-secrets] [--fix --yes] [--no-rerun] [--dry-run] [--json]',
    'gh-manager doctor --user <login>',
    'gh-manager doctor --org <organization> [--fix --yes]',
    'gh-manager doctor <owner>/<repo> --from .github/main-ruleset.json [--branch main] [--ruleset <id>] [--fix --yes]',
    '',
    '--actions-secrets checks failed secret guards and audit coverage using read-only metadata.',
    '--from compares a reviewed scoped ruleset with the effective repository, organization and classic rules on the branch;',
    'missing or mis-bound required checks become findings and --fix repairs the existing ruleset without widening its scope.',
    'Ruleset repairs never rerun workflows.',
  ],
  verbs: {
    scan: {
      summary: 'Report settings required by CI and optionally repair them',
      run: diagnose,
    },
  },
};

function printReport(context, result) {
  for (const entry of result.repositories) {
    context.log.info(entry.repository);
    if (entry.advanced) {
      printSecurity(context.log, entry);
    }
    printDiagnostics(context.log, entry);
    printFindings(context, entry);
    printSecrets(context, entry);
    for (const warning of entry.branchRules?.warnings ?? []) {
      context.log.warn(`  ${warning}`);
    }
    for (const error of entry.errors) {
      context.log.error(`  ${error.error ?? error.reason}`);
    }
    for (const run of entry.reruns) {
      context.log.info(`  Run ${run.runId}: ${run.status}`);
    }
  }
  context.log.info(
    `${result.unresolvedFindings} unresolved finding(s), ${result.scanErrors} scan error(s).${result.dryRun ? ' Dry run: nothing was changed.' : ''}`
  );
}

function printFindings(context, entry) {
  for (const finding of entry.findings) {
    context.log.info(
      `  ${finding.setting}${finding.context ? ` ${finding.context}` : ''}: ${finding.current} -> ${finding.required}; ${finding.resolved ? 'fixed and verified' : finding.fixable ? 'fix available' : 'manual action required'}${finding.reason ? `; ${finding.reason}` : ''}${finding.error ? `; ${finding.error}` : ''}`
    );
    for (const evidence of finding.evidence) {
      context.log.info(`    ${evidenceLine(evidence)}`);
    }
  }
}

function printSecrets(context, entry) {
  for (const item of entry.actionsSecrets ?? []) {
    context.log.info(`  ${item.workflow}:${item.line} ${item.name}`);
    if (item.scopes) {
      context.log.info(
        Object.entries(item.scopes)
          .map(([scope, state]) => `    ${scope} ${state}`)
          .join('')
      );
    }
    for (const run of [item.defaultRun, item.pullRequest].filter(Boolean)) {
      context.log.info(
        `    ${run.event} ${run.branch} ${run.job} — ${run.coverage} ${run.jobUrl} ${run.commitUrl}`
      );
      if (run.jobCondition) {
        context.log.info(`      Job condition ${run.jobCondition}`);
      }
      for (const step of [run.inventory, run.guard, run.audit].filter(
        Boolean
      )) {
        context.log.info(
          `      ${step.number}. ${step.name} — ${step.conclusion}${step.condition ? ` if ${step.condition}` : ''}`
        );
      }
    }
    if (item.tip) {
      context.log.info(
        `    Branch tip ${item.tip.commitUrl} (${item.tip.checkRuns ?? 'unknown'} checks)`
      );
    }
  }
}
