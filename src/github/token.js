/**
 * API token discovery.
 *
 * The browser session and the API token are independent: the browser performs
 * the actions the API cannot, the token is used for the fast, reliable reads
 * and for verifying that an action landed. An existing `gh` login is reused
 * when present so there is nothing extra to set up.
 */

import { execFileSync, spawn } from 'node:child_process';

/** Environment variables checked, in order, before falling back to `gh`. */
export const TOKEN_ENVIRONMENT_VARIABLES = [
  'GH_MANAGER_TOKEN',
  'GH_TOKEN',
  'GITHUB_TOKEN',
];

export const HOST = 'github.com';

function gh(args) {
  return execFileSync('gh', ['auth', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

export function listGhAccounts() {
  try {
    const { hosts } = JSON.parse(
      gh(['status', '--hostname', HOST, '--json', 'hosts'])
    );
    return (hosts[HOST] ?? []).filter(
      (entry) => entry.state === 'success' && entry.host === HOST
    );
  } catch {
    return null;
  }
}

export function readGhCliToken(actor) {
  try {
    const output = gh([
      'token',
      '--hostname',
      HOST,
      ...(actor ? ['--user', actor] : []),
    ]);
    const token = output.trim();
    return token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

/** Refresh only an interactive gh login; authentication prompts go to stderr. */
export async function refreshGhCliToken({
  actor,
  host = HOST,
  listAccounts = listGhAccounts,
  interactive = Boolean(process.stderr.isTTY),
  spawnCommand = spawn,
  readCliToken = readGhCliToken,
} = {}) {
  if (
    host !== HOST ||
    !interactive ||
    (actor &&
      !listAccounts()?.some(
        (entry) =>
          entry.active && entry.login.toLowerCase() === actor.toLowerCase()
      ))
  ) {
    return null;
  }
  const succeeded = await new Promise((resolve) => {
    const child = spawnCommand(
      'gh',
      ['auth', 'refresh', '-h', HOST, '-s', 'admin:org'],
      {
        stdio: ['inherit', 2, 2],
      }
    );
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
  return succeeded ? readCliToken(actor) : null;
}

/**
 * Resolve the API token to use, reporting where it came from.
 * @param {Object} [options] - Resolution inputs
 * @param {string} [options.token] - Value of --token
 * @param {Object} [options.env] - Environment variables
 * @param {() => string|null} [options.readCliToken] - `gh auth token` reader
 * @returns {{token: string|null, source: string|null}} Resolved token
 */
export function resolveToken({
  token,
  actor,
  env = process.env,
  readCliToken = readGhCliToken,
} = {}) {
  if (token) {
    return { token, source: '--token' };
  }

  for (const variable of TOKEN_ENVIRONMENT_VARIABLES) {
    if (env[variable]) {
      return { token: env[variable], source: variable };
    }
  }

  const cliToken = readCliToken(actor);

  if (cliToken) {
    return { token: cliToken, source: 'gh auth token' };
  }

  return { token: null, source: null };
}
