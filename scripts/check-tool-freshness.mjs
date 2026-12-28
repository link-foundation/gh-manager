import { readFileSync, globSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function toolPins() {
  const pins = [
    'package-lock.json',
    'examples/universal-app/package-lock.json',
    '.github/actions/artifact-transport/package-lock.json',
  ].flatMap((file) => {
    const lock = JSON.parse(readFileSync(file, 'utf8')).packages;
    return Object.keys({
      ...lock[''].dependencies,
      ...lock[''].devDependencies,
    }).map((name) => [name, lock[`node_modules/${name}`].version]);
  });
  for (const file of globSync(
    ['.github/workflows/*.{yml,yaml}', '.github/actions/**/action.{yml,yaml}'],
    { exclude: ['**/node_modules/**'] }
  )) {
    const workflow = readFileSync(file, 'utf8');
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
        results.push({
          pin,
          latest: data.version,
          status: 'drift',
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
