import { readFileSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function toolPins() {
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')).packages;
  const pins = Object.keys(lock[''].devDependencies).map((name) => [
    name,
    lock[`node_modules/${name}`].version,
  ]);
  for (const file of readdirSync('.github/workflows').filter((name) =>
    /\.ya?ml$/.test(name)
  )) {
    const workflow = readFileSync(`.github/workflows/${file}`, 'utf8');
    for (const line of workflow.split('\n')) {
      if (
        !/\b(?:npx|npm install)\s/.test(line) ||
        line.trim().startsWith('#')
      ) {
        continue;
      }
      for (const [, name, version] of line.matchAll(
        /(?:^|\s)((?:@[\w.-]+\/)?[\w.-]+)@(\d+\.\d+\.\d+)\b/g
      )) {
        pins.push([name, version]);
      }
    }
  }
  return pins;
}

// Review a new registry release again, even when the installed pin is unchanged.
const constraints = new Map([
  [
    '@types/node@24.19.5->26.6.12',
    'Matches the Node 24 runtime used for release jobs',
  ],
  [
    'browser-commander@0.8.1->0.37.2',
    'The preview uses Playwright 1.59.1. Browser Commander 0.37 requires Playwright >=1.65.2 and Node >=26.14',
  ],
  [
    'playwright@1.59.1->1.66.1',
    'Matches the digest-pinned browser image in preview-images.yml',
  ],
]);

export async function compareTools(pins, fetchFn = fetch) {
  const results = [];
  for (const [name, version] of pins) {
    const pin = `${name}@${version}`;
    try {
      const response = await fetchFn(
        `https://registry.npmjs.org/${encodeURIComponent(name)}/latest`,
        { signal: AbortSignal.timeout(10000) }
      );
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const data = await response.json();
      if (
        data.name !== name ||
        typeof data.version !== 'string' ||
        !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(data.version)
      ) {
        throw new Error('Invalid registry metadata');
      }
      if (version !== data.version) {
        const reason = constraints.get(`${pin}->${data.version}`);
        results.push({
          pin,
          latest: data.version,
          reason,
          status: reason ? 'constrained' : 'drift',
        });
      }
    } catch (error) {
      results.push({ pin, status: 'lookup failed', reason: error.message });
    }
  }
  return results;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  for (const result of await compareTools(toolPins())) {
    console.log(result);
    if (result.status === 'lookup failed') {
      process.exitCode = 1;
    } else if (result.status === 'drift') {
      console.log(
        `::warning::Review ${result.pin} against registry version ${result.latest}`
      );
    }
  }
}
