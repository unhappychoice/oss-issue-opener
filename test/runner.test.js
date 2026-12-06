import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { runChecks } from '../dist/runner.js';
import { checkCIStatus, checkPendingRelease } from '../dist/checker.js';
import { getOctokit, listOrgRepos, MAX_MANIFEST_BYTES, MAX_REPOSITORY_MANIFEST_BYTES } from '../dist/github.js';
import { detectProjectTypes } from '../dist/project-type.js';
import { commitSha, initMockOctokit, mockCheckRunIterator, mockCommitFiles, mockPublicRepository, npmLockResponse, publicRepository } from './helpers/github.mjs';

beforeEach(() => {
  mock.method(console, 'log', () => {});
  mock.method(console, 'error', () => {});
});
afterEach(() => mock.restoreAll());

const setup = (overrides = {}) => {
  const batches = [];
  const checked = [];
  const deps = {
    listOrgRepos: async function* (org) {
      if (org === 'unhappychoice') yield* ['first', 'broken', 'last'].map((repo) => ({ fullName: `owner/${repo}` }));
    },
    detectProjectTypes: async () => ['node'],
    checkCIStatus: async (_owner, repo) => {
      checked.push(repo);
      return { status: 'failure', failedChecks: [] };
    },
    checkPendingRelease: async () => ({
      status: 'pending', changedSources: ['src/example.ts'], dependencyUpdates: [], compareUrl: 'https://example.com/compare', release: { tag: 'v1' },
    }),
    createIssuesInBatch: async (issues) => { batches.push(issues); },
    ...overrides,
  };
  return { deps, batches, checked };
};

const expectFailures = async (deps, expected) => {
  await assert.rejects(runChecks(deps), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors.map(({ message, cause }) => [message, cause]), expected);
    return true;
  });
};

[
  ['repository metadata', 'get', 503],
  ['listed branch head', 'getBranch', 503],
  ['repository metadata', 'get', 404, 'no-branch', 'no-branch'],
  ['repository metadata without a default branch', 'get', 200, 'no-branch', 'no-branch'],
  ['listed branch head', 'getBranch', 404, 'no-ci', 'no-head'],
].forEach(([lookup, method, status, ciStatus, releaseStatus]) => {
  test(`handles HTTP ${status} from the shared ${lookup} lookup with a release baseline`, async () => {
    const cause = Object.assign(new Error(`HTTP ${status}`), { status });
    initMockOctokit('test-token');
    const { repos } = getOctokit();
    const request = mock.method(repos, method, async () => {
      if (status === 200) return { data: { default_branch: null } };
      throw cause;
    });
    const refresh = method === 'getBranch'
      ? mock.method(repos, 'get', async () => ({ data: { default_branch: 'main' } }))
      : undefined;
    mock.method(repos, 'listReleases', async () => ({ data: [{ tag_name: 'v1' }] }));
    const repository = method === 'get' ? { fullName: 'owner/repo' } : { fullName: 'owner/repo', defaultBranch: 'main' };
    const { deps, batches } = setup({
      listOrgRepos: async function* (org) {
        if (org === 'unhappychoice') yield repository;
      },
      checkCIStatus,
      checkPendingRelease,
    });

    if (status === 503) {
      await assert.rejects(runChecks(deps), (error) => {
        assert.ok(error instanceof AggregateError);
        assert.deepEqual(error.errors.map(({ message }) => message).sort(), [
          'Failed owner/repo: CI investigation', 'Failed owner/repo: release investigation',
        ]);
        error.errors.forEach((failure) => assert.equal(failure.cause, cause));
        return true;
      });
    } else {
      await runChecks(deps);
      const logs = console.log.mock.calls.map(({ arguments: [line] }) => line.trim());
      assert.ok(logs.includes(`⚪ CI: ${ciStatus}`));
      assert.ok(logs.includes(`⚪ Release: ${releaseStatus}`));
      assert.equal(console.error.mock.callCount(), 0);
    }

    assert.equal(request.mock.callCount(), 1);
    if (refresh) assert.equal(refresh.mock.callCount(), status === 404 ? 1 : 0);
    if (method === 'get') assert.equal(repos.getBranch.mock.callCount(), 0);
    assert.equal(repos.getCommit.mock.callCount(), 0);
    assert.deepEqual(batches, []);
    assert.ok(console.log.mock.calls.every(({ arguments: [line] }) => !line.includes('Release: up to date')));
  });
});

test('preserves GitHub read failures and waits for the remaining notifications', async () => {
  const checksFailure = new Error('Check runs HTTP 503');
  const statusesFailure = new Error('Commit statuses HTTP 503');
  const releasesFailure = new Error('Releases HTTP 503');
  initMockOctokit('test-token');
  const client = getOctokit();
  mock.method(client.repos, 'getBranch', async ({ repo }) => ({ data: { commit: { sha: headSha(repo), commit: { tree: { sha: 'head-tree' } } } } }));
  mock.method(client.repos, 'get', async () => ({ data: { default_branch: 'main' } }));
  mock.method(client.repos, 'listCommitStatusesForRef', async ({ repo }) => {
    if (repo === 'last') throw statusesFailure;
    return { data: [{ state: 'failure', context: 'build' }] };
  });
  mockCheckRunIterator(mock, async function* (_route, { repo }) {
    if (repo === 'broken') throw checksFailure;
    yield { data: repo === 'last' ? [{ status: 'completed', conclusion: 'failure', name: 'test suite' }] : [] };
  });
  mock.method(client.repos, 'listReleases', async ({ repo }) => {
    if (repo === 'first') throw releasesFailure;
    return { data: [{ tag_name: 'v1' }] };
  });
  mock.method(client.repos, 'compareCommits', async () => ({ data: {
    files: [{ filename: 'src/example.ts' }], commits: [],
  } }));
  const { deps, batches } = setup({ checkCIStatus, checkPendingRelease });
  const submit = deps.createIssuesInBatch;
  deps.createIssuesInBatch = async (issues) => {
    await new Promise((resolve) => setImmediate(resolve));
    await submit(issues);
  };

  await assert.rejects(runChecks(deps), (error) => {
    assert.ok(error instanceof AggregateError);
    const causes = new Map(error.errors.map(({ message, cause }) => [message, cause]));
    assert.equal(error.errors.length, 3);
    assert.equal(causes.get('Failed owner/broken: CI investigation'), checksFailure);
    assert.equal(causes.get('Failed owner/last: CI investigation'), statusesFailure);
    assert.equal(causes.get('Failed owner/first: release investigation'), releasesFailure);
    assert.deepEqual(batches.map((issues) => issues.map(({ repo, type }) => [repo, type])), [[
      ['owner/first', 'ci-failure'],
      ['owner/broken', 'ci-failure'], ['owner/broken', 'pending-release'],
      ['owner/last', 'ci-failure'], ['owner/last', 'pending-release'],
    ]]);
    assert.match(batches[0].find(({ repo, type }) => repo === 'owner/broken' && type === 'ci-failure').body, /build/);
    assert.match(batches[0].find(({ repo, type }) => repo === 'owner/last' && type === 'ci-failure').body, /test suite/);
    return true;
  });
});

test('creates accumulated and same-repository CI notifications after a comparison failure', async () => {
  const cause = new Error('comparison HTTP 404');
  initMockOctokit('test-token');
  mock.method(getOctokit().repos, 'get', async () => ({ data: { default_branch: 'main' } }));
  mock.method(getOctokit().repos, 'listReleases', async () => ({ data: [{ tag_name: 'v1' }] }));
  const compared = [];
  mock.method(getOctokit().repos, 'compareCommits', async ({ repo }) => {
    compared.push(repo);
    if (repo === 'broken') throw cause;
    return { data: { files: [{ filename: 'src/example.ts' }], commits: [] } };
  });
  const { deps, batches, checked } = setup({ checkPendingRelease });

  await expectFailures(deps, [['Failed owner/broken: release investigation', cause]]);

  assert.deepEqual(checked, ['first', 'broken', 'last']);
  assert.deepEqual(compared, ['first', 'broken', 'last']);
  assert.deepEqual(batches.map((issues) => issues.map(({ repo, type }) => [repo, type])), [[
    ['owner/first', 'ci-failure'], ['owner/first', 'pending-release'],
    ['owner/broken', 'ci-failure'],
    ['owner/last', 'ci-failure'], ['owner/last', 'pending-release'],
  ]]);
  assert.equal(console.error.mock.calls[0].arguments[1], cause);
});

test('runs the CI and release investigations for a repository concurrently', async () => {
  let resolveCI;
  let releaseStartedBeforeCIFinished = false;
  const { deps } = setup({
    listOrgRepos: async function* (org) {
      if (org === 'unhappychoice') yield { fullName: 'owner/repo' };
    },
    checkCIStatus: async () => new Promise((resolve) => {
      resolveCI = () => resolve({ status: 'success', failedChecks: [] });
    }),
    detectProjectTypes: async () => {
      releaseStartedBeforeCIFinished = resolveCI !== undefined;
      resolveCI();
      return ['node'];
    },
    checkPendingRelease: async (_owner, _repo, getProjectTypes) => {
      await getProjectTypes();
      return { status: 'up-to-date' };
    },
  });

  await runChecks(deps);

  assert.equal(releaseStartedBeforeCIFinished, true);
});

test('still checks releases when CI investigation fails', async () => {
  const cause = new Error('CI unavailable');
  const { deps, batches } = setup({ checkCIStatus: async () => { throw cause; } });

  await expectFailures(deps, ['first', 'broken', 'last'].map((repo) => [
    `Failed owner/${repo}: CI investigation`, cause,
  ]));

  assert.deepEqual(batches[0].map(({ type }) => type), Array(3).fill('pending-release'));
});

test('preserves CI notifications when project detection fails', async () => {
  const cause = new Error('Project detection unavailable');
  const repos = stubInvestigations();
  mock.method(repos, 'get', async () => ({ data: { default_branch: 'main' } }));
  mock.method(repos, 'compareCommits', async () => ({ data: {
    files: [{ filename: 'src/example.ts' }], commits: [],
  } }));
  const { deps, batches, checked } = setup({
    detectProjectTypes: async () => { throw cause; },
    checkPendingRelease,
  });

  await expectFailures(deps, ['first', 'broken', 'last'].map((repo) => [
    `Failed owner/${repo}: release investigation`, cause,
  ]));

  assert.deepEqual(checked, ['first', 'broken', 'last']);
  assert.deepEqual(batches[0].map(({ type }) => type), Array(3).fill('ci-failure'));
});

test('continues other organizations and reports investigation and batch failures together', async () => {
  const lookup = new Error('Repository lookup unavailable');
  const comparison = new Error('Comparison unavailable');
  const creation = new Error('Issue creation unavailable');
  const organizations = [];
  const { deps } = setup({
    listOrgRepos: async function* (org) {
      organizations.push(org);
      if (org === 'unhappychoice') throw lookup;
      if (org === 'irasutoya-tools') yield { fullName: 'owner/repo' };
    },
    checkPendingRelease: async () => { throw comparison; },
    createIssuesInBatch: async (issues) => {
      assert.equal(issues[0].type, 'ci-failure');
      throw creation;
    },
  });

  await expectFailures(deps, [
    ['Failed unhappychoice: repository investigation', lookup],
    ['Failed owner/repo: release investigation', comparison],
    ['Failed issue batch creation', creation],
  ]);
  assert.deepEqual(organizations, ['unhappychoice', 'irasutoya-tools', 'bitflyer-tools', 'circleci-tools']);
});

test('completes successfully when investigations and creation succeed', async () => {
  const { deps, batches } = setup();
  await runChecks(deps);
  assert.equal(batches[0].length, 6);
});

test('pauses a large repository listing when the scan buffer fills and resumes when a scan completes', async () => {
  const repoCount = 5000;
  let listed = 0;
  let started = 0;
  const finishFirstScan = Promise.withResolvers();
  const finishOtherScans = Promise.withResolvers();
  const { deps } = setup({
    listOrgRepos: async function* (org) {
      if (org !== 'unhappychoice') return;
      for (let index = 0; index < repoCount; index++) {
        listed++;
        yield { fullName: `owner/repo-${index}` };
      }
    },
    checkCIStatus: async (_owner, repo) => {
      started++;
      await (repo === 'repo-0' ? finishFirstScan.promise : finishOtherScans.promise);
      return { status: 'success' };
    },
    checkPendingRelease: async () => ({ status: 'up-to-date' }),
  });

  const result = runChecks(deps);
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(listed, 16);
    assert.equal(started, 8);

    finishFirstScan.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(listed, 17);
    assert.equal(started, 9);
  } finally {
    finishFirstScan.resolve();
    finishOtherScans.resolve();
    await result;
  }
  assert.equal(started, repoCount);
});

test('scans repositories during pagination and drains queued scans after a listing failure', async () => {
  initMockOctokit('test-token');
  const client = getOctokit();
  const listingFailure = new Error('Repository listing page 3 HTTP 503');
  const names = Array.from({ length: 10 }, (_, index) => `owner/repo-${index}`);
  const firstPage = names.slice(0, 8);
  const pageTwoRequested = Promise.withResolvers();
  const pageTwo = Promise.withResolvers();
  const finishScans = Promise.withResolvers();
  mock.method(client.users, 'getByUsername', async () => ({ data: { type: 'User' } }));
  mock.method(client.paginate, 'iterator', async function* (_route, { username }) {
    if (username !== 'unhappychoice') return;
    yield { data: firstPage.map((full_name, index) => ({ id: index + 1, full_name, default_branch: 'main' })) };
    pageTwoRequested.resolve();
    await pageTwo.promise;
    yield { data: names.slice(8).map((full_name, index) => ({ id: index + 9, full_name, default_branch: 'main' })) };
    throw listingFailure;
  });

  const started = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const { deps, batches } = setup({
    listOrgRepos,
    checkCIStatus: async (owner, repo) => {
      started.push(`${owner}/${repo}`);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await finishScans.promise;
      inFlight--;
      return { status: 'failure', failedChecks: [] };
    },
    checkPendingRelease: async () => ({ status: 'up-to-date' }),
  });

  const result = expectFailures(deps, [['Failed unhappychoice: repository investigation', listingFailure]]);
  try {
    await pageTwoRequested.promise;
    assert.deepEqual(started, firstPage);
    pageTwo.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(console.error.mock.calls[0]?.arguments[1], listingFailure);
    assert.deepEqual(started, firstPage);
    assert.deepEqual(batches, []);
  } finally {
    pageTwo.resolve();
    finishScans.resolve();
    await result;
  }
  assert.equal(maxInFlight, 8);
  assert.deepEqual(batches.map((issues) => issues.map(({ repo }) => repo)), [names]);
});

test('reports failures even when there are no notifications to create', async () => {
  const cause = new Error('Comparison unavailable');
  const create = mock.fn();
  const { deps } = setup({
    checkCIStatus: async () => ({ status: 'success', failedChecks: [] }),
    checkPendingRelease: async () => { throw cause; },
    createIssuesInBatch: create,
  });
  await expectFailures(deps, ['first', 'broken', 'last'].map((repo) => [
    `Failed owner/${repo}: release investigation`, cause,
  ]));
  assert.equal(create.mock.callCount(), 0);
});

const headSha = (repo) => Buffer.from(repo).toString('hex').padEnd(40, '0');

const stubInvestigations = (releases = [{ tag_name: 'v1' }]) => {
  initMockOctokit('test-token');
  const client = getOctokit();
  mock.method(client.repos, 'listReleases', async () => ({ data: releases }));
  mock.method(client.repos, 'getBranch', async ({ repo }) => ({ data: { commit: { sha: headSha(repo), commit: { tree: { sha: 'head-tree' } } } } }));
  mock.method(client.repos, 'listCommitStatusesForRef', async () => ({ data: [
    { state: 'failure', context: 'build', target_url: 'https://example.com/build' },
  ] }));
  mockCheckRunIterator(mock, async function* () { yield { data: [] }; });
  return client.repos;
};

for (const outcome of ['complete', 'request failed', 'truncated', 'incomplete entry']) {
  test(`handles a capped root listing when the pinned tree is ${outcome}`, async () => {
    const repos = stubInvestigations();
    const entries = Array.from({ length: 1000 }, (_, index) => ({
      name: index === 0 ? 'go.mod' : `directory-${index}`, type: 'dir',
    }));
    const failure = new Error('Root tree request failed');
    mockCommitFiles(mock, ['package-lock.json']);
    mock.method(repos, 'compareCommits', async () => ({ data: {
      files: [{ filename: 'package-lock.json' }],
      commits: [{ sha: 'bump', commit: { message: 'Bump runtime from 1.0 to 1.1' } }],
    } }));
    const content = mock.method(repos, 'getContent', async ({ path, ref }) => {
      if (path === 'package-lock.json') return npmLockResponse(ref, 'v1', { runtime: '1.0' }, { runtime: '1.1' });
      assert.equal(ref, headSha('repo'));
      if (path === '') return { data: entries };
      assert.equal(path, 'package.json');
      return { data: '{"dependencies":{"runtime":"1.1"}}' };
    });
    const tree = mock.method(getOctokit().git, 'getTree', async () => {
      if (outcome === 'request failed') throw failure;
      return { data: {
        truncated: outcome === 'truncated',
        tree: [
          ...entries.map(({ name }) => ({ path: name, type: 'tree' })),
          { path: outcome === 'incomplete entry' ? undefined : 'package.json', type: 'blob' },
        ],
      } };
    });
    const { deps, batches } = setup({
      listOrgRepos: async function* (org) {
        if (org === 'unhappychoice') yield { fullName: 'owner/repo', defaultBranch: 'main' };
      },
      checkCIStatus: async () => ({ status: 'success', failedChecks: [] }),
      checkPendingRelease,
      detectProjectTypes,
    });

    if (outcome === 'complete') {
      await runChecks(deps);
      assert.equal(batches[0].length, 1);
      assert.equal(batches[0][0].type, 'pending-release');
      assert.match(batches[0][0].body, /runtime.*1\.0.*->.*1\.1/);
      assert.ok(console.log.mock.calls.some(({ arguments: [line] }) => line.endsWith('Types: node')));
    } else {
      await assert.rejects(runChecks(deps), (error) => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.errors.length, 1);
        const [{ message, cause }] = error.errors;
        assert.equal(message, 'Failed owner/repo: release investigation');
        if (outcome === 'request failed') assert.equal(cause, failure);
        else assert.match(cause.message, outcome === 'truncated' ? /truncated tree/ : /incomplete tree entry/);
        return true;
      });
      assert.deepEqual(batches, []);
      assert.ok(console.log.mock.calls.every(({ arguments: [line] }) => !line.includes('Release: up to date')));
    }

    assert.deepEqual(tree.mock.calls.map(({ arguments: [params] }) => params),
      [{ owner: 'owner', repo: 'repo', tree_sha: 'head-tree' }]);
    assert.deepEqual(content.mock.calls.map(({ arguments: [{ path }] }) => path),
      outcome === 'complete' ? ['', 'package.json', 'package-lock.json', 'package-lock.json'] : ['']);
  });
}

test('shares the replacement branch head after the listed branch disappears', async () => {
  const repos = stubInvestigations();
  const head = commitSha('main');
  const metadata = mock.method(repos, 'get', async () => ({ data: { default_branch: 'main' } }));
  const branches = mock.method(repos, 'getBranch', async ({ branch }) => {
    if (branch === 'old') throw Object.assign(new Error('HTTP 404'), { status: 404 });
    return { data: { commit: { sha: head, commit: { tree: { sha: 'head-tree' } } } } };
  });
  const comparison = mock.method(repos, 'compareCommits', async () => ({ data: { files: [], commits: [] } }));
  const { deps } = setup({
    listOrgRepos: async function* (org) {
      if (org === 'unhappychoice') yield { fullName: 'owner/repo', defaultBranch: 'old' };
    },
    checkCIStatus,
    checkPendingRelease,
  });

  await runChecks(deps);

  assert.equal(metadata.mock.callCount(), 1);
  assert.deepEqual(branches.mock.calls.map(({ arguments: [{ branch }] }) => branch), ['old', 'main']);
  assert.deepEqual(repos.listCommitStatusesForRef.mock.calls.map(({ arguments: [{ ref }] }) => ref), [head]);
  assert.deepEqual(getOctokit().paginate.iterator.mock.calls
    .filter(({ arguments: [route] }) => route === getOctokit().checks.listForRef)
    .map(({ arguments: [_, { ref }] }) => ref), [head]);
  assert.deepEqual(comparison.mock.calls.map(({ arguments: [params] }) => params.head), [head]);
});

test('shares default branch heads per repository and refreshes them on each scan', async () => {
  const repos = stubInvestigations();
  let branch = 'main';
  const lookup = mock.method(repos, 'get', async () => ({ data: { default_branch: branch } }));
  const getBranch = mock.method(repos, 'getBranch', async ({ repo, branch }) => {
    const sha = commitSha(`${repo}/${branch}`);
    return { data: { commit: { sha, commit: { tree: { sha: `${sha}-tree` } } } } };
  });
  const compared = mock.method(repos, 'compareCommits', async ({ page }) => ({ data: page === 1 ? {
    files: Array.from({ length: 300 }, (_, index) => ({ filename: `docs/${index}.md` })),
    merge_base_commit: { commit: { tree: { sha: 'merge-base-tree' } } },
    commits: Array.from({ length: 100 }, (_, index) => ({ sha: `commit-${index}`, commit: { message: 'docs: update' } })),
  } : { commits: [] } }));
  const trees = mock.method(getOctokit().git, 'getTree', async ({ tree_sha }) => ({ data: {
    truncated: false,
    tree: tree_sha === 'merge-base-tree' ? [] : [{ path: 'src/example.ts', type: 'blob', mode: '100644', sha: 'new' }],
  } }));
  const { deps, batches } = setup({ checkCIStatus, checkPendingRelease });

  await runChecks(deps);
  branch = 'next';
  await runChecks(deps);

  assert.deepEqual(lookup.mock.calls.map(({ arguments: [params] }) => params),
    [...Array(2)].flatMap(() => ['first', 'broken', 'last'].map((repo) => ({ owner: 'owner', repo }))));
  const expectedHeads = ['main', 'next'].flatMap((branch) => ['first', 'broken', 'last'].map((repo) => commitSha(`${repo}/${branch}`)));
  assert.equal(getBranch.mock.callCount(), expectedHeads.length);
  assert.deepEqual(repos.getCommit.mock.calls.map(({ arguments: [{ ref }] }) => ref), Array(6).fill('refs/tags/v1'));
  assert.deepEqual(repos.listCommitStatusesForRef.mock.calls.map(({ arguments: [{ ref }] }) => ref), expectedHeads);
  assert.deepEqual(getOctokit().paginate.iterator.mock.calls
    .filter(({ arguments: [route] }) => route === getOctokit().checks.listForRef)
    .map(({ arguments: [_, { ref }] }) => ref), expectedHeads);
  const pages = compared.mock.calls.map(({ arguments: [{ head, page }] }) => [head, page]);
  assert.deepEqual(pages.filter(([, page]) => page === 1), expectedHeads.map((head) => [head, 1]));
  assert.deepEqual(pages.filter(([, page]) => page === 2).map(([head]) => head).sort(), [...expectedHeads].sort());
  assert.deepEqual(trees.mock.calls.map(({ arguments: [{ tree_sha }] }) => tree_sha),
    expectedHeads.flatMap((head) => ['merge-base-tree', `${head}-tree`]));
  batches.forEach((issues, scan) => {
    assert.equal(issues.length, 6);
    issues.filter(({ type }) => type === 'ci-failure').forEach(({ body }) => {
      assert.ok(body.includes('[build](https://example.com/build)'));
    });
    issues.filter(({ type }) => type === 'pending-release').forEach(({ body, repo }) => {
      assert.ok(body.includes('src/example.ts'));
      assert.ok(body.includes(`/compare/${commitSha('refs/tags/v1')}...${commitSha(`${repo.split('/')[1]}/${scan === 0 ? 'main' : 'next'}`)}`));
    });
  });
});

test('submits unrelated alerts when gemspecs exceed the repository manifest budget', async () => {
  const repos = stubInvestigations();
  mock.method(repos, 'get', async () => ({ data: { ...publicRepository, default_branch: 'main' } }));
  const countAtLimit = MAX_REPOSITORY_MANIFEST_BYTES / MAX_MANIFEST_BYTES;
  const names = Array.from({ length: countAtLimit * 4 }, (_, index) => ({ name: `gem-${index}.gemspec` }));
  const chunk = new TextEncoder().encode('#'.padEnd(MAX_MANIFEST_BYTES));
  mockCommitFiles(mock, ['Gemfile.lock']);
  mock.method(repos, 'compareCommits', async ({ repo }) => ({ data: repo === 'broken'
    ? { files: [{ filename: 'Gemfile.lock' }], commits: [{ sha: 'bump', commit: { message: 'Bump rack from 1 to 2' } }] }
    : { files: [], commits: [] } }));
  const contents = mock.method(repos, 'getContent', async ({ path }) => ({ data: path === '' ? names
    : new ReadableStream({
      start(stream) {
        stream.enqueue(chunk);
        stream.close();
      },
    }) }));
  const { deps, batches } = setup({
    checkPendingRelease,
    detectProjectTypes,
    checkCIStatus: async (_owner, repo) => ({
      status: repo === 'last' ? 'failure' : 'success', failedChecks: [],
    }),
  });

  await assert.rejects(runChecks(deps), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 1);
    assert.equal(error.errors[0].message, 'Failed owner/broken: release investigation');
    assert.match(error.errors[0].cause.message, /Manifest budget exceeded for owner\/broken/);
    return true;
  });

  assert.deepEqual(batches.map((batch) => batch.map(({ title }) => title)), [['[CI Failure] owner/last']]);
  assert.ok(contents.mock.callCount() > countAtLimit + 1);
  assert.ok(contents.mock.callCount() < names.length + 1);
});

test('shares the default branch when release comparison is empty', async () => {
  const repos = stubInvestigations();
  const lookup = mock.method(repos, 'get', async () => ({ data: { default_branch: 'main' } }));
  mock.method(repos, 'compareCommits', async () => ({ data: { files: [], commits: [] } }));
  const contents = mock.method(repos, 'getContent', async () => ({ data: [{ name: 'package.json' }] }));
  const { deps, batches } = setup({ checkCIStatus, checkPendingRelease, detectProjectTypes });

  await runChecks(deps);

  assert.equal(lookup.mock.callCount(), 3);
  assert.equal(contents.mock.callCount(), 0);
  assert.ok(console.log.mock.calls.every(({ arguments: [line] }) => !line.includes('Types:')));
  assert.deepEqual(batches[0].map(({ type }) => type), Array(3).fill('ci-failure'));
});

test('reports up to date without comparing or listing root contents when both refs resolve to the same commit', async () => {
  const repos = stubInvestigations();
  const resolve = mock.method(repos, 'getCommit', async () => ({ data: headSha('repo') }));
  const compare = mock.method(repos, 'compareCommits', async () => assert.fail('Refs match'));
  const contents = mock.method(repos, 'getContent', async () => ({ data: [{ name: 'package.json' }] }));
  const { deps, batches } = setup({
    listOrgRepos: async function* (org) {
      if (org === 'unhappychoice') yield { fullName: 'owner/repo', defaultBranch: 'main' };
    },
    checkCIStatus,
    checkPendingRelease,
    detectProjectTypes,
  });

  await runChecks(deps);

  assert.deepEqual(resolve.mock.calls.map(({ arguments: [{ ref }] }) => ref), ['refs/tags/v1']);
  assert.equal(repos.getBranch.mock.callCount(), 1);
  assert.equal(compare.mock.callCount(), 0);
  assert.equal(contents.mock.callCount(), 0);
  assert.ok(console.log.mock.calls.some(({ arguments: [line] }) => line.includes('Release: up to date')));
  assert.deepEqual(batches[0].map(({ type }) => type), ['ci-failure']);
});

test('shares failed branch lookups without retrying or creating notifications', async () => {
  const repos = stubInvestigations();
  const lookup = mock.method(repos, 'get', async () => { throw new Error('Repository unavailable'); });
  const compared = mock.method(repos, 'compareCommits', async () => assert.fail('No branch to compare'));
  const { deps, batches } = setup({ checkCIStatus, checkPendingRelease });

  await assert.rejects(runChecks(deps), AggregateError);
  await assert.rejects(runChecks(deps), AggregateError);

  assert.equal(lookup.mock.callCount(), 6);
  assert.equal(compared.mock.callCount(), 0);
  assert.deepEqual(batches, []);
});

test('passes every detected ecosystem to the release check', async () => {
  const release = mock.fn(async (_owner, _repo, getProjectTypes) => {
    assert.deepEqual(await getProjectTypes(), ['node', 'ruby']);
    return { status: 'up-to-date' };
  });
  const { deps } = setup({
    detectProjectTypes: async () => ['node', 'ruby'],
    checkPendingRelease: release,
  });
  await runChecks(deps);
  assert.equal(release.mock.callCount(), 3);
});

test('skips root listings when neither releases nor tags provide a baseline', async () => {
  const repos = stubInvestigations([]);
  const tags = mock.method(repos, 'listTags', async () => ({ data: [] }));
  const contents = mock.method(repos, 'getContent', async () => ({ data: [{ name: 'package.json' }] }));
  const { deps, batches } = setup({
    checkCIStatus: async () => ({ status: 'success', failedChecks: [] }),
    checkPendingRelease,
    detectProjectTypes,
  });

  await runChecks(deps);

  assert.equal(repos.listReleases.mock.callCount(), 3);
  assert.equal(tags.mock.callCount(), 3);
  assert.equal(contents.mock.callCount(), 0);
  assert.equal(repos.getBranch.mock.callCount(), 0);
  assert.equal(console.log.mock.calls.filter(({ arguments: [line] }) => line.includes('Release: no tags found')).length, 3);
  assert.ok(console.log.mock.calls.every(({ arguments: [line] }) => !line.includes('Types:')));
  assert.deepEqual(batches, []);
});

[
  ['unavailable root listing', '', 'Sources/Client.swift', [], 503, true],
  ['missing root listing', '', 'Sources/Client.swift', [], 404, true],
  ['unavailable Node manifest', 'package.json', 'package.json', ['package.json'], 503, true],
  ['missing required Node manifest', 'package.json', 'package.json', ['package.json'], 404, true],
  ['listed Ruby manifest', 'Gemfile', 'Gemfile.lock', ['Gemfile'], 404, true],
  ['unavailable listed Ruby manifest', 'Gemfile', 'Gemfile.lock', ['Gemfile'], 503, true],
  ['absent Ruby Gemfile', null, 'Gemfile.lock', ['example.gemspec'], 0, false],
  ['absent optional Gradle catalog', 'gradle/libs.versions.toml', 'build.gradle', ['build.gradle'], 404, false],
  ['unavailable Gradle catalog', 'gradle/libs.versions.toml', 'build.gradle', ['build.gradle'], 503, true],
  ['unsupported root listing', null, 'Sources/Client.swift', ['README.md'], 0, false],
].forEach(([name, failedPath, filename, manifests, status, fails]) => {
  test(`records the release result for a pinned ${name}`, async () => {
    const repos = stubInvestigations();
    const cause = Object.assign(new Error(`HTTP ${status}`), { status });
    mockCommitFiles(mock, [filename]);
    mock.method(repos, 'compareCommits', async () => ({ data: {
      files: [{ filename }],
      commits: [{ sha: 'bump', commit: { message: 'Bump runtime from 1.0 to 1.1' } }],
    } }));
    const content = mock.method(repos, 'getContent', async ({ path, ref }) => {
      assert.equal(ref, headSha('repo'));
      if (path === failedPath) throw cause;
      if (path === '') return { data: manifests.map((name) => ({ name })) };
      if (path === 'build.gradle') {
        return { data: 'implementation(libs.runtime)' };
      }
      assert.equal(path, 'example.gemspec');
      return { data: '' };
    });
    const { deps, batches } = setup({
      listOrgRepos: async function* (org) {
        if (org === 'unhappychoice') yield { fullName: 'owner/repo', defaultBranch: 'main' };
      },
      checkCIStatus: async () => ({ status: 'success', failedChecks: [] }),
      checkPendingRelease,
      detectProjectTypes,
    });

    if (fails) {
      await expectFailures(deps, [['Failed owner/repo: release investigation', cause]]);
    } else {
      await runChecks(deps);
    }

    const paths = content.mock.calls.map(({ arguments: [{ path }] }) => path);
    assert.equal(paths[0], '');
    if (failedPath !== null) assert.equal(paths.at(-1), failedPath);
    assert.equal(console.log.mock.calls.some(({ arguments: [line] }) => line.includes('Release: up to date')), !fails);
    assert.deepEqual(batches, []);
  });
});

for (const directMatch of [true, false]) {
  const declaration = directMatch ? 'direct dependency' : 'alias-only candidate';
  test(`checks a Gradle ${declaration} when the version catalog is unavailable`, async () => {
    const repos = stubInvestigations();
    const filename = 'build.gradle.kts';
    const cause = Object.assign(new Error('Catalog HTTP 503'), { status: 503 });
    mockCommitFiles(mock, [filename]);
    mock.method(repos, 'compareCommits', async () => ({ data: {
      files: [{ filename }],
      commits: [{ sha: 'bump', commit: { message: 'Bump com.example:runtime from 1.0 to 1.1' } }],
    } }));
    mock.method(repos, 'getContent', async ({ path, ref }) => {
      assert.equal(ref, headSha('repo'));
      if (path === '') return { data: [{ name: filename }] };
      if (path === 'gradle/libs.versions.toml') throw cause;
      assert.equal(path, filename);
      return { data: directMatch
        ? 'dependencies { implementation("com.example:runtime:1.1"); implementation(libs.helper) }'
        : `/* Outer comment /* Nested comment */
dependencies { implementation("com.example:runtime:2.0") }
*/
dependencies { implementation(libs.runtime) }` };
    });
    const { deps, batches } = setup({
      listOrgRepos: async function* (org) {
        if (org === 'unhappychoice') yield { fullName: 'owner/repo', defaultBranch: 'main' };
      },
      checkCIStatus: async () => ({ status: 'success', failedChecks: [] }),
      checkPendingRelease,
      detectProjectTypes,
    });

    await expectFailures(deps, [['Failed owner/repo: release investigation', cause]]);

    assert.deepEqual(repos.getCommit.mock.calls.map(({ arguments: [{ ref }] }) => ref), [
      'refs/tags/v1', ...(directMatch ? ['bump'] : []),
    ]);
    const issues = batches.flat();
    assert.deepEqual(issues.map(({ type }) => type), directMatch ? ['pending-release'] : []);
    if (directMatch) assert.match(issues[0].body, /com\.example:runtime.*1\.0.*1\.1/);
  });
}

for (const reason of ['source change', 'production bump', 'development bump', 'no candidate']) {
  test(`reports comparison page failures with ${reason}`, async () => {
    const hasSourceChange = reason === 'source change';
    const hasProductionBump = reason === 'production bump';
    const hasBump = hasProductionBump || reason === 'development bump';
    const repos = stubInvestigations();
    const failure = Object.assign(new Error('Comparison page 2 HTTP 503'), { status: 503 });
    const commit = mock.method(repos, 'getCommit', async ({ ref }) => ({
      data: ref === 'commit-0' ? { files: [{ filename: 'package-lock.json' }] } : commitSha(ref),
    }));
    const compare = mock.method(repos, 'compareCommits', async ({ page }) => {
      if (page === 2) throw failure;
      return { data: {
        files: ['package-lock.json', ...(hasSourceChange ? ['src/index.ts'] : [])].map((filename) => ({ filename })),
        commits: Array.from({ length: 100 }, (_, index) => ({
          sha: `commit-${index}`,
          commit: { message: hasBump && index === 0 ? 'Bump lodash from 4.17.20 to 4.17.21' : 'docs: update documentation' },
        })),
      } };
    });
    const manifest = { [hasProductionBump ? 'dependencies' : 'devDependencies']: { lodash: '4.17.21' } };
    const content = mock.method(repos, 'getContent', async ({ path, ref }) => {
      if (path === 'package-lock.json') return npmLockResponse(ref, 'v1', { lodash: '4.17.20' }, { lodash: '4.17.21' });
      assert.equal(ref, headSha('repo'));
      return { data: path === '' ? [{ name: 'package.json' }] : JSON.stringify(manifest) };
    });
    const { deps, batches } = setup({
      listOrgRepos: async function* (org) {
        if (org === 'unhappychoice') yield { fullName: 'owner/repo', defaultBranch: 'main' };
      },
      checkCIStatus: async () => ({ status: 'success', failedChecks: [] }),
      checkPendingRelease,
      detectProjectTypes,
    });

    await expectFailures(deps, [['Failed owner/repo: release investigation', failure]]);
    assert.deepEqual(compare.mock.calls.map(({ arguments: [{ page }] }) => page), [1, 2]);
    assert.deepEqual(content.mock.calls.map(({ arguments: [{ path }] }) => path), ['', ...(hasBump ? ['package.json'] : []), ...(hasProductionBump ? ['package-lock.json', 'package-lock.json'] : [])]);
    assert.deepEqual(commit.mock.calls.map(({ arguments: [{ ref }] }) => ref), [
      'refs/tags/v1', ...(hasProductionBump ? ['commit-0'] : []),
    ]);
    const pending = hasSourceChange || hasProductionBump;
    const status = pending ? 'pending' : 'incomplete';
    assert.ok(console.log.mock.calls.some(({ arguments: [line] }) => line.includes(`Release: ${status}`)));
    assert.deepEqual(batches.map((issues) => issues.map(({ type }) => type)), pending ? [['pending-release']] : []);
    if (hasProductionBump) assert.match(batches[0][0].body, /lodash.*4\.17\.20.*4\.17\.21/);
    if (hasSourceChange) assert.match(batches[0][0].body, /src\/index\.ts/);
  });
}

test('submits confirmed release notifications before reporting incomplete bump file lists', async () => {
  const repos = stubInvestigations();
  mock.method(repos, 'getCommit', async ({ ref, page }) => {
    if (page === undefined) return { data: commitSha(ref) };
    if (ref === 'failed' && page === 2) return { data: {} };
    if (ref === 'failed') {
      return { data: { files: [{ filename: 'package-lock.json' }] }, headers: { link: '<next>; rel="next"' } };
    }
    return { data: { files: [{ filename: 'package-lock.json' }] } };
  });
  mock.method(repos, 'compareCommits', async ({ repo }) => ({ data: {
    files: [
      { filename: 'package-lock.json' },
      ...(repo === 'source' ? [{ filename: 'src/index.ts' }] : []),
    ],
    commits: [
      { sha: 'failed', commit: { message: 'Bump unavailable from 1 to 2' } },
      ...(repo === 'dependency' ? [{ sha: 'bump', commit: { message: 'Bump runtime from 1 to 2' } }] : []),
    ],
  } }));
  mock.method(repos, 'getContent', async ({ path, ref }) => {
    if (path === 'package-lock.json') return npmLockResponse(ref, 'v1', { runtime: '1' }, { runtime: '2' });
    return { data: path === '' ? [{ name: 'package.json' }] : '{"dependencies":{"runtime":"2","unavailable":"2"}}' };
  });
  const repoNames = ['source', 'dependency', 'unconfirmed'];
  const { deps, batches } = setup({
    listOrgRepos: async function* (org) {
      if (org === 'unhappychoice') yield* repoNames.map((repo) => ({ fullName: `owner/${repo}`, defaultBranch: 'main' }));
    },
    checkCIStatus: async () => ({ status: 'success', failedChecks: [] }),
    checkPendingRelease,
    detectProjectTypes,
  });

  await assert.rejects(runChecks(deps), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors.map(({ message }) => message).sort(),
      repoNames.map((repo) => `Failed owner/${repo}: release investigation`).sort());
    assert.deepEqual(error.errors.map(({ cause }) => cause.message).sort(), repoNames
      .map((repo) => `Cannot establish complete commit files for owner/${repo}@failed: missing files on page 2`).sort());
    assert.equal(batches.length, 1);
    assert.deepEqual(batches[0].map(({ repo, type }) => [repo, type]), [
      ['owner/source', 'pending-release'], ['owner/dependency', 'pending-release'],
    ]);
    assert.match(batches[0][0].body, /src\/index\.ts/);
    assert.match(batches[0][1].body, /runtime.*1.*2/);
    return true;
  });
});

[
  ['source change', ['src/index.ts'], /src\/index\.ts/],
  ['production bump in another ecosystem', ['go.sum'], /example\.com\/runtime.*1\.0\.0.*1\.1\.0/],
  ['no confirmed reason', [], null],
].forEach(([scenario, extraFiles, expectedReason]) => {
  test(`reports a manifest read failure with ${scenario}`, async () => {
    const repos = stubInvestigations();
    const failure = Object.assign(new Error('package.json HTTP 503'), { status: 503 });
    const hasGoBump = extraFiles.includes('go.sum');
    mock.method(repos, 'getCommit', async ({ ref, page }) => ({ data: page === undefined
      ? commitSha(ref)
      : { files: [{ filename: ref === 'go-bump' ? 'go.sum' : 'package-lock.json' }] },
    }));
    mock.method(repos, 'compareCommits', async () => ({ data: {
      files: ['package-lock.json', ...extraFiles].map((filename) => ({ filename })),
      commits: [
        { sha: 'node-bump', commit: { message: 'Bump lodash from 4.17.20 to 4.17.21' } },
        ...(hasGoBump ? [{ sha: 'go-bump', commit: { message: 'Bump example.com/runtime from v1.0.0 to v1.1.0' } }] : []),
      ],
    } }));
    mock.method(repos, 'getContent', async ({ path, ref }) => {
      assert.equal(ref, headSha('repo'));
      if (path === 'package.json') throw failure;
      if (path === '') return { data: ['package.json', ...(hasGoBump ? ['go.mod'] : [])].map((name) => ({ name })) };
      assert.equal(path, 'go.mod');
      return { data: 'require example.com/runtime v1.1.0' };
    });
    const { deps, batches } = setup({
      listOrgRepos: async function* (org) {
        if (org === 'unhappychoice') yield { fullName: 'owner/repo', defaultBranch: 'main' };
      },
      checkCIStatus: async () => ({ status: 'success', failedChecks: [] }),
      checkPendingRelease,
      detectProjectTypes,
    });

    await expectFailures(deps, [['Failed owner/repo: release investigation', failure]]);
    const status = expectedReason ? 'pending' : 'incomplete';
    assert.ok(console.log.mock.calls.some(({ arguments: [line] }) => line.includes(`Release: ${status}`)));
    if (expectedReason) {
      assert.deepEqual(batches.map((issues) => issues.map(({ type }) => type)), [['pending-release']]);
      assert.match(batches[0][0].body, expectedReason);
      assert.doesNotMatch(batches[0][0].body, /lodash/);
    } else {
      assert.deepEqual(batches, []);
    }
  });
});

test('notifies about a production bump in a 1.5 MB manifest at the compared head', async () => {
  const repos = stubInvestigations();
  const pinnedHead = commitSha('heads/main');
  let branchHead = pinnedHead;
  mock.method(repos, 'getBranch', async () => ({
    data: { commit: { sha: branchHead, commit: { tree: { sha: 'head-tree' } } } },
  }));
  mock.method(repos, 'getCommit', async ({ ref }) => ({
    data: ref === 'bump'
      ? { files: [{ filename: 'package.json' }] }
      : commitSha(ref),
  }));
  mock.method(repos, 'compareCommits', async ({ head }) => {
    assert.equal(head, pinnedHead);
    branchHead = commitSha('advanced');
    return { data: {
      files: [{ filename: 'package.json' }],
      commits: [{ sha: 'bump', commit: { message: 'Bump lodash from 4.17.20 to 4.17.21' } }],
    } };
  });
  const getContent = repos.getContent.bind(repos);
  const content = mock.method(repos, 'getContent', async (params) => params.path === ''
    ? { data: [{ name: 'package.json' }] }
    : getContent(params));
  const manifest = '{"dependencies":{"lodash":"4.17.21"}}'.padEnd(1.5 * 1024 * 1024);
  mockPublicRepository(mock);
  const fetchManifest = mock.method(globalThis, 'fetch', async (url, { headers }) => {
    const { pathname, searchParams } = new URL(url);
    assert.equal(pathname, '/repos/owner/repo/contents/package.json');
    const ref = searchParams.get('ref');
    assert.ok([pinnedHead, commitSha('refs/tags/v1')].includes(ref));
    assert.notEqual(branchHead, pinnedHead);
    assert.equal(headers.accept, 'application/vnd.github.raw+json');
    return new Response(ref === pinnedHead ? manifest : '{"dependencies":{"lodash":"4.17.20"}}',
      { headers: { 'content-type': 'application/json' } });
  });
  const { deps, batches } = setup({
    listOrgRepos: async function* (org) {
      if (org === 'unhappychoice') yield { fullName: 'owner/repo', defaultBranch: 'main' };
    },
    checkCIStatus: async () => ({ status: 'success', failedChecks: [] }),
    checkPendingRelease,
    detectProjectTypes,
  });

  await runChecks(deps);

  const issues = batches.flat();
  assert.deepEqual(issues.map(({ type }) => type), ['pending-release']);
  assert.match(issues[0].body, /lodash.*4\.17\.20.*4\.17\.21/);
  assert.equal(fetchManifest.mock.callCount(), 2);
  assert.ok(console.log.mock.calls.some(({ arguments: [line] }) => line.includes('Types: node')));
  assert.deepEqual(content.mock.calls.map(({ arguments: [{ path, ref }] }) => [path, ref]), [
    ['', pinnedHead], ['package.json', pinnedHead],
    ['package.json', commitSha('refs/tags/v1')],
  ]);
});

test('reuses one root listing per repository after finding a tag baseline', async () => {
  const repos = stubInvestigations([]);
  const tags = mock.method(repos, 'listTags', async () => ({ data: [{ name: 'v1' }] }));
  mock.method(repos, 'get', async () => ({ data: { ...publicRepository, default_branch: 'main' } }));
  mockCommitFiles(mock, ['Gemfile.lock']);
  mock.method(repos, 'compareCommits', async () => ({ data: {
    files: [{ filename: 'Gemfile.lock' }],
    commits: [{ sha: 'bump', commit: { message: 'Bump rack from 3.0.0 to 3.1.0' } }],
  } }));
  const rootCalls = [];
  mock.method(repos, 'getContent', async ({ repo, path }) => {
    if (path === '') {
      assert.ok(tags.mock.calls.some(({ arguments: [params] }) => params.repo === repo));
      rootCalls.push(repo);
    }
    return {
      data: path === ''
        ? [{ name: 'Gemfile' }]
        : "gem 'rack'\n",
    };
  });
  const { deps, batches } = setup({ checkCIStatus, checkPendingRelease, detectProjectTypes });

  await runChecks(deps);

  assert.deepEqual(rootCalls.sort(), ['broken', 'first', 'last']);
  assert.equal(batches[0].filter(({ type }) => type === 'pending-release').length, 3);
});

const groovyBuild = "dependencies { implementation 'org.example:groovy:1.1' }";
const kotlinBuild = 'dependencies { implementation("org.example:kotlin:1.1") }';
[
  ['Kotlin DSL only', { 'build.gradle.kts': kotlinBuild }, ['build.gradle.kts'], 'kotlin'],
  ['Groovy only', { 'build.gradle': groovyBuild }, ['build.gradle'], 'groovy'],
  ['both manifests', { 'build.gradle': groovyBuild, 'build.gradle.kts': kotlinBuild }, ['build.gradle'], 'groovy'],
  ['empty Groovy manifest', { 'build.gradle': '', 'build.gradle.kts': kotlinBuild }, ['build.gradle', 'build.gradle.kts'], 'kotlin'],
].forEach(([name, manifests, paths, expectedDependency]) => {
  test(`scans Gradle dependency bumps with ${name}`, async () => {
    const repos = stubInvestigations();
    mockCommitFiles(mock, paths);
    mock.method(repos, 'compareCommits', async () => ({ data: {
      files: Object.keys(manifests).map((filename) => ({ filename })),
      commits: ['groovy', 'kotlin'].map((pkg) => ({ sha: pkg, commit: { message: `Bump org.example:${pkg} from 1.0 to 1.1` } })),
    } }));
    const content = mock.method(repos, 'getContent', async ({ path }) => {
      if (path === '') return { data: Object.keys(manifests).map((name) => ({ name })) };
      if (!Object.hasOwn(manifests, path)) throw new Error('Not found');
      return { data: manifests[path] };
    });
    const { deps, batches } = setup({
      listOrgRepos: async function* (org) {
        if (org === 'unhappychoice') yield { fullName: 'owner/repo', defaultBranch: 'main' };
      },
      checkPendingRelease,
      detectProjectTypes,
    });

    await runChecks(deps);

    assert.deepEqual(content.mock.calls.map(({ arguments: [request] }) => request.path), ['', ...paths]);
    const releases = batches.flat().filter(({ type }) => type === 'pending-release');
    assert.equal(releases.length, 1);
    assert.deepEqual(releases[0].body.match(/org\.example:\w+/g), [`org.example:${expectedDependency}`]);
  });
});

['User', 'Organization'].forEach((accountType) => {
  test(`reuses branches from paginated ${accountType} listings and falls back only for missing metadata`, async () => {
    const repos = stubInvestigations();
    const client = getOctokit();
    mock.method(client.users, 'getByUsername', async () => ({ data: { type: accountType } }));
    const listed = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1, full_name: `owner/repo-${index}`, default_branch: `listed-${index}`,
    }));
    const missing = [undefined, null, ''].map((default_branch, index) => ({
      id: 101 + index, full_name: `owner/fallback-${index}`, default_branch,
    }));
    const iterator = mockCheckRunIterator(mock, async function* (route, params) {
      if (route === client.checks.listForRef) {
        yield { data: [] };
        return;
      }
      assert.equal(route, accountType === 'User' ? repos.listForUser : repos.listForOrg);
      assert.equal(params.per_page, 100);
      if ((params.username ?? params.org) !== 'unhappychoice') return;
      yield { data: listed };
      yield { data: [...missing, ...['archived', 'private', 'fork'].map((flag, index) => ({
        id: 104 + index, full_name: `owner/${flag}`, default_branch: 'ignored', [flag]: true,
      }))] };
    });
    const lookup = mock.method(repos, 'get', async () => ({ data: { default_branch: 'fallback' } }));
    const compared = mock.method(repos, 'compareCommits', async () => ({ data: {
      files: [{ filename: 'src/example.ts' }], commits: [],
    } }));
    const { deps, batches } = setup({ listOrgRepos, checkCIStatus, checkPendingRelease });

    await runChecks(deps);

    assert.equal(iterator.mock.calls.filter(({ arguments: [route] }) => route === (accountType === 'User' ? repos.listForUser : repos.listForOrg)).length, 4);
    assert.deepEqual(lookup.mock.calls.map(({ arguments: [params] }) => params.repo),
      ['fallback-0', 'fallback-1', 'fallback-2']);
    const branches = [...listed.map(({ default_branch }) => default_branch), ...Array(3).fill('fallback')];
    const heads = repos.getBranch.mock.calls.map(({ arguments: [params] }) => params);
    assert.deepEqual(heads.map(({ branch }) => branch), branches);
    const shas = heads.map(({ repo }) => headSha(repo));
    assert.deepEqual(repos.listCommitStatusesForRef.mock.calls.map(({ arguments: [params] }) => params.ref), shas);
    assert.deepEqual(iterator.mock.calls.filter(({ arguments: [route] }) => route === client.checks.listForRef).map(({ arguments: [_, params] }) => params.ref), shas);
    assert.deepEqual(compared.mock.calls.map(({ arguments: [params] }) => params.head),
      shas);
    assert.equal(batches[0].length, 206);
    batches[0].filter(({ type }) => type === 'ci-failure').forEach(({ body }) => {
      assert.ok(body.includes('[build](https://example.com/build)'));
    });
    batches[0].filter(({ type }) => type === 'pending-release').forEach(({ body }, index) => {
      assert.ok(body.includes('src/example.ts'));
      assert.ok(body.includes(`/compare/${commitSha('refs/tags/v1')}...${shas[index]}`));
    });
  });
});
