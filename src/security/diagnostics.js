import { createPagesManager } from '../pages/manager.js';
import { pages } from '../github/discovery.js';
import { repoPath } from '../github/rest.js';
import { repoSlug } from '../github/repo.js';
import { diagnosePages, describePages } from '../doctor/pages.js';
import { logRequirements } from '../doctor/logs.js';

const rejection =
  /upload.*(?:rejected|failed)|sarif.*(?:invalid|rejected|failed)|advanced configurations cannot be processed/i;
const failed = (job) =>
  ['failure', 'timed_out', 'cancelled', 'action_required'].includes(
    job.conclusion
  );
const codeql = (job) =>
  /\bcodeql\b/i.test(job.name) ||
  job.steps?.some((step) =>
    /github\/codeql-action\/(?:init|analyze)/i.test(step.name)
  );

function describeJob(job, failure, baseline, repo) {
  const matches = (failure?.matches ?? []).filter(
    (match) => match.jobId === job.id
  );
  const result = {
    id: job.id,
    name: job.name,
    url: job.html_url ?? `${failure?.runUrl}/job/${job.id}`,
    attempt: job.run_attempt,
    conclusion: job.conclusion,
    codeql: Boolean(codeql(job)),
  };
  if (!failed(job)) {
    return result;
  }
  const requirements = logRequirements({ matches });
  const setting = requirements.find((item) =>
    baseline.settings.some(
      (row) => row.id === item.setting && row.condition === 'disabled'
    )
  )?.setting;
  if (setting) {
    result.prerequisite = setting;
    result.command = `gh-manager security advanced ${repoSlug(repo)} --enable --yes`;
    result.remedy = 'Enable the confirmed prerequisite and retry this job.';
  } else if (
    result.codeql &&
    matches.some((match) => rejection.test(match.text))
  ) {
    result.uploadRejected = true;
    result.remedy =
      'Inspect SARIF upload errors, Actions security-events permission and advanced setup conflicts.';
  } else if (matches.some((match) => /403|forbidden/i.test(match.text))) {
    result.remedy =
      'HTTP 403 can indicate missing access. Verify token permissions and the dependency graph before changing settings.';
  } else if (/audit/i.test(job.name)) {
    result.remedy =
      'Review the audit findings, update affected dependencies and verify the lockfile.';
  } else {
    result.remedy =
      'Inspect the failed steps and prerequisite jobs before retrying.';
  }
  return result;
}

function diagnosis(jobs, current, history, accessible) {
  if (jobs.some((job) => job.uploadRejected)) {
    return 'upload-rejected';
  }
  if (current.some((row) => row.error)) {
    return 'analysis-error';
  }
  if (jobs.some((job) => job.codeql && failed(job))) {
    return 'codeql-failed';
  }
  if (!accessible) {
    return 'analyses-inaccessible';
  }
  if (!current.length) {
    return history.length ? 'stale-configuration' : 'no-matching-analysis';
  }
  if (current.some((row) => row.warning)) {
    return 'analysis-warning';
  }
  const scans = jobs.filter((job) => job.codeql);
  if (
    !scans.length ||
    scans.some((job) => job.conclusion !== 'success') ||
    scans.length > current.length ||
    scans.some((job) => !matchesCategory(job, current))
  ) {
    return 'incomplete-evidence';
  }
  return jobs.some(failed) ? 'sibling-jobs-failed' : 'latest-scan-passed';
}

function matchesCategory(job, rows) {
  const language = job.name.match(/CodeQL\s*\(([\w-]+)\)/i)?.[1];
  if (!language) {
    return true;
  }
  return rows.some(
    (row) => row.category?.split('language:').at(-1) === language
  );
}

async function analysesFor(rest, repo, ref) {
  try {
    const rows = await pages(
      rest,
      `${repoPath(repo)}/code-scanning/analyses`,
      null,
      { query: { ref, tool_name: 'CodeQL' }, limit: 100 }
    );
    const seen = new Set();
    return rows
      .filter((row) => {
        const key = JSON.stringify([row.analysis_key, row.category]);
        if (row.ref !== ref || row.tool?.name !== 'CodeQL' || seen.has(key)) {
          return false;
        }
        seen.add(key);
        return true;
      })
      .map(
        ({
          analysis_key,
          category,
          commit_sha,
          error,
          warning,
          created_at,
        }) => ({
          analysisKey: analysis_key,
          category,
          sha: commit_sha,
          error,
          warning,
          createdAt: created_at,
        })
      );
  } catch {
    return null;
  }
}

async function workflowReport({
  repo,
  rest,
  runs,
  baseline,
  latest,
  failures,
  analyses,
  tools,
  advanced,
  readPages,
}) {
  const { run, path } = latest;
  const failure = failures.find((item) => item.runId === run.id);
  const jobs = latest.jobs ?? (await runs.jobs(repo, run.id).catch(() => []));
  const summaries = [];
  for (const job of jobs) {
    if (
      (job.head_sha && job.head_sha !== run.head_sha) ||
      job.run_attempt > run.run_attempt
    ) {
      continue;
    }
    const summary = describeJob(job, failure, baseline, repo);
    if (failed(job)) {
      await diagnosePages({
        rest,
        repo,
        run,
        path,
        job,
        failure,
        summary,
        readPages,
      });
    }
    summaries.push(summary);
  }
  const report = {
    workflow: path,
    runId: run.id,
    url: run.html_url,
    branch: run.head_branch,
    sha: run.head_sha,
    attempt: run.run_attempt,
    conclusion: run.conclusion,
    jobs: summaries,
    blockers: summaries.filter(failed),
  };
  const rows =
    analyses?.filter((row) => row.analysisKey?.split(':')[0] === path) ?? [];
  const current = rows.filter((row) => row.sha === run.head_sha);
  const history = rows.filter((row) => row.sha !== run.head_sha);
  const toolStatus = tools.filter(
    (tool) => tool.workflow === path || tool.runId === run.id
  );
  if (
    advanced.has(path) ||
    rows.length ||
    toolStatus.length ||
    jobs.some(codeql) ||
    summaries.some((job) => job.uploadRejected)
  ) {
    report.codeql = {
      diagnosis: diagnosis(summaries, current, history, analyses !== null),
      current,
      history,
      toolStatus,
      historicalBanner:
        run.conclusion === 'success' &&
        toolStatus.some((item) => item.status === 'Workflow runs failing'),
    };
  }
  return report;
}

export async function diagnostics({
  repo,
  rest,
  runs,
  branch,
  latest,
  failures,
  baseline,
  settings,
  advanced,
  readPages = () => createPagesManager({ rest }).status(repo),
}) {
  const relevant = latest.filter(({ run }) => run.head_branch === branch);
  const reports = [];
  const needsScan =
    advanced.size > 0 || relevant.some((item) => item.jobs?.some(codeql));
  const analyses = needsScan
    ? await analysesFor(rest, repo, `refs/heads/${branch}`)
    : [];
  const tools = needsScan ? ((await settings.toolStatus?.()) ?? []) : [];
  for (const item of relevant) {
    if (
      item.run.conclusion !== 'failure' &&
      !scanWorkflow(item, analyses, tools, advanced)
    ) {
      continue;
    }
    const report = await workflowReport({
      repo,
      rest,
      readPages,
      runs,
      baseline,
      latest: item,
      advanced,
      failures,
      analyses,
      tools,
    });
    if (report.codeql || report.blockers.length) {
      reports.push(report);
    }
  }
  return reports;
}

export function printDiagnostics(log, entry) {
  for (const report of entry.diagnostics ?? []) {
    log.info(
      `  ${report.workflow} ${report.branch} ${report.sha} attempt ${
        report.attempt
      } ${report.url}`
    );
    if (report.codeql) {
      log.info(
        `  CodeQL ${
          report.codeql.diagnosis
        }. Keep advanced setup and analysis history. Check workflow triggers and uploads for stale categories.`
      );
      if (report.codeql.historicalBanner) {
        log.info(
          '    The failing banner is historical. The latest workflow passed.'
        );
      }
      for (const row of [...report.codeql.current, ...report.codeql.history]) {
        log.info(
          `    ${[
            row.sha === report.sha ? 'current' : 'historical',
            row.category,
            row.sha,
            row.error,
            row.warning,
          ]
            .filter(Boolean)
            .join(' ')}`
        );
      }
      for (const tool of report.codeql.toolStatus) {
        log.info(`    ${tool.url} ${tool.status}`);
      }
    }
    for (const job of report.jobs) {
      log.info(
        `    ${[
          job.name,
          job.conclusion,
          job.attempt && `attempt ${job.attempt}`,
          job.url,
          job.pages && describePages(job.pages),
          job.prerequisite,
          job.remedy,
          job.command,
        ]
          .filter(Boolean)
          .join(' ')}`
      );
    }
  }
}

function scanWorkflow({ path, run }, analyses, tools, advanced) {
  return (
    advanced.has(path) ||
    analyses?.some((row) => row.analysisKey?.startsWith(`${path}:`)) ||
    tools.some((tool) => tool.workflow === path || tool.runId === run.id)
  );
}
