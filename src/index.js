/**
 * The gh-manager library surface.
 *
 * The CLI is one consumer of these modules; importing them directly is what
 * makes gh-manager usable from a release script that already knows which
 * packages it publishes.
 */

export { runCli } from './cli/main.js';
export { parseArgs, FLAG_SPECS } from './cli/args.js';
export { DOMAINS, findDomain } from './domains/index.js';
export { CliError, EXIT_CODES, exitCodeForError } from './exit-codes.js';
export {
  DEFAULT_CONFIG,
  CONFIGURABLE_KEYS,
  appPaths,
  ensureAppDir,
  loadStoredConfig,
  resolveAppDir,
  resolveOwner,
  resolveSettings,
  saveStoredConfig,
  writeStoredConfig,
} from './config.js';
export {
  createMatcher,
  globToRegExpSource,
  isOverBroadPattern,
  matchPackageNames,
  resolveTargets,
} from './patterns.js';
export { createRestClient, GitHubApiError } from './github/rest.js';
export { parseRepoSpec, repoSlug } from './github/repo.js';
export { resolveActor } from './github/actor.js';
export { resolveToken } from './github/token.js';
export { createPackageGateway } from './packages/gateway.js';
export { createSecurityGateway } from './security/gateway.js';
export {
  SECURITY_FEATURES,
  SECURITY_FEATURE_IDS,
  findSecurityFeature,
} from './security/features.js';
export {
  describeOperation,
  diffAccess,
  parsePolicy,
  validateRole,
} from './permissions/policy.js';
export { openBrowserSession, withBrowserSession } from './browser/session.js';
export { ROLES, VISIBILITIES } from './browser/selectors.js';

export { createSecretManager } from './secrets/manager.js';
export { createProtectionManager } from './protection/manager.js';
export { createRulesetDrift } from './protection/drift.js';
export {
  compareChecks,
  desiredChecks,
  effectiveChecks,
  GITHUB_ACTIONS_APP_ID,
  isScopedDocument,
} from './protection/scoped.js';
export {
  classifyCheck,
  workflowProducers,
} from './protection/workflow-checks.js';
export { DEFAULT_PROTECTION_RULES } from './protection/policy.js';
export { auditWorkflows } from './secrets/audit.js';
export { githubAppPlan } from './secrets/policy.js';
export {
  createRepoManager,
  createRepoManager as repos,
} from './github/repos.js';
export { createRunManager, createRunManager as runs } from './github/runs.js';
export { JobsUnavailableError } from './github/jobs.js';
export {
  createSecretHealth,
  createSecretHealth as health,
} from './secrets/health.js';
export { createSecretManager as secrets } from './secrets/manager.js';

export { createPagesManager, pagesSource } from './pages/manager.js';
export { createDoctor } from './doctor/manager.js';
export {
  createVariableManager,
  createVariableManager as variables,
} from './variables/manager.js';
export { createRepairVerifier } from './repair/manager.js';
