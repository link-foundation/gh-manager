/**
 * The run context handed to every command.
 *
 * It resolves settings once, keeps at most one browser session per run (opened
 * lazily, so commands that only read through the API never start a browser),
 * and lets tests replace the browser, the API, and the confirmation prompt.
 */

import { checkPage } from '../browser/security-settings.js';
import { repoSlug, resolveRepoTargets } from '../github/repo.js';
import { attachPrm } from '../browser/prm.js';
import { openBrowserSession } from '../browser/session.js';
import { ensureAppDir, resolveOwner, resolveSettings } from '../config.js';
import { identify, validLogin } from '../github/actor.js';
import { gotoUrl } from '../browser/actions.js';
import { readPageState } from '../browser/dom.js';
import { homeUrl } from '../browser/selectors.js';
import { createRestClient } from '../github/rest.js';
import { resolveToken, refreshGhCliToken } from '../github/token.js';
import { createLogger } from '../logging.js';
import { createPackageGateway } from '../packages/gateway.js';
import { createSecurityGateway } from '../security/gateway.js';
import { createConfirm } from './prompt.js';
import { CliError, EXIT_CODES } from '../exit-codes.js';

async function checkSameUser(apiIdentity, getSession) {
  const actor = await apiIdentity();
  if (actor?.role === 'user') {
    const session = await getSession();
    await gotoUrl(session, homeUrl());
    const { login } = await readPageState(session.commander);
    if (
      validLogin(login) &&
      login.toLowerCase() === actor.login.toLowerCase()
    ) {
      return;
    }
  }
  throw new CliError(
    'API and browser must be signed in as the same user.',
    EXIT_CODES.AUTH
  );
}

async function readSecret() {
  if (process.stdin.isTTY) {
    throw new CliError(
      'Pipe the secret value through stdin.',
      EXIT_CODES.USAGE
    );
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > 48 * 1024 + 2) {
      throw new CliError('Secret stdin exceeds 48 KiB.', EXIT_CODES.USAGE);
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Build the context for one command invocation.
 * @param {Object} options - Context options
 * @param {string[]} [options.targets] - Positional arguments after the verb
 * @param {Object} [options.flags] - Parsed command line flags
 * @param {Object} [options.env] - Environment variables
 * @param {string} [options.home] - Home directory override
 * @param {Function} [options.stdout] - Standard output sink
 * @param {Function} [options.stderr] - Standard error sink
 * @param {Object} [options.deps] - Injectable dependencies, used by tests
 * @returns {Object} Run context
 */
export function createRunContext({
  selection = {},
  targets = [],
  flags = {},
  env = process.env,
  home,
  stdout,
  stderr,
  deps = {},
} = {}) {
  const settings = selection.settings ?? resolveSettings({ flags, env, home });
  const log = createLogger({
    verbose: Boolean(flags.verbose),
    stdout,
    stderr,
  });

  const token =
    selection.token ??
    (deps.resolveToken ?? resolveToken)({
      actor: flags.actor,
      token: flags.token,
      env,
    });
  let rest =
    selection.rest ??
    (deps.createRest ?? createRestClient)({ token: token.token });
  const openSession = deps.openSession ?? openBrowserSession;

  let identity = selection.actor;
  function apiIdentity() {
    identity ??= token.token ? identify(rest) : Promise.resolve(null);
    return identity;
  }

  let sessionPromise = null;
  let gateway = null;
  const securityGateways = new Map();
  const shared = securitySessions({
    flags,
    apiIdentity,
    getSession,
    deps,
    log,
  });
  let authRefreshAttempted = false;

  /**
   * Open the browser session, or return the one this run already opened.
   * @returns {Promise<Object>} Browser session
   */
  function getSession() {
    if (!sessionPromise) {
      ensureAppDir(settings.appDir);
      sessionPromise = openSession({ settings, log });
    }

    return sessionPromise;
  }

  return {
    targets,
    now: deps.now,
    sleep: deps.sleep,
    flags,
    settings,
    log,
    rest,
    token,
    getSession,
    apiIdentity,
    requireSameUser() {
      return flags.prmProfile
        ? shared.verify(this)
        : checkSameUser(apiIdentity, getSession);
    },
    async recoverOrganizationAuth() {
      if (
        authRefreshAttempted ||
        flags.dryRun ||
        token.source !== 'gh auth token'
      ) {
        return null;
      }
      authRefreshAttempted = true;
      log.debug(
        'Organization secrets denied; attempting gh auth refresh -h github.com -s admin:org.'
      );
      const expected = await apiIdentity();
      if (!expected?.id) {
        log.warn('Cannot verify the original GitHub actor. Select again.');
        return null;
      }
      let refreshed;
      try {
        refreshed = await (deps.refreshGhAuth ?? refreshGhCliToken)({
          host: expected.host,
          actor: expected.login,
        });
      } catch {
        // Authentication transport errors can contain credentials.
        return null;
      }
      if (!refreshed) {
        return null;
      }
      const candidate = (deps.createRest ?? createRestClient)({
        token: refreshed,
      });
      const actual = await identify(candidate);
      if (actual?.host !== expected.host || actual.id !== expected.id) {
        log.warn('Refreshed GitHub identity missing or changed. Select again.');
        return null;
      }
      identity = actual;
      token.token = refreshed;
      rest = candidate;
      gateway = null;
      securityGateways.clear();
      this.rest = rest;
      return this.rest;
    },
    readSecret: deps.readSecret ?? readSecret,
    confirm: deps.confirm ?? createConfirm({ assumeYes: Boolean(flags.yes) }),

    /**
     * Resolve which account the command acts on.
     * @returns {{scope: string, name: string}} Owner descriptor
     */
    owner() {
      return resolveOwner(settings);
    },

    /**
     * The package gateway, created on first use.
     * @returns {Object} Package gateway
     */
    packages() {
      gateway ??= createPackageGateway({
        owner: this.owner(),
        packageType: settings.packageType,
        rest,
        log,
        getSession,
      });

      return gateway;
    },

    /**
     * The security gateway of one repository, created on first use.
     * @param {{owner: string, name: string}} repo - Repository
     * @returns {Object} Security gateway
     */
    security(repo) {
      const key = repoSlug(repo);

      if (!securityGateways.has(key)) {
        securityGateways.set(
          key,
          (deps.createSecurity ?? createSecurityGateway)({
            repo,
            rest,
            log,
            getSession: () => shared.get(repo),
          })
        );
      }

      return securityGateways.get(key);
    },

    /**
     * Close the browser session if one was opened.
     * @returns {Promise<void>} Resolves after closing the browser
     */
    async close() {
      await shared.close(sessionPromise);
    },
  };
}

function securitySessions({ flags, apiIdentity, getSession, deps, log }) {
  const shared = new Map();
  async function securitySession(repo) {
    if (!flags.prmProfile) {
      return getSession();
    }
    const actor = await apiIdentity();
    const key = `${repo.owner}/${repo.name}`;
    if (!shared.has(key)) {
      shared.set(
        key,
        (deps.attachPrm ?? attachPrm)({
          profile: flags.prmProfile,
          debug: (message) => log.debug(message),
          actor,
          repo,
        })
      );
    }
    return shared.get(key);
  }
  return {
    get: securitySession,
    async verify(context) {
      for (const repo of resolveRepoTargets(context)) {
        await checkPage(await securitySession(repo), repo);
      }
    },
    async close(sessionPromise) {
      for (const pending of [sessionPromise, ...shared.values()].filter(
        Boolean
      )) {
        await Promise.resolve(pending)
          .then((session) => session.close())
          .catch(() => log.debug('Session cleanup skipped.'));
      }
    },
  };
}
