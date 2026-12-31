import { findSecurityFeature } from './features.js';

// Alerts may implicitly enable the graph. Defer both page controls until
// their prerequisites have been written and verified.
const ids = [
  'private-vulnerability-reporting',
  'vulnerability-alerts',
  'automated-security-fixes',
  'dependency-graph',
  'grouped-security-updates',
];

export function classify(status) {
  if (status.locked) {
    return 'organization-managed';
  }
  if (status.paused && status.state === 'enabled') {
    return 'paused';
  }
  if (status.state !== 'unknown') {
    return status.state;
  }
  if (status.reason === 'pending') {
    return 'pending';
  }
  return 'inaccessible';
}

export function baseline(features) {
  const settings = ids
    .map((id) => features.find((row) => row.id === id))
    .filter(Boolean)
    .map((row) => ({ ...row, condition: row.condition ?? classify(row) }));
  const warnings = settings
    .filter(
      (row) =>
        !['enabled', 'unsupported'].includes(row.condition) &&
        !(row.locked && row.state === 'enabled' && !row.paused)
    )
    .map((row) => `${row.id} ${row.condition}`);
  return {
    settings,
    warnings,
    ready: settings.length === ids.length && !warnings.length,
  };
}

function unsupported(id, metadata) {
  return (
    metadata.archived ||
    metadata.disabled ||
    (id === 'private-vulnerability-reporting' &&
      (metadata.private ||
        ['private', 'internal'].includes(metadata.visibility)))
  );
}

async function applyOne(gateway, feature) {
  try {
    const result = await gateway.setFeature({ feature, enabled: true });
    const after = await gateway.readStatus(feature);
    return {
      ...after,
      result,
      condition: after.state === 'enabled' ? classify(after) : 'pending',
    };
  } catch (error) {
    const after = await gateway.readStatus(feature);
    return {
      ...after,
      condition: error.exitCode === 6 ? 'pending' : classify(after),
      error: error.message,
    };
  }
}

export async function advanced(
  gateway,
  metadata,
  { apply = false, features } = {}
) {
  if (!features) {
    gateway.reset();
  }
  const rows = [];
  for (const id of ids) {
    const feature = findSecurityFeature(id);
    if (unsupported(id, metadata)) {
      rows.push({
        id,
        label: feature.label,
        state: 'unknown',
        source: 'none',
        condition: 'unsupported',
      });
      continue;
    }
    const status =
      features?.find((item) => item.id === id) ??
      (await gateway.readStatus(feature));
    const required = prerequisite(id, feature);
    const blocked =
      required &&
      !rows.some((row) => row.id === required && row.state === 'enabled');
    if (apply && classify(status) === 'disabled' && !blocked) {
      rows.push(await applyOne(gateway, feature));
    } else {
      rows.push({
        ...status,
        ...(blocked && status.state === 'disabled' && { requires: required }),
      });
    }
  }
  return baseline(rows);
}

function prerequisite(id, feature) {
  return (
    feature.requires ??
    (id === 'grouped-security-updates' ? 'automated-security-fixes' : null)
  );
}
