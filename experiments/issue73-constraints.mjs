// Summarize requests that prevent npm from deduplicating onto the latest release.
import { readFileSync, writeFileSync } from 'node:fs';
import semver from 'semver';

const file = 'dev/log/issues/73/pulls/74/npm.tsv';
const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
const trees = [
  '.',
  'examples/universal-app',
  '.github/actions/artifact-transport',
].map((dir) => JSON.parse(readFileSync(`${dir}/package-lock.json`)).packages);
const rows = lines.map((line, index) => {
  const fields = line.split('\t');
  if (!index) {
    return line;
  }
  const latest = fields[7];
  const reasons = new Set();
  trees.forEach((tree, t) => {
    if (!fields[2 + 2 * t].split(',').some((v) => v && v !== latest)) {
      return;
    }
    for (const [path, pkg] of Object.entries(tree)) {
      for (const [name, range] of Object.entries({
        ...pkg.dependencies,
        ...pkg.optionalDependencies,
        ...pkg.peerDependencies,
      })) {
        const target = range.startsWith('npm:')
          ? range.slice(4, range.lastIndexOf('@'))
          : name;
        if (target !== fields[0]) {
          continue;
        }
        const spec =
          target === name ? range : range.slice(range.lastIndexOf('@') + 1);
        if (!semver.satisfies(latest, spec)) {
          reasons.add(
            `${pkg.name || path.split('node_modules/').at(-1)}@${
              pkg.version
            } requires ${spec}`
          );
        }
      }
    }
  });
  fields[8] =
    [...reasons].sort().join(' / ') ||
    (fields[2] || fields[4] || fields[6] ? 'current' : 'removed');
  return fields.join('\t');
});
writeFileSync(file, `${rows.join('\n')}\n`);
