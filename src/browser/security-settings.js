/**
 * The repository's "Code security and analysis" settings page.
 *
 * The dependency graph toggle lives here and nowhere else: GitHub publishes no
 * REST endpoint, no GraphQL mutation, and no `gh` command for it, which is why
 * a repository whose dependency graph is off fails `actions/dependency-review`
 * with "Dependency graph is not enabled" and leaves nothing to automate. The
 * other toggles on the page do have endpoints, and this driver is their
 * fallback for the cases where the token is refused but the signed-in browser
 * profile is not.
 */

import { CliError, EXIT_CODES } from '../exit-codes.js';
import { repoSlug } from '../github/repo.js';
import { SECURITY_FEATURES, stateName } from '../security/features.js';
import {
  assertSignedIn,
  clickMarked,
  failWithArtifacts,
  gotoUrl,
  pollFor,
} from './actions.js';
import {
  clickSecurityTrack,
  inspectSecurityRows,
  readPageState,
} from './dom.js';
import {
  SECURITY_CONTROLS,
  SECURITY_LOCK_PHRASES,
  repoSecuritySettingsUrl,
} from './selectors.js';

/** How long to wait for a clicked toggle to show its new state. */
const SETTLE_TIMEOUT_MS = 10000;
const identities = new WeakMap();

export async function checkPage(session, repo) {
  const url = await session.commander.getUrl();
  if (url !== repoSecuritySettingsUrl(repo)) {
    throw new CliError(
      'Security settings redirected. Complete any GitHub prompt in the authorized profile and retry.',
      EXIT_CODES.AUTH
    );
  }
  const state = await readPageState(session.commander);
  if (session.shared && !state.login) {
    throw new CliError(
      'Complete the GitHub prompt in PRM and retry.',
      EXIT_CODES.AUTH
    );
  }
  assertSignedIn(state);
  const expected = session.expectedLogin ?? identities.get(session);
  if (expected && state.login.toLowerCase() !== expected.toLowerCase()) {
    throw new CliError(
      'GitHub browser identity does not match the selected account.',
      EXIT_CODES.AUTH
    );
  }
  identities.set(session, state.login);
  return state;
}

/**
 * Read every security row of the open page, optionally marking one control.
 * @param {Object} session - Browser session
 * @param {{feature: string, action: string}|null} mark - Control to mark
 * @returns {Promise<{rows: Object<string, Object>, marked: Object|null}>} Page reading
 */
async function inspect(session, mark, feature) {
  const result = await inspectSecurityRows(session.commander, {
    features:
      feature && !SECURITY_FEATURES.some((entry) => entry.id === feature.id)
        ? [...SECURITY_FEATURES, feature]
        : SECURITY_FEATURES,
    controls: SECURITY_CONTROLS,
    lockPhrases: SECURITY_LOCK_PHRASES,
    mark,
    focus: feature?.id,
  });

  return {
    rows: Object.fromEntries(result.rows.map((row) => [row.id, row])),
    marked: result.marked,
  };
}

/**
 * Open a repository's code security settings and read its toggles.
 *
 * A page that shows none of the known rows is treated as a failure with
 * artifacts: that is what GitHub renders for an account without admin rights,
 * and reporting "everything is disabled" for it would be a lie.
 * @param {Object} session - Browser session
 * @param {Object} options - Options
 * @param {{owner: string, name: string}} options.repo - Repository
 * @param {Object} options.log - Logger
 * @returns {Promise<Object<string, Object>>} Row state by feature id
 */
export async function readSecurityFeatures(
  session,
  { repo, log, feature, refresh = false }
) {
  const landed = repoSecuritySettingsUrl(repo);
  const current = await session.commander.getUrl();
  if (session.shared && current !== landed) {
    await checkPage(session, repo);
  }
  if (refresh && session.shared) {
    await session.page.reload({ waitUntil: 'domcontentloaded' });
  } else if (current !== landed || refresh) {
    await gotoUrl(session, landed);
  }
  return readAfterNavigation(session, log, () =>
    readRows(session, { repo, log, feature, landed })
  );
}

async function readRows(session, { repo, log, feature, landed }) {
  const state = await checkPage(session, repo);

  if (state.notFound) {
    throw new CliError(
      `${repoSlug(repo)} does not exist, or its settings are not visible to ${state.login}`,
      EXIT_CODES.FAILURE
    );
  }

  const { rows } = await inspect(session, null, feature);

  if (!feature && !Object.values(rows).some((row) => row.found)) {
    await failWithArtifacts(session, {
      label: `security settings of ${repo.name}`,
      message: `Could not read the code security settings of ${repoSlug(repo)}: the page shows none of the expected toggles. The account may lack admin rights on the repository, or the page layout changed; selectors live in src/browser/selectors.js.`,
    });
  }

  log.debug(`code security settings open: ${landed}`);
  return rows;
}

/**
 * Flip one security toggle on the page.
 *
 * The state the page reports afterwards is returned and never assumed: the
 * caller confirms the change through the API where an endpoint exists, and
 * falls back to this reading where none does.
 * @param {Object} session - Browser session
 * @param {Object} options - Operation options
 * @param {{owner: string, name: string}} options.repo - Repository
 * @param {Object} options.feature - Feature definition
 * @param {boolean} options.enabled - Desired state
 * @param {Object} options.log - Logger
 * @returns {Promise<{changed: boolean, reported: string|null, reconciled?: boolean}>} Outcome
 */
export async function setSecurityFeature(
  session,
  { repo, feature, enabled, log, settleTimeout = SETTLE_TIMEOUT_MS }
) {
  const action = enabled ? 'enable' : 'disable';
  const label = `${action} ${feature.label} on ${repoSlug(repo)}`;
  const rows = await readSecurityFeatures(session, { repo, log, feature });
  const row = rows[feature.id];

  if (!row?.found) {
    await failWithArtifacts(session, {
      label,
      message: `GitHub's code security page for ${repoSlug(repo)} shows no "${feature.label}" row (${row?.reason ?? 'no-row'}), so nothing was clicked.`,
    });
  }

  if (row.state === stateName(enabled)) {
    log.debug(`${feature.label} already reads ${row.state} on the page`);
    return { changed: false, reported: row.state };
  }

  if (row.locked) {
    await failWithArtifacts(session, {
      label,
      message: `"${feature.label}" is not ${repoSlug(repo)}'s to change: the control is governed by an organization or enterprise policy.`,
    });
  }

  const { marked } = await inspect(
    session,
    { feature: feature.id, action },
    feature
  );

  if (!marked.found) {
    await failWithArtifacts(session, {
      label,
      message: `The "${feature.label}" row of ${repoSlug(repo)} carries no "${action}" control (${marked.reason}).`,
    });
  }

  await checkPage(session, repo);
  const uncertain = await dispatchSecurityControl(session, {
    marked,
    label,
    feature,
    enabled,
  });
  if (uncertain) {
    log.debug(
      `Uncertain click for ${feature.id}. Checking the same tab without retrying.`
    );
  }
  await waitForDocument(session);
  const { value, accepted } = await pollFor(session, {
    read: () =>
      readAfterNavigation(session, log, async () => {
        await checkPage(session, repo);
        const result = await inspect(session, null, feature);
        await checkPage(session, repo);
        return result.rows[feature.id];
      }),
    accept: (current) => current?.found && current.state === stateName(enabled),
    timeout: settleTimeout,
  });

  if (!uncertain) {
    return { changed: true, reported: value?.found ? value.state : null };
  }
  return reconcileClick(session, {
    repo,
    log,
    feature,
    enabled,
    label,
    confirmed: accepted ? value : null,
  });
}

async function reconcileClick(
  session,
  { repo, log, feature, enabled, label, confirmed }
) {
  // A late dispatch may have committed without updating the current DOM.
  let current = confirmed;
  if (!current) {
    const rows = await readSecurityFeatures(session, {
      repo,
      log,
      feature,
      refresh: true,
    });
    current = rows[feature.id];
  }
  const reported = current?.found ? current.state : 'unknown';
  if (reported !== stateName(enabled)) {
    await failWithArtifacts(session, {
      label,
      exitCode: EXIT_CODES.VERIFICATION_FAILED,
      message: `Could not verify the click for ${label}. The settings page reports ${reported}. No second click was attempted.`,
    });
  }
  return { changed: false, reconciled: true, reported };
}

function navigationInterrupted(error) {
  return /execution context was destroyed|cannot find context with specified id/i.test(
    error?.message
  );
}

function waitForDocument(session) {
  return session.page?.waitForLoadState?.('domcontentloaded', {
    timeout: SETTLE_TIMEOUT_MS,
  });
}

async function readAfterNavigation(session, log, read) {
  try {
    return await read();
  } catch (error) {
    if (!navigationInterrupted(error)) {
      throw error;
    }
    log.debug(
      'Security settings navigated. Waiting to repeat the read in the same tab.'
    );
    await waitForDocument(session);
    return read();
  }
}

async function dispatchSecurityControl(
  session,
  { marked, label, feature, enabled }
) {
  try {
    if (!marked.track) {
      return (await clickMarked(session, { label, reconcileTimeout: true }))
        .timedOut;
    }
    if (!(await clickSecurityTrack(session.commander, feature, enabled))) {
      throw new CliError(
        `Could not verify the marked switch for ${label}. Nothing was clicked.`
      );
    }
    return false;
  } catch (error) {
    if (!navigationInterrupted(error)) {
      throw error;
    }
    // Dispatch may already have succeeded. Only the read can be repeated.
    return true;
  }
}
