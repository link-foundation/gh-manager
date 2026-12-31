// Read-only adaptation of package-registry-manager 0.33.8 (Unlicense),
// js/src/browser-cdp.mjs. PRM owns the records, including stale ones.
import { execFile } from 'node:child_process';
import { readFile, readlink, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const ENDPOINT_FILE = '.prm-cdp-endpoint';
const BROWSER_SOCKET = /^ws:\/\/127\.0\.0\.1:(\d+)\/devtools\/browser\/[\w-]+$/;
const run = promisify(execFile);

// Ask for only the processes that have both Chromium switches. No profile
// path is interpolated into the command.
const WINDOWS_COMMAND_LINES =
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8; ' +
  'ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process ' +
  "-Filter \"CommandLine LIKE '%--user-data-dir=%' AND CommandLine LIKE '%--remote-debugging-port=%'\" " +
  '| ForEach-Object { $_.CommandLine })';

function listedFlags(commandLine) {
  // macOS ps flattens argv. Windows may quote a whole switch or its value.
  return commandLine
    .trim()
    .split(/\s+"?--/)
    .slice(1);
}

async function profileCommands(profile) {
  if (process.platform === 'win32') {
    if (!(await stat(path.join(profile, 'Local State')).catch(() => null))) {
      return [];
    }
    const { stdout } = await run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_COMMAND_LINES],
      { windowsHide: true, timeout: 5_000 }
    );
    return JSON.parse(stdout).map(listedFlags);
  }
  const lock = await readlink(path.join(profile, 'SingletonLock'));
  const pid = /-(\d+)$/.exec(lock)?.[1];
  if (!pid || Number(pid) === 0) {
    return [];
  }
  if (process.platform === 'linux') {
    const commandLine = await readFile(`/proc/${pid}/cmdline`, 'utf8');
    return [
      commandLine
        .split('\0')
        .filter((arg) => arg.startsWith('--'))
        .map((arg) => arg.slice(2)),
    ];
  }
  if (process.platform === 'darwin') {
    const { stdout } = await run('ps', ['-ww', '-p', pid, '-o', 'command='], {
      timeout: 1_000,
    });
    return [listedFlags(stdout)];
  }
  return [];
}

async function processPort(profile, commands) {
  const ports = new Set();
  const physical = await realpath(profile);
  for (const flags of await commands(profile)) {
    if (flags.some((flag) => /^type=/.test(flag))) {
      continue;
    }
    const directories = flags.filter((flag) =>
      flag.startsWith('user-data-dir=')
    );
    const debugging = flags.filter((flag) =>
      flag.startsWith('remote-debugging-port=')
    );
    if (directories.length !== 1 || debugging.length !== 1) {
      continue;
    }
    const directory = directories[0]
      .slice('user-data-dir='.length)
      .trim()
      .replace(/^"|"$/g, '');
    const port = Number(
      /^remote-debugging-port=(\d+)"?(?:\s|$)/.exec(debugging[0])?.[1]
    );
    if (path.isAbsolute(directory) && port > 0 && port <= 65_535) {
      const active = await realpath(directory).catch(() => null);
      if (active && path.relative(physical, active) === '') {
        ports.add(port);
      }
    }
  }
  return ports.size === 1 ? ports.values().next().value : undefined;
}

async function browserSocket(port, request) {
  if (!(port > 0 && port <= 65535)) {
    return undefined;
  }
  try {
    const response = await request(`http://127.0.0.1:${port}/json/version`, {
      redirect: 'error',
      signal: AbortSignal.timeout(750),
    });
    if (!response.ok) {
      return undefined;
    }
    const { webSocketDebuggerUrl } = await response.json();
    if (
      typeof webSocketDebuggerUrl === 'string' &&
      Number(BROWSER_SOCKET.exec(webSocketDebuggerUrl)?.[1]) === port
    ) {
      return webSocketDebuggerUrl;
    }
  } catch {
    // An absent or stale endpoint is normal between browser runs.
  }
}

/** A recorded WebSocket ID prevents attaching to a different browser on a reused port. */
export async function runningEndpoint(
  profile,
  { request = fetch, commands = profileCommands } = {}
) {
  const recorded = await readFile(path.join(profile, ENDPOINT_FILE), 'utf8')
    .then((value) => value.trim())
    .catch(() => '');
  const [port, target] = await readFile(
    path.join(profile, 'DevToolsActivePort'),
    'utf8'
  ).then(
    (value) => value.trim().split(/\r?\n/),
    () => []
  );
  for (const endpoint of [recorded, `ws://127.0.0.1:${port}${target}`]) {
    const match = BROWSER_SOCKET.exec(endpoint);
    if (
      match &&
      (await browserSocket(Number(match[1]), request)) === endpoint
    ) {
      return endpoint;
    }
  }
  // Chromium only writes DevToolsActivePort when it chooses the port itself.
  // Older CLI versions and external fixed-port launches leave neither file.
  const active = await processPort(profile, commands).catch(() => undefined);
  return active ? browserSocket(active, request) : undefined;
}
