import {
  createProtectionManager,
  createRestClient,
  resolveActor,
  parseArgs,
  EXIT_CODES,
} from '../src/index.js';

// A read-only preview; remove dryRun only when ready to apply the plan.
const {
  flags: { actor, resume, choice },
} = parseArgs(process.argv.slice(2));
const result = await resolveActor({
  operation: 'protect link-foundation --dry-run',
  actor,
  resume,
  choice,
});
if (result.status === 'selection_required') {
  console.log(JSON.stringify(result));
  process.exitCode = EXIT_CODES.SELECTION_REQUIRED;
} else {
  const rest = result.rest ?? createRestClient({ token: result.token.token });
  const manager = createProtectionManager({ rest });
  const plan = await manager.protect(
    { org: 'link-foundation' },
    { dryRun: true }
  );
  for (const entry of plan.repositories) {
    console.log(
      `${entry.repository}: ${entry.action}${entry.reason ? ` (${entry.reason})` : ''}`
    );
  }
}
