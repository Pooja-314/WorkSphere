/**
 * Stops a release unless CI passed for this exact commit.
 *
 * Only push runs count: a pull request run tests a merge that was never committed. The newest run
 * decides, so an older success cannot hide a later failure or a run that has not finished.
 */
const {
  GITHUB_API_URL = 'https://api.github.com',
  GITHUB_REPOSITORY,
  GITHUB_TOKEN,
  RELEASE_SHA,
} = process.env;

function stop(reason) {
  console.error(`RELEASE STOPPED: ${reason}`);
  process.exit(1);
}

if (!GITHUB_REPOSITORY || !GITHUB_TOKEN) stop('GITHUB_REPOSITORY and GITHUB_TOKEN must be set');
if (!/^[0-9a-f]{40}$/.test(RELEASE_SHA ?? '')) stop('RELEASE_SHA must be a full commit hash');

const query = new URLSearchParams({ head_sha: RELEASE_SHA, event: 'push', per_page: '100' });
let runs;
try {
  const response = await fetch(
    `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions/workflows/ci.yml/runs?${query}`,
    {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${GITHUB_TOKEN}` },
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!response.ok) stop(`GitHub answered ${response.status} when asked for CI results`);
  runs = (await response.json()).workflow_runs;
} catch (error) {
  stop(`could not read CI results: ${error.message}`);
}
if (!Array.isArray(runs)) stop('GitHub sent an answer without CI results');

// Checked here as well, so an ignored filter can never let another commit through
const [latest] = runs
  .filter((run) => run.head_sha === RELEASE_SHA && run.event === 'push')
  .sort((a, b) => b.run_number - a.run_number);
if (!latest) stop(`CI has not run for commit ${RELEASE_SHA}`);
if (latest.status !== 'completed') stop(`CI run ${latest.id} is still ${latest.status}`);
if (latest.conclusion !== 'success') stop(`CI run ${latest.id} ended with ${latest.conclusion}`);
process.stdout.write(`CI run ${latest.id} passed for ${RELEASE_SHA}.\n`);
