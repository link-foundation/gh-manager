import { LineCounter, parseDocument } from 'yaml';
import { secretReferences } from '../secrets/workflows.js';
import { redactLine } from '../github/discovery.js';

// Consider only expressions in executable fields, never workflow comments,
// example output or unreferenced job-wide environment variables.
function references(value) {
  return [...String(value).matchAll(/\$\{\{([^}]+)\}\}/g)]
    .flatMap((match) => secretReferences(match[1]))
    .filter((name) => !name.startsWith('GITHUB_') && name.length <= 256);
}

function stepSecrets(env, step) {
  const script = String(step.run ?? '').replace(/^\s*#.*$/gm, '');
  const names = new Set(references(script));
  for (const [key, value] of Object.entries({ ...env, ...step.env })) {
    if (!/^[a-z_]\w*$/i.test(key)) {
      continue;
    }
    const used = new RegExp(`(?:\\$\\{?|env\\.|env:)${key}\\b`, 'i');
    if (
      Object.hasOwn(step.env ?? {}, key) ||
      used.test(script) ||
      used.test(step.if)
    ) {
      for (const name of references(value)) {
        names.add(name);
      }
    }
  }
  for (const value of Object.values(step.with ?? {})) {
    for (const name of references(value)) {
      names.add(name);
    }
  }
  return { script, names };
}

function isGuard({ script, names, step }) {
  if (!names.size || !/\b(?:exit +[1-9]|throw|fail\b)|::error/i.test(script)) {
    return false;
  }
  // A provider invocation may itself emit ::error:: and exit 1. Require
  // an explicit configuration check, not just any conditional failure.
  return (
    /\b(?:missing|required|unset|not (?:configured|set)|set +\w+ +in +(?:Actions +)?secrets)\b/i.test(
      script
    ) ||
    /(?:-z\s|[!=]=?\s*(?:''|""|true\b|false\b))/i.test(
      `${step.if ?? ''} ${script}`
    ) ||
    [...names].some((name) =>
      new RegExp(`\\b(?:set|configure)\\s+${name}\\b`, 'i').test(script)
    )
  );
}

function pushBranches(workflow) {
  const branches = workflow.on?.push?.branches;
  return Array.isArray(branches)
    ? branches.filter((branch) => typeof branch === 'string')
    : undefined;
}

export function workflowGuards(source) {
  const lineCounter = new LineCounter();
  const doc = parseDocument(source, { lineCounter });
  if (doc.errors.length) {
    throw new Error('Unreadable workflow');
  }
  const workflow = doc.toJS();
  const guards = [];
  for (const [key, job] of Object.entries(workflow?.jobs ?? {})) {
    const steps = (job.steps ?? []).map((step) => ({
      ...stepSecrets({ ...workflow.env, ...job.env }, step),
      step,
    }));
    for (const [index, candidate] of steps.entries()) {
      if (!isGuard(candidate)) {
        continue;
      }
      const node = doc.getIn(['jobs', key, 'steps', index], true);
      const line = node?.range ? lineCounter.linePos(node.range[0]).line : 1;
      for (const name of candidate.names) {
        const guard = candidate.step;
        const audit = steps
          .slice(index + 1)
          .find(
            (item) =>
              item.names.has(name) &&
              /\b(?:audit|scan)\b/i.test(item.step.name ?? item.script)
          );
        const inventory = steps.find((item) =>
          /\binventory\b/i.test(item.step.name)
        )?.step;

        guards.push({
          key,
          job,
          name,
          line,
          guard,
          inventory,
          audit: audit?.step,
          guardSecretCount: candidate.names.size,
          auditSecretCount: audit?.names.size,
          pushBranches: pushBranches(workflow),
        });
      }
    }
  }
  return guards;
}

// Project only branch/event tests. Other operands can contain sensitive literals.
function condition(expression) {
  const input = String(expression)
    .trim()
    .replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  const remainder = input.replace(
    /github\.(?:ref(?:_name)?|event_name|base_ref|head_ref)\s*[!=]=\s*'[-\w./]+'/g,
    ''
  );
  return input && /^[\s()&|!]*$/.test(remainder) ? input : undefined;
}

function observed(job, definition) {
  if (!definition) {
    return;
  }
  const label =
    definition.name ??
    (definition.uses
      ? `Run ${definition.uses}`
      : `Run ${definition.run.split('\n')[0]}`);
  const matching = job.steps?.filter((step) => step.name === label);
  if (matching?.length !== 1) {
    return;
  }
  const [step] = matching;
  return {
    name: definition.name ? redactLine(step.name) : 'Unnamed step',
    number: step.number,
    conclusion: step.conclusion,
    condition: condition(definition.if),
  };
}

function matchesJob({ job, key }, actual) {
  const label = job.name ?? key;
  return (
    actual === label || (label.includes('${{') && label.includes(`'${actual}'`))
  );
}

function withinStep(text, step) {
  const time = Date.parse(text.match(/^\d{4}-\S+/)?.[0]);
  const start = Date.parse(step.started_at);
  const end = Date.parse(step.completed_at);
  // Actions rounds step timestamps down to seconds. Log lines retain fractions.
  return !Number.isFinite(time) || (time >= start && time < end + 1000);
}

// GitHub prints commands and environment headers before the step executes.
// A guard's literal message in this group is not evidence it fired.
function* stepOutput(job, step, matches) {
  let commands = false;
  for (const match of matches) {
    if (match.jobId !== job.id) {
      continue;
    }
    const text = match.text.replace(/^\d{4}-\S+\s+/, '').trimStart();
    if (text.startsWith('##[group]Run ')) {
      commands = true;
    }
    if (text.startsWith('##[endgroup]')) {
      commands = false;
    }
    if (
      commands ||
      /^(?:##\[(?:end)?group\]|(?:echo|printf|run)\b|# )/i.test(text)
    ) {
      continue;
    }
    if (withinStep(match.text, step)) {
      yield { line: match.line, text };
    }
  }
}

function signalFor({ job, guard, audit, definition, matches }) {
  const failed =
    guard.conclusion === 'failure'
      ? guard
      : audit?.conclusion === 'failure'
        ? audit
        : null;
  if (!failed || job.conclusion !== 'failure') {
    return {};
  }
  const count =
    failed === guard
      ? definition.guardSecretCount
      : definition.auditSecretCount;
  const step = job.steps.find((s) => s.number === failed.number);
  const explicit = new RegExp(`\\b${definition.name}\\b`, 'i');
  for (const { line, text } of stepOutput(job, step, matches)) {
    if (
      failed === guard &&
      explicit.test(text) &&
      /\b(?:missing|required|unset|empty|not (?:set|configured|available)|(?:set|configure)(?=\s+\w+))\b/i.test(
        text
      )
    ) {
      return { signal: 'missing-secret', logLine: line };
    }
    if (
      (count === 1 || explicit.test(text)) &&
      /\b(?:HTTP(?:\/\d(?:\.\d)?)?\s+401|403 forbidden|unauthorized|invalid (?:token|credentials)|bad credentials|token (?:expired|rejected)|authentication failed)\b/i.test(
        text
      )
    ) {
      return { signal: 'rejected', logLine: line };
    }
  }
  return {};
}

function coverage({ guard, inventory, audit, signal }) {
  if (signal === 'missing-secret') {
    return 'configuration-failed';
  }
  if (signal === 'rejected') {
    return 'authentication-failed';
  }
  if (audit?.conclusion === 'success') {
    return 'audit-passed';
  }
  if (audit?.conclusion === 'failure') {
    return 'audit-failed';
  }
  if (
    inventory?.conclusion === 'success' &&
    guard.conclusion === 'skipped' &&
    audit?.conclusion === 'skipped'
  ) {
    return 'inventory-only';
  }
  return 'unknown';
}

export function observeGuard(definition, { jobs, run, base, matches = [] }) {
  const candidates = jobs.filter((j) => matchesJob(definition, j.name));
  if (candidates.length !== 1) {
    return;
  }
  const [job] = candidates;
  if (
    (job.head_sha && job.head_sha !== run.head_sha) ||
    (job.run_id && job.run_id !== run.id)
  ) {
    return;
  }
  const guard = observed(job, definition.guard);
  if (!guard) {
    return;
  }
  const audit = observed(job, definition.audit);
  const inventory = observed(job, definition.inventory);
  const signal = signalFor({
    job,
    guard,
    audit,
    matches,
    definition,
  });
  const runUrl = `${base}/actions/runs/${run.id}`;
  return {
    runId: run.id,
    runUrl,
    runAttempt: job.run_attempt ?? run.run_attempt,
    sha: run.head_sha,
    commitUrl: `${base}/commit/${run.head_sha}`,
    branch: run.head_branch,
    event: run.event,
    job: redactLine(job.name),
    jobId: job.id,
    jobUrl: `${runUrl}/job/${job.id}`,
    jobCondition: condition(definition.job.if),
    pushBranches: definition.pushBranches,
    guard,
    inventory,
    audit,
    ...signal,
    coverage: coverage({ guard, inventory, audit, ...signal }),
  };
}
