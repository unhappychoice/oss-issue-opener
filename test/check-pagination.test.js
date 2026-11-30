import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { checkCIStatus } from '../dist/checker.js';
import { getCheckRuns, getOctokit, initOctokit } from '../dist/github.js';

const sha = 'a'.repeat(40);

test('starts suite five while suite one is still paginating', async () => {
  initOctokit('test-token');
  const octokit = getOctokit();
  const suiteIds = [1, 2, 3, 4, 5, 6, 7, 8];
  const slowPageStarted = Promise.withResolvers();
  const releaseSlowPage = Promise.withResolvers();
  const started = [];
  octokit.hook.wrap('request', async (_request, options) => {
    const { url } = octokit.request.endpoint.parse(options);
    const respond = (data, headers = {}) => ({ status: 200, url, headers, data });
    const pageUrl = new URL(url);
    if (pageUrl.pathname.endsWith('/check-suites')) {
      return respond({ total_count: 1001, check_suites: suiteIds.map((id) => ({ id })) });
    }

    const [, suiteId] = pageUrl.pathname.match(/^\/repos\/owner\/repo\/check-suites\/(\d+)\/check-runs$/);
    const page = pageUrl.searchParams.get('page') ?? '1';
    if (page === '1') started.push(Number(suiteId));
    if (suiteId === '1' && page === '2') {
      slowPageStarted.resolve();
      await releaseSlowPage.promise;
    }
    pageUrl.searchParams.set('page', '2');
    return respond({
      total_count: suiteId === '1' ? 2 : 1,
      check_runs: [{ name: `${suiteId}-${page}`, status: 'completed', conclusion: 'success' }],
    }, suiteId === '1' && page === '1' ? { link: `<${pageUrl}>; rel="next"` } : {});
  });

  const scan = Array.fromAsync(getCheckRuns('owner', 'repo', sha));
  await Promise.race([slowPageStarted.promise, scan]);
  await setImmediate();
  const startedWhilePaginating = started.slice();
  releaseSlowPage.resolve();
  const results = await scan;
  assert.ok(startedWhilePaginating.includes(5));
  assert.deepEqual(results.flat().map(({ context }) => context),
    ['1-1', '1-2', ...suiteIds.slice(1).map((id) => `${id}-1`)]);
});

test('shares four suite slots across repositories for the full pagination and yields runs in suite order', async () => {
  initOctokit('test-token');
  const octokit = getOctokit();
  const suiteIds = [4, 3, 2, 1];
  let active = 0;
  let peak = 0;
  octokit.hook.wrap('request', async (_request, options) => {
    const { url } = octokit.request.endpoint.parse(options);
    const respond = (data, headers = {}) => ({ status: 200, url, headers, data });
    const pageUrl = new URL(url);
    if (pageUrl.pathname.endsWith('/check-suites')) {
      return respond({ total_count: 1001, check_suites: suiteIds.map((id) => ({ id })) });
    }

    const [, repo, suiteId] = pageUrl.pathname.match(/^\/repos\/owner\/([^/]+)\/check-suites\/(\d+)\/check-runs$/);
    const page = pageUrl.searchParams.get('page') ?? '1';
    if (page === '1') peak = Math.max(peak, ++active);
    await setTimeout(Number(suiteId) * 10);
    if (page === '2') active--;
    pageUrl.searchParams.set('page', '2');
    return respond({
      total_count: 2,
      check_runs: [{ name: `${repo}-${suiteId}-${page}`, status: 'completed', conclusion: 'success' }],
    }, page === '1' ? { link: `<${pageUrl}>; rel="next"` } : {});
  });

  const repos = ['first', 'second'];
  const results = await Promise.all(repos.map((repo) => Array.fromAsync(getCheckRuns('owner', repo, sha))));
  assert.equal(peak, 4);
  assert.deepEqual(results.map((pages) => pages.flat().map(({ context }) => context)),
    repos.map((repo) => suiteIds.flatMap((id) => [`${repo}-${id}-1`, `${repo}-${id}-2`])));
});

[
  { total: 100, conclusion: 'success', requestCount: 1 },
  { total: 101, conclusion: 'failure', requestCount: 2 },
  { total: 101, conclusion: 'success', requestCount: 2 },
  { total: 101, conclusion: 'action_required', requestCount: 2 },
].forEach(({ total, conclusion, requestCount }) => {
  test(`reads ${total} checks with ${requestCount} API call(s) when the last check is ${conclusion}`, async (t) => {
    initOctokit('test-token');
    const octokit = getOctokit();
    t.mock.method(octokit.repos, 'getBranch', async () => ({ data: { commit: { sha, commit: { tree: { sha: 'head-tree' } } } } }));
    t.mock.method(octokit.repos, 'get', async () => ({ data: { default_branch: 'main' } }));
    t.mock.method(octokit.repos, 'listCommitStatusesForRef', async () => ({ data: [] }));
    const requests = [];
    const firstUrl = `https://api.github.com/repos/owner/repo/commits/${sha}/check-runs?per_page=100`;
    const suiteUrl = firstUrl.replace('/check-runs?', '/check-suites?');
    const nextUrl = `${firstUrl}&page=2`;
    const check = (index, result) => ({
      name: `check-${index}`,
      status: 'completed',
      conclusion: result,
      html_url: `https://github.com/owner/repo/actions/runs/${index}`,
    });
    octokit.hook.wrap('request', async (_request, options) => {
      const { url } = octokit.request.endpoint.parse(options);
      requests.push(url);
      const { searchParams } = new URL(url);
      if (url === suiteUrl) {
        return {
          status: 200, url,
          headers: { link: `<${suiteUrl}&page=2>; rel="next"` },
          data: { total_count: 1000, check_suites: [{ id: 1 }] },
        };
      }
      const pageSize = Number(searchParams.get('per_page') ?? 30);
      const page = Number(searchParams.get('page') ?? 1);
      const start = (page - 1) * pageSize;
      const end = Math.min(start + pageSize, total);
      const nextPage = new URL(url);
      nextPage.searchParams.set('page', String(page + 1));
      return {
        status: 200,
        url,
        headers: end < total ? { link: `<${nextPage}>; rel="next"` } : {},
        data: {
          total_count: total,
          check_runs: Array.from({ length: end - start }, (_, i) => {
            const index = start + i + 1;
            return check(index, index === total ? conclusion : 'success');
          }),
        },
      };
    });

    assert.deepEqual(await checkCIStatus('owner', 'repo'), {
      status: conclusion === 'success' ? 'success' : 'failure',
      failedChecks: conclusion !== 'success'
        ? [{ name: `check-${total}`, url: `https://github.com/owner/repo/actions/runs/${total}`, source: 'check' }]
        : [],
    });
    assert.deepEqual(requests, requestCount === 1 ? [suiteUrl, firstUrl] : [suiteUrl, firstUrl, nextUrl]);
  });
});

test('drops a stale failed check run once a same-named rerun has succeeded', async (t) => {
  initOctokit('test-token');
  const octokit = getOctokit();
  t.mock.method(octokit.repos, 'getBranch', async () => ({ data: { commit: { sha, commit: { tree: { sha: 'head-tree' } } } } }));
  t.mock.method(octokit.repos, 'get', async () => ({ data: { default_branch: 'main' } }));
  t.mock.method(octokit.repos, 'listCommitStatusesForRef', async () => ({ data: [] }));
  t.mock.method(octokit.checks, 'listSuitesForRef', async ({ url }) => ({
    url, headers: {}, data: { total_count: 1, check_suites: [{ id: 9 }] },
  }));
  octokit.hook.wrap('request', async (_request, options) => ({
    status: 200,
    url: options.url,
    headers: {},
    data: {
      total_count: 2,
      check_runs: [
        {
          id: 1, name: 'build', status: 'completed', conclusion: 'failure',
          html_url: 'https://github.com/owner/repo/actions/runs/1', check_suite: { id: 9 },
        },
        {
          id: 2, name: 'build', status: 'completed', conclusion: 'success',
          html_url: 'https://github.com/owner/repo/actions/runs/2', check_suite: { id: 9 },
        },
      ],
    },
  }));

  assert.deepEqual(await checkCIStatus('owner', 'repo'), { status: 'success', failedChecks: [] });
});

test('keeps a failed check run alongside a same-named sibling with a different external_id', async (t) => {
  initOctokit('test-token');
  const octokit = getOctokit();
  t.mock.method(octokit.repos, 'getBranch', async () => ({ data: { commit: { sha, commit: { tree: { sha: 'head-tree' } } } } }));
  t.mock.method(octokit.repos, 'get', async () => ({ data: { default_branch: 'main' } }));
  t.mock.method(octokit.repos, 'listCommitStatusesForRef', async () => ({ data: [] }));
  t.mock.method(octokit.checks, 'listSuitesForRef', async ({ url }) => ({
    url, headers: {}, data: { total_count: 1, check_suites: [{ id: 9 }] },
  }));
  octokit.hook.wrap('request', async (_request, options) => ({
    status: 200,
    url: options.url,
    headers: {},
    data: {
      total_count: 2,
      check_runs: [
        {
          id: 41, name: 'build', status: 'completed', conclusion: 'failure', external_id: 'linux',
          html_url: 'https://github.com/owner/repo/actions/runs/41', check_suite: { id: 7 },
        },
        {
          id: 42, name: 'build', status: 'completed', conclusion: 'success', external_id: 'macos',
          html_url: 'https://github.com/owner/repo/actions/runs/42', check_suite: { id: 7 },
        },
      ],
    },
  }));

  assert.deepEqual(await checkCIStatus('owner', 'repo'), {
    status: 'failure',
    failedChecks: [{ name: 'build', url: 'https://github.com/owner/repo/actions/runs/41', source: 'check' }],
  });
});

test('indexes same-named checks across pages and preserves the order of surviving runs', async (t) => {
  initOctokit('test-token');
  const octokit = getOctokit();
  t.mock.method(octokit.checks, 'listSuitesForRef', async ({ url }) => ({
    url, headers: {}, data: { total_count: 1, check_suites: [{ id: 9 }] },
  }));
  let identityReads = 0;
  const check = (label, fields = {}) => ({
    name: 'build', status: 'completed', conclusion: 'success',
    html_url: `https://github.com/owner/repo/actions/runs/${label}`, check_suite: { id: 9 }, ...fields,
  });
  const siblings = Array.from({ length: 994 }, (_, index) => ({
    ...check(index, { id: index + 10 }),
    get external_id() {
      identityReads++;
      return `job-${index}`;
    },
  }));
  const ambiguous = check('ambiguous', { external_id: 'job-0' });
  const otherName = check('lint', { name: 'lint', external_id: 'job-0' });
  const latest = check('rerun', { id: 2000, external_id: 'job-0' });
  const anonymous = check('anonymous-rerun', { id: 2, external_id: '' });
  const runs = [siblings[0], ambiguous, otherName, check('anonymous', { id: 1 }), ...siblings.slice(1),
    latest, anonymous, check('stale', { id: 9, external_id: 'job-0' })];
  octokit.hook.wrap('request', async (_request, options) => {
    const { url } = options;
    const next = new URL(url);
    const page = Number(next.searchParams.get('page') ?? 1);
    const end = page * 100;
    next.searchParams.set('page', String(page + 1));
    return {
      status: 200, url, headers: end < runs.length ? { link: `<${next}>; rel="next"` } : {},
      data: { total_count: runs.length, check_runs: runs.slice(end - 100, end) },
    };
  });

  const results = await Array.fromAsync(getCheckRuns('owner', 'repo', sha));
  assert.deepEqual(results.flat().map(({ url }) => url),
    [ambiguous, ...siblings.slice(1), latest, anonymous, otherName].map(({ html_url }) => html_url));
  assert.ok(identityReads <= runs.length, `Read external identities ${identityReads} times`);
});

[
  ['reports a failed check on the oldest of 1,001 check suites', false],
  ['preserves an earlier failed check when a later page in its suite fails', true],
].forEach(([name, failLaterPage]) => {
  test(name, async (t) => {
    initOctokit('test-token');
    const octokit = getOctokit();
    t.mock.method(octokit.repos, 'listCommitStatusesForRef', async () => ({ data: [] }));
    const pageError = Object.assign(new Error('Check run page unavailable'), { status: 503 });
    const suites = Array.from({ length: 1001 }, (_, i) => ({ id: 1001 - i }));
    const suitePages = [];
    const firstPageSuiteIds = [];
    const success = { name: 'build', status: 'completed', conclusion: 'success' };
    const failure = {
      name: 'oldest-build', status: 'completed', conclusion: 'failure',
      html_url: 'https://github.com/owner/repo/actions/runs/1',
    };

    octokit.hook.wrap('request', async (_request, options) => {
      const { url } = octokit.request.endpoint.parse(options);
      const next = new URL(url);
      const size = Number(next.searchParams.get('per_page'));
      const page = Number(next.searchParams.get('page') ?? 1);
      const start = (page - 1) * size;
      const end = start + size;
      const commit = `/repos/owner/repo/commits/${sha}`;
      const respond = (key, items) => {
        next.searchParams.set('page', String(page + 1));
        return {
          status: 200, url,
          headers: end < items.length ? { link: `<${next}>; rel="next"` } : {},
          data: { total_count: items.length, [key]: items.slice(start, end) },
        };
      };

      if (next.pathname === `${commit}/check-suites`) {
        suitePages.push({ page, size });
        return respond('check_suites', suites);
      }
      if (next.pathname === `${commit}/check-runs`) return respond('check_runs', suites.slice(0, 1000).map(() => success));
      const suiteId = Number(next.pathname.match(/^\/repos\/owner\/repo\/check-suites\/(\d+)\/check-runs$/)?.[1]);
      assert.ok(suiteId >= 1 && suiteId <= 1001, `Unexpected request: ${url}`);
      if (suiteId > 901) firstPageSuiteIds.push(suiteId);
      if (suiteId !== 1) return respond('check_runs', [success]);
      if (failLaterPage && page === 2) throw pageError;
      const runs = failLaterPage ? [failure, ...Array(100).fill(success)] : [...Array(100).fill(success), failure];
      return respond('check_runs', runs);
    });

    const getHead = async () => ({ status: 'found', head: { sha, treeSha: 'head-tree' } });
    assert.deepEqual(await checkCIStatus('owner', 'repo', getHead), {
      status: 'failure',
      failedChecks: [{ name: failure.name, url: failure.html_url, source: 'check' }],
      ...(failLaterPage ? { endpointErrors: [pageError] } : {}),
    });
    assert.deepEqual(suitePages, Array.from({ length: 11 }, (_, index) => ({ page: index + 1, size: 100 })));
    assert.deepEqual(firstPageSuiteIds, suites.slice(0, 100).map(({ id }) => id));
  });
});

test('preserves the original HTTP 409 error after falling back to ref-level check runs', async (t) => {
  initOctokit('test-token');
  const octokit = getOctokit();
  t.mock.method(octokit.repos, 'listCommitStatusesForRef', async () => ({ data: [] }));
  const error = Object.assign(new Error('Check suite listing unavailable'), { status: 409 });
  const paths = [];
  octokit.hook.wrap('request', async (_request, options) => {
    const { url } = octokit.request.endpoint.parse(options);
    const { pathname } = new URL(url);
    paths.push(pathname);
    if (pathname.endsWith('/check-suites')) throw error;
    assert.ok(pathname.endsWith('/check-runs'), url);
    return { status: 200, url, headers: {}, data: { total_count: 0, check_runs: [] } };
  });

  const getHead = async () => ({ status: 'found', head: { sha, treeSha: 'head-tree' } });
  const result = await checkCIStatus('owner', 'repo', getHead);
  assert.equal(result.status, 'incomplete');
  assert.equal(result.endpointErrors.length, 1);
  assert.equal(result.endpointErrors[0], error);
  assert.deepEqual(paths, [
    `/repos/owner/repo/commits/${sha}/check-suites`,
    `/repos/owner/repo/commits/${sha}/check-runs`,
  ]);
});
