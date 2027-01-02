import { LineCounter, parseDocument } from 'yaml';
import { CliError } from '../exit-codes.js';

export function isWorkflowFile(path) {
  return /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(path);
}

/** Rules operate on parsed YAML steps, so comments cannot trigger changes. */
export function workflowRequirements({ path, content }) {
  if (/^\.github\/dependabot\.ya?ml$/i.test(path)) {
    return [
      {
        setting: 'vulnerability-alerts',
        required: 'enabled',
        evidence: {
          kind: 'file',
          file: path,
          line: 1,
          text: 'Dependabot configuration',
        },
      },
    ];
  }
  const { lineCounter, document, workflow } = parseWorkflow(content, path);
  const requirements = [];
  for (const [jobId, job] of Object.entries(workflow)) {
    for (const [index, step] of (job.steps ?? []).entries()) {
      const uses = String(step.uses ?? '')
        .split('@')[0]
        .toLowerCase();
      const add = (setting, required, key = 'uses', pattern = null) => {
        const node = document.getIn(['jobs', jobId, 'steps', index, key], true);
        const start = node?.range?.[0];
        const match =
          pattern && start !== undefined
            ? content.slice(start, node.range[1]).search(pattern)
            : -1;
        const offset = start === undefined ? null : start + Math.max(match, 0);
        requirements.push({
          setting,
          required,
          evidence: {
            kind: 'file',
            file: path,
            line: offset === null ? 1 : lineCounter.linePos(offset).line,
            text: String(step[key] ?? '').slice(0, 500),
          },
        });
      };
      if (
        [
          'actions/deploy-pages',
          'actions/upload-pages-artifact',
          'actions/configure-pages',
        ].includes(uses)
      ) {
        add('pages', 'workflow');
      }
      if (uses === 'actions/dependency-review-action') {
        add('dependency-graph', 'enabled');
        if (String(step.with?.['vulnerability-check'] ?? true) !== 'false') {
          add('vulnerability-alerts', 'enabled');
        }
      }
      if (
        [
          'github/codeql-action/analyze',
          'github/codeql-action/upload-sarif',
        ].includes(uses)
      ) {
        add('code-scanning-default-setup', 'disabled');
      }
      if (
        typeof step.run === 'string' &&
        /dependency-graph\/compare\b/i.test(step.run)
      ) {
        add(
          'dependency-graph',
          'enabled',
          'run',
          /dependency-graph\/compare\b/i
        );
      }
    }
  }
  return requirements;
}

function parseWorkflow(content, path) {
  const lineCounter = new LineCounter();
  const document = parseDocument(content, { lineCounter });
  if (document.errors.length) {
    throw new CliError(`Unreadable workflow YAML: ${path}`);
  }
  const workflow = document.toJS();
  return { lineCounter, document, workflow: workflow?.jobs ?? {} };
}

export function localScripts(command) {
  const scripts = [];
  for (const line of String(command ?? '').split('\n')) {
    const args = line.trim().split(/\s+/);
    let index = 0;
    if (/^(?:bash|sh|node|bun|python3?)$/.test(args[0])) {
      index++;
      while (args[index]?.startsWith('-')) {
        index++;
      }
    }
    const path = args[index]?.match(
      /^(?:\.\/)?([\w./-]+\.(?:sh|m?js|cjs|py|ts))(?:$|[;|&])/
    )?.[1];
    if (path && !path.startsWith('/') && !path.includes('..')) {
      scripts.push(path);
    }
  }
  return scripts;
}

// Resolve only literal repository-local scripts referenced by parsed run steps.
export async function wrapperRequirements(files, repos, repo, ref) {
  const paths = new Set();
  for (const file of files.filter((item) => isWorkflowFile(item.path))) {
    const jobs = parseDocument(file.content).toJS()?.jobs ?? {};
    for (const job of Object.values(jobs)) {
      for (const step of job.steps ?? []) {
        for (const path of localScripts(step.run)) {
          paths.add(path);
        }
      }
    }
  }
  if (!paths.size) {
    return [];
  }
  const scripts = await repos.files(repo, {
    ref,
    match: [...paths],
    content: true,
  });
  return scripts.flatMap(({ path, content }) => {
    const index = content
      .split('\n')
      .findIndex(
        (line) =>
          !/^\s*(?:#|\/\/)/.test(line) &&
          /dependency-graph\/compare\b/i.test(line)
      );
    return index < 0
      ? []
      : [
          {
            setting: 'dependency-graph',
            required: 'enabled',
            evidence: {
              kind: 'file',
              file: path,
              line: index + 1,
              text: 'Dependency graph comparison in workflow script',
            },
          },
        ];
  });
}
