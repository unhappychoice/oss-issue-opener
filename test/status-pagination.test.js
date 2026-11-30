import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkCIStatus } from '../dist/checker.js';
import { getOctokit, initOctokit } from '../dist/github.js';

const sha = 'a'.repeat(40);

['failure', 'success', 'pending'].forEach((state) => {
  test(`reads all commit status pages when the last status is ${state}`, async (t) => {
    initOctokit('test-token');
    const octokit = getOctokit();
    t.mock.method(octokit.repos, 'getBranch', async () => ({ data: { commit: { sha, commit: { tree: { sha: 'head-tree' } } } } }));
    t.mock.method(octokit.repos, 'get', async () => ({ data: { default_branch: 'main' } }));
    t.mock.method(octokit.checks, 'listSuitesForRef', async () => ({ data: { total_count: 0 } }));
    t.mock.method(octokit.paginate, 'iterator', async function* () { yield { data: [] }; });
    const requests = [];
    const status = (index, result) => ({
      state: result,
      creator: { id: 42 },
      context: `status-${index}`,
      target_url: `https://ci.example.com/builds/${index}`,
    });
    octokit.hook.wrap('request', async (_request, options) => {
      requests.push(options);
      const secondPage = options.page === 2;
      return {
        status: 200,
        url: `https://api.github.com/repos/owner/repo/commits/${sha}/statuses`,
        headers: {},
        data: secondPage ? [
          { ...status(1, 'failure'), context: 'STATUS-1' },
          ...(state === 'failure' ? [{ ...status(1, 'failure'), context: 'STATUS-1', creator: { id: 43 } }] : []),
          status(101, state),
        ] : Array.from({ length: 100 }, (_, i) => status(i + 1, 'success')),
      };
    });

    assert.deepEqual(await checkCIStatus('owner', 'repo', undefined, new Set()), {
      status: state,
      failedChecks: state === 'failure'
        ? [
          { name: 'STATUS-1', url: 'https://ci.example.com/builds/1', source: 'status', publisherId: 43 },
          { name: 'status-101', url: 'https://ci.example.com/builds/101', source: 'status', publisherId: 42 },
        ]
        : [],
      ...(state === 'success' ? { recovery: { sha, passedChecks: Array.from({ length: 101 }, (_, i) =>
        ({ name: `status-${i + 1}`, source: 'status', publisherId: 42 })) } } : {}),
    });
    assert.equal(requests.length, 2);
    assert.deepEqual(requests.map(({ page, per_page }) => ({ page, per_page })), [
      { page: 1, per_page: 100 },
      { page: 2, per_page: 100 },
    ]);
    requests.forEach(({ url, ref }) => {
      assert.equal(url, '/repos/{owner}/{repo}/commits/{ref}/statuses');
      assert.equal(ref, sha);
    });
  });
});
