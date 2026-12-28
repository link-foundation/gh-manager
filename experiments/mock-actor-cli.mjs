// Loaded only by the CLI subprocess regression test. No network or real gh.
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { appendFileSync } from 'node:fs';

const host = 'github.com';
const accounts = ['alice', 'bravo'].map((login, index) => ({
  login,
  host,
  state: 'success',
  id: index + 1,
}));
const trace = (event) => appendFileSync(process.env.ACTOR_TRACE, `${event}\n`);
childProcess.execFileSync = (command, args) => {
  trace([command, ...args].join(' '));
  if (command !== 'gh' || args[0] !== 'auth' || args[3] !== host) {
    throw new Error('Unexpected subprocess');
  }
  if (args[1] === 'status') {
    return JSON.stringify({ hosts: { [host]: accounts } });
  }
  if (args[1] === 'token' && args[4] === '--user') {
    return `fixture-${args[5]}`;
  }
  throw new Error('Unexpected credential command');
};
syncBuiltinESMExports();
globalThis.fetch = (url, options) => {
  const login = options.headers.authorization.slice('Bearer fixture-'.length);
  trace(`${login} ${url}`);
  if (url !== 'https://api.github.com/user') {
    throw new Error('Unexpected API operation');
  }
  return globalThis.Response.json(
    accounts.find((account) => account.login === login)
  );
};
