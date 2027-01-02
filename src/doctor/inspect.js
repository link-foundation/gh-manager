import { CliError } from '../exit-codes.js';
import { repositoryTarget } from '../github/discovery.js';
import { repoPath } from '../github/rest.js';
import { repoSlug } from '../github/repo.js';
import { findSecurityFeature } from '../security/features.js';
import { advanced as readAdvanced } from '../security/advanced.js';
import { createPagesManager } from '../pages/manager.js';
import { diagnostics } from '../security/diagnostics.js';
import {
  isWorkflowFile,
  workflowRequirements,
  wrapperRequirements,
} from './workflows.js';
import { correlateSecrets } from './actions-secrets.js';
import { logRequirements } from './logs.js';

function combine(requirements) {
  const findings = new Map();
  for (const { setting, required, evidence } of requirements) {
    const key = `${setting}:${required}`;
    if (!findings.has(key)) {
      findings.set(key, { setting, required, evidence: [] });
    }
    findings.get(key).evidence.push(evidence);
  }
  return [...findings.values()];
}

async function readFinding({ finding, advanced, readPages, settings }) {
  if (finding.setting === 'pages') {
    const state = await readPages();
    finding.current = state.build_type;
    finding.fixable = true;
  } else if (finding.setting === 'code-scanning') {
    finding.current = 'not-enabled';
    finding.fixable = !advanced;
    if (!advanced) {
      finding.setting = 'code-scanning-default-setup';
      const status = await settings.readFeature(
        findSecurityFeature(finding.setting)
      );
      finding.current = status.state;
      finding.fixable = status.state !== 'unknown' && !status.locked;
      finding.reason = status.reason;
    } else {
      finding.reason =
        'Advanced scanning is present. Check Code Security entitlement, Actions permissions, and the workflow; enabling default setup would block advanced uploads.';
    }
  } else {
    const status = await settings.readFeature(
      findSecurityFeature(finding.setting)
    );
    finding.current = status.state;
    finding.fixable = status.state !== 'unknown' && !status.locked;
    if (!finding.fixable) {
      finding.reason =
        status.reason ??
        (status.locked ? 'organization-policy' : 'unknown-state');
    }
  }
}

// Share one configuration snapshot across deployment and prerequisite checks.
function pagesReader(repo, manager, rest) {
  const pages = manager ?? createPagesManager({ rest });
  let site;
  return () => (site ??= Promise.resolve().then(() => pages.status(repo)));
}

export async function inspectRepository(
  target,
  { rest, log, repos, runs, pages, gateway, actionsSecrets, snapshot, baseline }
) {
  const repo = repositoryTarget(target);
  const entry = {
    repository: repoSlug(repo),
    findings: [],
    errors: [],
    reruns: [],
  };
  log.debug(`doctor: inspecting ${entry.repository}`);
  const metadata = snapshot ?? (await rest.request(repoPath(repo)));
  if (!metadata.default_branch) {
    throw new CliError('GitHub did not return a default branch.');
  }
  const requirements = [];

  try {
    const files = await repos.files(repo, {
      match: [
        '.github/workflows/*.yml',
        '.github/workflows/*.yaml',
        '.github/dependabot.yml',
        '.github/dependabot.yaml',
      ],
      content: true,
      ref: metadata.default_branch,
    });
    for (const file of files) {
      try {
        requirements.push(...workflowRequirements(file));
      } catch (error) {
        entry.errors.push({ file: file.path, error: error.message });
      }
    }
    requirements.push(
      ...(await wrapperRequirements(
        files,
        repos,
        repo,
        metadata.default_branch
      ))
    );
  } catch (error) {
    entry.errors.push({ source: 'workflows', error: error.message });
  }
  const latest = [];
  let failures = [];
  try {
    failures = await runs.failuresForRepository(repo, {
      branch: metadata.default_branch,
      includeWorkflow: isWorkflowFile,
      onRun: (run, path, jobs) => {
        // A failed job lookup is already recorded as incomplete log evidence.
        if (jobs !== null) {
          latest.push({ run, path, jobs });
        }
      },
    });
    for (const failure of failures) {
      if (failure.status === 'unknown') {
        entry.errors.push({
          source: 'logs',
          ...failure,
          ...(actionsSecrets ? { matches: undefined } : {}),
        });
      }
      requirements.push(...logRequirements(failure));
    }
    if (actionsSecrets) {
      // Do not include arbitrary workflow scripts or job output in this report.
      for (const { evidence, setting } of requirements) {
        evidence.text = setting;
      }
      await correlateSecrets({
        entry,
        repo,
        metadata,
        rest,
        runs,
        latest,
        failures,
        log,
      });
    }
  } catch (error) {
    entry.errors.push({ source: 'logs', error: error.message });
  }
  const advanced = requirements.some(
    (item) =>
      item.setting === 'code-scanning-default-setup' &&
      item.required === 'disabled'
  );
  const settings = gateway(repo);
  const readPages = pagesReader(repo, pages, rest);
  if (settings.readStatus) {
    entry.advanced = baseline ?? (await readAdvanced(settings, metadata));
    entry.diagnostics = await diagnostics({
      readPages,
      repo,
      rest,
      runs,
      branch: metadata.default_branch,
      latest,
      failures,
      baseline: entry.advanced,
      settings,
      advanced: new Set(
        requirements
          .filter(
            (item) =>
              item.setting === 'code-scanning-default-setup' &&
              item.evidence.kind === 'file'
          )
          .map((item) => item.evidence.file)
      ),
    });
  }
  if (baseline) {
    return entry;
  }
  return collectFindings(entry, {
    requirements,
    advanced,
    readPages,
    settings,
  });
}
async function collectFindings(
  entry,
  { requirements, advanced, readPages, settings }
) {
  for (const finding of combine(requirements)) {
    try {
      const existing = entry.advanced?.settings.find(
        (row) => row.id === finding.setting
      );
      if (existing) {
        finding.current = existing.state;
        finding.fixable = existing.condition === 'disabled';
        finding.reason = existing.reason;
      } else {
        await readFinding({ finding, advanced, readPages, settings });
      }
      if (finding.current !== finding.required) {
        entry.findings.push({ ...finding, resolved: false });
      }
    } catch (error) {
      entry.findings.push({
        ...finding,
        current: 'unknown',
        fixable: false,
        resolved: false,
        reason: error.message,
      });
    }
  }
  return entry;
}
