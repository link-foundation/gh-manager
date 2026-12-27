import { CliError, EXIT_CODES } from '../exit-codes.js';
import { sameValue } from './policy.js';

export function ownedBy(rule, scope) {
  const source = scope.org ?? `${scope.repo.owner}/${scope.repo.name}`;
  return (
    rule.source_type === (scope.org ? 'Organization' : 'Repository') &&
    rule.source?.toLowerCase() === source.toLowerCase()
  );
}

export function denied(error) {
  return (
    error.exitCode === EXIT_CODES.AUTH ||
    (error.status >= 400 && error.status < 500 && error.status !== 408)
  );
}

function checkAcknowledgement(saved, entry, scope, id) {
  if (
    !Number.isSafeInteger(saved?.id) ||
    saved.id <= 0 ||
    (saved.name !== undefined && saved.name !== entry.after.name) ||
    (saved.target !== undefined && saved.target !== entry.after.target) ||
    (saved.source !== undefined && !ownedBy(saved, scope)) ||
    (id !== undefined && saved.id !== id)
  ) {
    throw new CliError('Invalid ruleset acknowledgement.');
  }
}

// An acknowledgement may be lost after a successful write. Only a unique,
// exact match owned by this scope can establish the intended state again.
export async function saveRuleset(api, entry, scope, id) {
  const base = api.base(scope);
  const target = id === undefined ? base : `${base}/${id}`;
  const method = id === undefined ? 'POST' : 'PUT';
  const attempt = { method, target, id, outcome: 'unknown' };
  entry.rulesetWrite = attempt;
  try {
    const saved = await api.send(target, { method, body: entry.after });
    checkAcknowledgement(saved, entry, scope, id);
    attempt.id = saved.id;
    attempt.outcome = 'acknowledged';
  } catch (error) {
    if (denied(error)) {
      attempt.outcome = 'rejected';
      throw error;
    }
    const current = await api
      .reconcile((reader) => reader.rulesets(scope))
      .catch(() => []);
    api.log?.debug(
      `Reconciling ${method} ${target} after missing or invalid acknowledgement.`
    );
    const matches = current.filter(
      (rule) =>
        (id === undefined || rule.id === id) &&
        ownedBy(rule, scope) &&
        Object.entries(entry.after).every(([key, value]) =>
          sameValue(rule[key], value)
        )
    );
    if (matches.length !== 1) {
      const status = error.status ? ` (HTTP ${error.status})` : '';
      throw new CliError(
        `Unknown outcome of ${method} ${target}${status}. Check GitHub before retrying.`,
        error.status ? EXIT_CODES.FAILURE : EXIT_CODES.VERIFICATION_FAILED
      );
    }
    attempt.outcome = 'reconciled';
    attempt.id = matches[0].id;
  }
  entry.changed = true;
  return attempt.id;
}
