import { resolveActor } from '../src/index.js';

// Pass PRM's githubServices factory and registry operation. Keep the registry
// principal out of GitHub account selection and credentials out of argv.
export async function registryGitHub(
  githubServices,
  {
    registry,
    repository,
    action,
    targets,
    actor,
    resume,
    choice,
    env = process.env,
    appDir,
  }
) {
  const selected = await resolveActor({
    actor,
    resume,
    choice,
    env,
    appDir,
    operation: JSON.stringify([registry, repository, action, targets]),
  });
  if (selected.status === 'selection_required') {
    return selected;
  }
  const { token } = selected.token;
  if (!token) {
    throw new Error('GitHub authentication required');
  }
  // Supplying the token lets PRM retain its retrying fetch and scan handlers.
  return {
    status: 'selected',
    services: githubServices({ token }),
    ghEnv: { ...env, GH_HOST: 'github.com', GH_TOKEN: token },
  };
}
