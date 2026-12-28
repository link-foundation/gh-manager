"""Rebuild the npm registry snapshot for issue 73, then annotate constraints."""
import concurrent.futures
import json
import pathlib
import subprocess
from urllib.parse import quote

out = pathlib.Path('dev/log/issues/73/pulls/74')
trees = {}
directories = ['', 'examples/universal-app/', '.github/actions/artifact-transport/']
for index, directory in enumerate(directories):
    lock = directory + 'package-lock.json'
    before = subprocess.check_output(['git', 'show', 'fca0a8a:' + lock])
    for state, data in enumerate([before, pathlib.Path(lock).read_bytes()]):
        for path, pkg in json.loads(data)['packages'].items():
            if 'node_modules/' not in path or pkg.get('link'):
                continue
            name = pkg.get('name', path.split('node_modules/')[-1])
            versions = trees.setdefault(name, [set() for _ in range(6)])
            versions[index * 2 + state].add(pkg['version'])


def lookup(name):
    url = 'https://registry.npmjs.org/' + quote(name, safe='@') + '/latest'
    result = subprocess.check_output(['curl', '-fsSL', '--retry', '2', url])
    return name, json.loads(result)['version']


with concurrent.futures.ThreadPoolExecutor(5) as pool:
    latest = dict(pool.map(lookup, trees))

with (out / 'npm.tsv').open('w') as table:
    print('package', 'root before', 'root after', 'app before', 'app after',
          'action before', 'action after', 'latest', 'reason', sep='\t', file=table)
    for name, sets in sorted(trees.items()):
        print(name, *[','.join(sorted(s)) for s in sets], latest[name], '',
              sep='\t', file=table)

subprocess.run(['node', 'experiments/issue73-constraints.mjs'], check=True)
