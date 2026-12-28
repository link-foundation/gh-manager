import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveAppDir } from '../config.js';
import { CliError, EXIT_CODES } from '../exit-codes.js';
import { createRestClient } from './rest.js';
import { HOST, listGhAccounts, readGhCliToken, resolveToken } from './token.js';

export function validLogin(login) {
  return (
    typeof login === 'string' &&
    /^[a-z\d][a-z\d_-]{0,99}(?:\[bot\])?$/i.test(login)
  );
}

export async function identify(rest) {
  try {
    if (rest.host !== undefined && rest.host !== HOST) {
      return null;
    }
    const { login, id, type } = await rest.request('/user');
    if (validLogin(login)) {
      return {
        host: HOST,
        login,
        id: Number.isSafeInteger(id) && id > 0 ? id : null,
        role: type === 'Bot' || login.endsWith('[bot]') ? 'bot' : 'user',
      };
    }
  } catch {
    // Transport errors may include authorization data.
  }
  return null;
}

function stale() {
  throw new CliError(
    'GitHub actor unavailable or selection expired. Select again.',
    EXIT_CODES.AUTH
  );
}

function checkpoint(options) {
  const directory = join(resolveAppDir(options), 'choices');
  const scope = createHash('sha256')
    .update(JSON.stringify([HOST, process.cwd(), options.operation]))
    .digest('hex');
  return { directory, scope };
}

function maskedLogin(login, actors) {
  const mask = (name) => `${name.slice(0, 2)}***${name.slice(-1)}`;
  const label = mask(login);
  if (
    actors.some((other) => other.login !== login && mask(other.login) === label)
  ) {
    // Reveal the differing characters of otherwise indistinguishable labels.
    return Array.from(login, (char, index) =>
      actors.some(
        (other) => other.login !== login && other.login[index] !== char
      )
        ? char
        : '*'
    ).join('');
  }
  return label;
}

function pause(options, actors) {
  const { directory, scope } = checkpoint(options);
  const resume = randomUUID();
  const expiresAt = Date.now() + 300000;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(directory, resume),
    JSON.stringify({ scope, expiresAt, actors }),
    { flag: 'wx', mode: 0o600 }
  );
  return {
    status: 'selection_required',
    host: HOST,
    resume,
    expiresAt,
    choices: actors.map(({ login }, index) => ({
      number: index + 1,
      label: maskedLogin(login, actors),
      provider: 'github',
      method: 'gh',
    })),
  };
}

function resumeActor(options) {
  const { resume, choice } = options;
  if (!/^[a-f0-9-]{36}$/.test(resume)) {
    stale();
  }
  const { directory, scope } = checkpoint(options);
  const path = join(directory, resume);
  let saved;
  try {
    saved = JSON.parse(readFileSync(path, 'utf8'));
    unlinkSync(path);
  } catch {
    stale();
  }
  if (
    saved?.scope !== scope ||
    !Array.isArray(saved.actors) ||
    !(saved.expiresAt > Date.now())
  ) {
    stale();
  }
  if (String(choice) === '0') {
    throw new CliError('Selection cancelled.', EXIT_CODES.ABORTED);
  }
  if (!/^[1-9]\d*$/.test(choice) || !saved.actors[choice - 1]) {
    stale();
  }
  const actor = saved.actors[choice - 1];
  if (
    !validLogin(actor.login) ||
    actor.host !== HOST ||
    !Number.isSafeInteger(actor.id) ||
    actor.id < 1
  ) {
    stale();
  }
  return actor;
}

async function verified(options, login, id, supplied) {
  const read = options.readCliToken ?? readGhCliToken;
  const token = supplied ?? { token: read(login), source: 'gh auth token' };
  if (!token.token) {
    stale();
  }
  const rest = (options.createRest ?? createRestClient)({ token: token.token });
  const actor = await identify(rest);
  if (
    !actor?.id ||
    actor.login.toLowerCase() !== login.toLowerCase() ||
    (id && actor.id !== id)
  ) {
    stale();
  }
  return { status: 'selected', token, rest, actor };
}

function validate(options) {
  const { actor, host = HOST, resume, choice, operation } = options;
  if (
    host !== HOST ||
    (actor !== undefined && !validLogin(actor)) ||
    (resume !== undefined) !== (choice !== undefined) ||
    (resume !== undefined && (actor !== undefined || !operation))
  ) {
    throw new CliError(
      'Use github.com and either --actor LOGIN or --resume REF --choice NUMBER.',
      EXIT_CODES.USAGE
    );
  }
}

/** Resolve the GitHub role for a scoped operation. Never serialize a selected credential. */
export async function resolveActor(options = {}) {
  validate(options);
  const { actor, resume, env, token } = options;
  const explicit = options.resolveToken
    ? await options.resolveToken({ token, env, actor })
    : resolveToken({ token, env, readCliToken: () => null });
  if (resume !== undefined) {
    if (explicit.token) {
      stale();
    }
    const saved = resumeActor(options);
    return verified(options, saved.login, saved.id);
  }
  if (actor) {
    return verified(
      options,
      actor,
      null,
      explicit.token ? explicit : undefined
    );
  }
  if (explicit.token || options.resolveToken) {
    return { status: 'selected', token: explicit };
  }
  return discover(options, explicit);
}

async function discover(options, explicit) {
  const accounts = (options.listAccounts ?? listGhAccounts)();
  if (!accounts) {
    if ((options.readCliToken ?? readGhCliToken)()) {
      stale();
    }
    return { status: 'selected', token: explicit };
  }
  const logins = new Set(accounts.map((entry) => entry.login.toLowerCase()));
  if (!logins.size) {
    return { status: 'selected', token: explicit };
  }
  const actors = [];
  for (const login of logins) {
    if (!validLogin(login)) {
      stale();
    }
    const selected = await verified(options, login);
    if (logins.size === 1) {
      return selected;
    }
    actors.push(selected.actor);
  }
  if (!options.operation) {
    throw new CliError(
      'Supply an operation scope to resume actor selection.',
      EXIT_CODES.USAGE
    );
  }
  return pause(options, actors);
}
