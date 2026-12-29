import { createRestClient, createRunManager } from '../src/index.js';

// Read only the selected job chains. No provider or registry assumptions.
const [repo, id, ...jobNames] = process.argv.slice(2);
const rest = createRestClient({
  token: process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN,
  readRetries: 1,
});
const progress = await createRunManager({ rest }).progress(repo, Number(id), {
  jobNames,
});
console.log(JSON.stringify(progress, null, 2));
