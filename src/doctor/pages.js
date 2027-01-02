import { pages } from '../github/discovery.js';
import { repoPath } from '../github/rest.js';
import { repositorySource, workflowDocument } from '../secrets/workflows.js';
import { localScripts } from './workflows.js';

const deploymentPost = /\bPOST\s+\S*\/pages\/deployments\b/i;
const deploymentError =
  /(?:creat(?:e|ing) (?:the |a )?(?:github )?pages deployment.*fail|pages deployment failed|failed to (?:deploy (?:to )?github pages|create (?:a )?(?:github )?pages deployment))/i;
const deployStep =
  /actions\/deploy-pages|deploy(?: to)? (?:github )?pages|deploy-pages\./i;

function failureEvidence(lines, job) {
  const step = job.steps?.find(
    (item) => item.conclusion === 'failure' && deployStep.test(item.name)
  );
  const request = lines.find(
    ({ text }) =>
      deploymentPost.test(text) && /\b[45]\d\d\b|error|fail/i.test(text)
  );
  const failure = lines.find(({ text }) => deploymentError.test(text));
  // actions/deploy-pages logs the HTTP status separately from the Pages error.
  const action = lines.find(({ text }) =>
    /failed to create deployment \(status: [45]\d\d\)/i.test(text)
  );
  if (!request && !step && !failure && !/github pages/i.test(action?.text)) {
    return null;
  }
  const line =
    request ??
    action ??
    failure ??
    lines.find(({ text }) => /HTTP 404/i.test(text));
  const status = line?.text
    .replace(/^.*\/pages\/deployments/i, '')
    .match(/\b([45]\d\d)\b/);
  return {
    deployment: 'failed',
    ...(status && { httpStatus: Number(status[1]) }),
  };
}

function lastValue(lines, pattern) {
  return lines
    .findLast(({ text }) => pattern.test(text))
    ?.text.match(pattern)[1];
}

async function artifactsFor({ rest, repo, run, lines, artifactName }) {
  const id = lastValue(lines, /\bartifact[_ -]id["']?\s*[:=]\s*["']?(\d+)\b/i);
  try {
    const artifacts = await pages(
      rest,
      `${repoPath(repo)}/actions/runs/${run.id}/artifacts`,
      'artifacts'
    );
    return artifacts
      .filter((item) =>
        id ? String(item.id) === id : item.name === artifactName
      )
      .map(({ id, name, expired, expires_at }) => ({
        id,
        name,
        expired,
        ...(expires_at && { expiresAt: expires_at }),
      }));
  } catch {
    return null;
  }
}

// A generated version is a lead, never proof of the reason for a 404.
function synthesizedVersion(script) {
  const code = script.replace(/^[ \t]*(?:\/\/|#).*$/gm, '');
  const value = code.match(
    /\bpages_build_version["']?\s*[:=]\s*(?:crypto\.)?([\w$]+)/
  )?.[1];
  if (!value) {
    return false;
  }
  return (
    (value === 'createHash' && /createHash\(/.test(code)) ||
    new RegExp(
      `\\b${value.replaceAll('$', '\\$')}\\s*=\\s*(?:crypto\\.)?createHash\\(`
    ).test(code)
  );
}

async function deploymentSteps({ rest, repo, run, path, job }) {
  const source = await repositorySource(
    rest,
    repo,
    path.split('/'),
    run.head_sha
  );
  const jobs = Object.entries(workflowDocument(source).jobs ?? {});
  const selected = jobs.find(
    ([key, config]) => (config.name ?? key) === job.name
  );
  return (selected ?? (jobs.length === 1 ? jobs[0] : null))?.[1].steps ?? [];
}

async function deploymentMethod(context) {
  const { rest, repo, run, lines } = context;
  const steps = await deploymentSteps(context);
  const scripts = steps.flatMap((step) => localScripts(step.run));
  for (const step of steps) {
    if (/^actions\/deploy-pages@/i.test(step.uses)) {
      return {
        method: 'actions/deploy-pages',
        artifactName: step.with?.['artifact_name'],
      };
    }
    const command = String(step.run ?? '').replace(/^[ \t]*#.*$/gm, '');
    if (/pages_build_version|\/pages\/deployments/.test(command)) {
      return { method: 'custom', synthesized: synthesizedVersion(command) };
    }
    for (const script of localScripts(command)) {
      if (
        scripts.length > 1 &&
        !deployStep.test(script) &&
        !deployStep.test(step.name) &&
        !lines.some(({ text }) => text.includes(script))
      ) {
        continue;
      }
      const code = await repositorySource(
        rest,
        repo,
        script.split('/'),
        run.head_sha
      ).catch(() => '');
      if (
        deployStep.test(script) ||
        /pages_build_version|\/pages\/deployments/.test(code)
      ) {
        return {
          method: 'custom',
          script,
          synthesized: synthesizedVersion(code),
        };
      }
    }
  }
  return { method: 'unknown' };
}

export async function diagnosePages({
  rest,
  repo,
  run,
  path,
  job,
  failure,
  summary,
  readPages,
}) {
  const lines = (failure?.matches ?? []).filter(
    (match) => match.jobId === job.id
  );
  const evidence = failureEvidence(lines, job);
  if (!evidence) {
    return;
  }
  const source = await readPages()
    .then((site) => site.build_type)
    .catch(() => 'unknown');
  const context = { rest, repo, run, path, job, lines };
  const {
    artifactName = 'github-pages',
    synthesized,
    ...method
  } = await deploymentMethod(context).catch(() => ({ method: 'unknown' }));
  const artifacts = await artifactsFor({ ...context, artifactName });
  const loggedVersion = lastValue(
    lines,
    /\bpages_build_version["']?\s*[:=]\s*["']?([a-f0-9]{40}|[a-f0-9]{64})\b/i
  );
  const suspect =
    evidence.httpStatus === 404 &&
    (loggedVersion && run.head_sha
      ? loggedVersion.toLowerCase() !== run.head_sha.toLowerCase()
      : synthesized);
  summary.pages = {
    source,
    ...evidence,
    ...method,
    artifacts,
    ...(suspect && {
      possibleBuildVersionMismatch: true,
      versionEvidence: loggedVersion ? 'logged-version' : 'synthesized-hash',
    }),
  };
  summary.remedy = suspect
    ? 'Possible pages_build_version mismatch. Compare the build version with the source commit SHA and pass the artifact ID separately.'
    : 'Check the deployment request, artifact and Pages permissions.';
  if (suspect && !loggedVersion) {
    summary.remedy += ' The custom script synthesizes a hash.';
  }
  if (evidence.httpStatus === 404) {
    summary.remedy +=
      ' The deployment 404 does not establish the cause or site configuration.';
  }
}

export function describePages({
  source,
  httpStatus,
  method,
  script,
  artifacts,
}) {
  const uploads = artifacts
    ?.map(
      (item) =>
        `${item.name} ${item.id} ${item.expired === true ? 'expired' : item.expired === false ? 'unexpired' : 'expiry unknown'}`
    )
    .join(', ');
  return `Pages source ${source}. Deployment failed${httpStatus ? ` (HTTP ${httpStatus})` : ''}. Method ${method}${script ? ` ${script}` : ''}. Artifacts ${artifacts === null ? 'inaccessible' : uploads || 'missing'}.`;
}
