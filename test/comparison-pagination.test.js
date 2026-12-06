import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { checkPendingRelease } from '../dist/checker.js';
import { compareCommits, getCommitFiles, getOctokit } from '../dist/github.js';
import { buildPendingReleaseIssue } from '../dist/issue.js';
import { commitSha, initMockOctokit, mockCommitFiles, npmLockResponse, publicRepository } from './helpers/github.mjs';

beforeEach(() => initMockOctokit('test-token'));

const commits = (count) => Array.from({ length: count }, (_, index) => ({
  sha: `commit-${index}`,
  commit: { message: `docs: update documentation ${index}` },
}));

const stubRelease = (t) => {
  const repos = getOctokit().repos;
  t.mock.method(repos, 'listReleases', async () => ({ data: [{ tag_name: 'v1' }] }));
  t.mock.method(repos, 'get', async () => ({ data: { ...publicRepository, default_branch: 'main' } }));
  return repos;
};

test('detects a production bump after the first 250 commits', async (t) => {
  const repos = stubRelease(t);
  mockCommitFiles(t.mock, ['package-lock.json']);
  const messages = [...commits(250), { sha: 'bump', commit: { message: 'Bump example from 1.0.0 to 2.0.0 (#42)' } }];
  const compare = t.mock.method(repos, 'compareCommits', async ({ page, per_page }) => ({
    data: {
      ...(page === 1 ? { files: [{ filename: 'package-lock.json' }] } : {}),
      commits: messages.slice((page - 1) * per_page, page * per_page),
    },
  }));
  t.mock.method(repos, 'getContent', async ({ path, ref }) => path === 'package-lock.json'
    ? npmLockResponse(ref, 'v1', { example: '1.0.0' }, { example: '2.0.0' })
    : { data: JSON.stringify({ dependencies: { example: '^2.0.0' } }) });

  assert.deepEqual(await checkPendingRelease('owner', 'repo', 'node'), {
    status: 'pending',
    release: { tag: 'v1' },
    changedSources: [],
    dependencyUpdates: [{ pkg: 'example', from: '1.0.0', to: '2.0.0' }],
    compareUrl: `https://github.com/owner/repo/compare/${commitSha('refs/tags/v1')}...${commitSha('heads/main')}`,
  });
  assert.deepEqual(compare.mock.calls.map(({ arguments: [params] }) => params),
    [1, 2, 3].map((page) => ({ owner: 'owner', repo: 'repo', base: commitSha('refs/tags/v1'), head: commitSha('heads/main'), per_page: 100, page })));
});

test('detects the original final production bump and links to the scanned commits after the tag and branch move between pages', async (t) => {
  const repos = stubRelease(t);
  const originalHead = commitSha('heads/main');
  const baseSha = commitSha('refs/tags/v1');
  const refs = new Map([['refs/tags/v1', baseSha], ['heads/main', originalHead]]);
  t.mock.method(repos, 'getBranch', async ({ branch }) => ({
    data: { commit: { sha: refs.get(`heads/${branch}`), commit: { tree: { sha: 'head-tree' } } } },
  }));
  const resolve = t.mock.method(repos, 'getCommit', async ({ ref }) => ({
    data: ref === 'bump'
      ? { files: [{ filename: 'package-lock.json' }] }
      : refs.get(ref),
  }));
  const compare = t.mock.method(repos, 'compareCommits', async ({ base, head, page }) => {
    const resolvedBase = refs.get(base) ?? base;
    const resolvedHead = refs.get(head) ?? head;
    if (page === 1) {
      refs.set('refs/tags/v1', commitSha('replacement-tag'));
      refs.set('heads/main', commitSha('replacement-head'));
      return { data: { files: [{ filename: 'package-lock.json' }], commits: commits(100) } };
    }
    return { data: { commits: resolvedBase === baseSha && resolvedHead === originalHead
      ? [{ sha: 'bump', commit: { message: 'Bump example from 1.0.0 to 2.0.0' } }]
      : [] } };
  });
  const manifest = t.mock.method(repos, 'getContent', async ({ path, ref }) => path === 'package-lock.json'
    ? npmLockResponse(ref, 'v1', { example: '1.0.0' }, { example: '2.0.0' })
    : { data: JSON.stringify({ dependencies: { example: '^2.0.0' } }) });

  const result = await checkPendingRelease('owner', 'repo', 'node');
  assert.equal(result.status, 'pending');
  assert.deepEqual(result.changedSources, []);
  assert.deepEqual(result.dependencyUpdates, [{ pkg: 'example', from: '1.0.0', to: '2.0.0' }]);
  const issue = buildPendingReleaseIssue('owner/repo', result.changedSources, result.dependencyUpdates, result.compareUrl);
  assert.equal(issue.body.split('\n').find((line) => line.startsWith('**Diff**:')),
    `**Diff**: https://github.com/owner/repo/compare/${baseSha}...${originalHead}`);
  assert.deepEqual(resolve.mock.calls.map(({ arguments: [{ ref }] }) => ref), ['refs/tags/v1', 'bump']);
  assert.deepEqual(compare.mock.calls.map(({ arguments: [{ base, head, page }] }) => [base, head, page]),
    [[baseSha, originalHead, 1], [baseSha, originalHead, 2]]);
  assert.deepEqual(manifest.mock.calls.map(({ arguments: [{ owner, repo, path, ref }] }) => ({ owner, repo, path, ref })),
    [
      { owner: 'owner', repo: 'repo', path: 'package.json', ref: originalHead },
      { owner: 'owner', repo: 'repo', path: 'package-lock.json', ref: baseSha },
      { owner: 'owner', repo: 'repo', path: 'package-lock.json', ref: originalHead },
    ]);
});

for (const path of ['docs/readme.md', 'src/index.ts', 'Gemfile.lock', null]) {
  test(`fetches further comparison pages only to list pull requests for ${path ?? 'an empty file list'}`, async (t) => {
    const repos = stubRelease(t);
    const messages = commits(250);
    const compare = t.mock.method(repos, 'compareCommits', async ({ page, per_page }) => ({
      data: {
        ...(page === 1 ? { files: path ? [{ filename: path }] : [] } : {}),
        commits: messages.slice((page - 1) * per_page, page * per_page),
      },
    }));

    assert.deepEqual(await checkPendingRelease('owner', 'repo', 'node'), path === 'src/index.ts'
      ? {
        status: 'pending',
        release: { tag: 'v1' },
        changedSources: [path],
        dependencyUpdates: [],
        compareUrl: `https://github.com/owner/repo/compare/${commitSha('refs/tags/v1')}...${commitSha('heads/main')}`,
      }
      : { status: 'up-to-date' });
    assert.equal(compare.mock.callCount(), path === 'src/index.ts' ? 3 : 1);
  });
}

test('rejects a release comparison with no file list on the first page', async (t) => {
  const repos = stubRelease(t);
  const compare = t.mock.method(repos, 'compareCommits', async () => ({
    data: { commits: [{ sha: 'source-change', commit: { message: 'fix: update src/index.ts' } }] },
  }));

  await assert.rejects(checkPendingRelease('owner', 'repo', 'node'), {
    message: `Cannot establish complete comparison files for owner/repo ${commitSha('refs/tags/v1')}...${commitSha('heads/main')}: missing files on page 1`,
  });
  assert.equal(compare.mock.callCount(), 1);
});

test('finishes on an empty page after an exactly full page', async (t) => {
  const compare = t.mock.method(getOctokit().repos, 'compareCommits', async ({ page }) => ({
    data: page === 1
      ? { merge_base_commit: { sha: commitSha('merge-base') }, files: [], commits: commits(100) }
      : { commits: [] },
  }));

  const head = { sha: commitSha('main'), treeSha: 'head-tree' };
  const { getCommitPages, ...comparison } = await compareCommits('owner', 'repo', 'v1', head);
  assert.equal(compare.mock.callCount(), 1);
  assert.deepEqual(comparison, {
    baseSha: commitSha('v1'),
    mergeBaseSha: commitSha('merge-base'),
    headSha: commitSha('main'),
    files: [],
  });
  const pages = getCommitPages();
  assert.deepEqual((await pages.next()).value,
    commits(100).map(({ sha, commit }) => ({ sha, message: commit.message })));
  assert.equal(compare.mock.callCount(), 1);
  assert.deepEqual((await pages.next()).value, []);
  assert.equal((await pages.next()).done, true);
  assert.equal(compare.mock.callCount(), 2);
});

test('returns no changed files or commits for matching SHAs without comparing', async (t) => {
  const compare = t.mock.method(getOctokit().repos, 'compareCommits', async () => {
    throw new Error('Unexpected comparison');
  });
  const sha = commitSha('v1');
  const { getCommitPages, ...comparison } = await compareCommits('owner', 'repo', 'v1', { sha, treeSha: 'head-tree' });

  assert.deepEqual(comparison, { baseSha: sha, mergeBaseSha: sha, headSha: sha, files: [] });
  assert.equal((await getCommitPages().next()).done, true);
  assert.equal(compare.mock.callCount(), 0);
});

test('marks a source-only pull request list incomplete when a later page fails', async (t) => {
  const repos = stubRelease(t);
  t.mock.method(repos, 'compareCommits', async ({ page }) => {
    if (page > 1) throw new Error('Comparison page failed');
    return { data: {
      files: [{ filename: 'src/index.ts' }],
      total_commits: 120,
      commits: [...commits(99), { sha: 'timeout', commit: { message: 'feat: bump timeout from 10s to 30s (#42)' } }],
    } };
  });

  const result = await checkPendingRelease('owner', 'repo', 'node');

  assert.equal(result.status, 'pending');
  assert.equal(result.commitCount, 120);
  assert.equal(result.pullRequestsIncomplete, true);
  assert.deepEqual(result.pullRequests, [{ number: 42, title: 'feat: bump timeout from 10s to 30s' }]);
  const issue = buildPendingReleaseIssue('owner/repo', result.changedSources, result.dependencyUpdates, result.compareUrl, result);
  assert.equal(issue.pullRequestsIncomplete, true);
  assert.match(issue.body, /merged pull request list is incomplete/);
});

test('reports an incomplete release investigation when subsequent comparison pages fail', async (t) => {
  const repos = stubRelease(t);
  const failure = new Error('Comparison page failed');
  t.mock.method(repos, 'compareCommits', async ({ page }) => {
    if (page > 1) throw failure;
    return { data: { files: [{ filename: 'package-lock.json' }], commits: commits(100) } };
  });

  assert.deepEqual(await checkPendingRelease('owner', 'repo', 'node'), {
    status: 'incomplete',
    lookupErrors: [failure],
  });
});

const bump = (version) => ({
  sha: `bump-${version}`,
  commit: { message: `Bump example-${version} from 1.0.0 to ${version}.0.0` },
});

const stubProductionDependencies = (t, repos, lookup, versions) => {
  const resolveCommit = repos.getCommit.bind(repos);
  t.mock.method(repos, 'getCommit', async (params) => {
    if (params.page === undefined) return resolveCommit(params);
    await lookup(params.ref);
    return { data: { files: [{ filename: 'package-lock.json' }] } };
  });
  const before = Object.fromEntries(versions.map((version) => [`example-${version}`, '1.0.0']));
  const after = Object.fromEntries(versions.map((version) => [`example-${version}`, `${version}.0.0`]));
  t.mock.method(repos, 'getContent', async ({ path, ref }) => path === 'package-lock.json'
    ? npmLockResponse(ref, 'v1', before, after)
    : { data: JSON.stringify({ dependencies: after }) });
};

test('preserves comparison order for out-of-order lookups when a later page fails', async (t) => {
  const repos = stubRelease(t);
  const nextPage = Promise.withResolvers();
  const firstLookup = Promise.withResolvers();
  const failure = new Error('Comparison page failed');
  const lookup = t.mock.fn(async (ref) => {
    if (ref === 'bump-2') await firstLookup.promise;
  });
  stubProductionDependencies(t, repos, lookup, [2, 3]);
  const compare = t.mock.method(repos, 'compareCommits', async ({ page }) => {
    if (page === 1) return { data: {
      files: [{ filename: 'package-lock.json' }],
      commits: [bump(2), ...commits(98), bump(3)],
    } };
    await nextPage.promise;
    throw failure;
  });

  const release = checkPendingRelease('owner', 'repo', 'node');
  await setImmediate();
  const pagesRequested = compare.mock.callCount();
  const lookedUpWhilePagePending = lookup.mock.callCount();
  const snapshotsLoadedWhileFirstLookupBlocked = repos.getContent.mock.calls
    .filter(({ arguments: [{ path }] }) => path === 'package-lock.json').length;
  nextPage.resolve();
  await setImmediate();
  firstLookup.resolve();
  const result = await release;
  assert.equal(pagesRequested, 2);
  assert.equal(lookedUpWhilePagePending, 2);
  assert.equal(snapshotsLoadedWhileFirstLookupBlocked, 2);
  assert.equal(result.status, 'pending');
  assert.deepEqual(result.dependencyUpdates, [
    { pkg: 'example-2', from: '1.0.0', to: '2.0.0' },
    { pkg: 'example-3', from: '1.0.0', to: '3.0.0' },
  ]);
  assert.equal(result.pullRequestsIncomplete, true);
  assert.deepEqual(result.lookupErrors, [failure]);
});

test('bounds the candidate backlog and keeps comparison order across batches', async (t) => {
  const repos = stubRelease(t);
  const firstLookup = Promise.withResolvers();
  const lookup = t.mock.fn(async () => { await firstLookup.promise; });
  const versions = Array.from({ length: 101 }, (_, index) => index + 2);
  stubProductionDependencies(t, repos, lookup, versions);
  const compare = t.mock.method(repos, 'compareCommits', async ({ page }) => ({
    data: page === 1
      ? { files: [{ filename: 'package-lock.json' }], commits: versions.slice(0, 100).map(bump) }
      : { commits: versions.slice(100).map(bump) },
  }));

  const release = checkPendingRelease('owner', 'repo', 'node');
  await setImmediate();
  const pagesWhileBlocked = compare.mock.callCount();
  const lookupsWhileBlocked = lookup.mock.callCount();
  firstLookup.resolve();
  const result = await release;
  assert.equal(pagesWhileBlocked, 1);
  assert.equal(lookupsWhileBlocked, 16);
  assert.equal(compare.mock.callCount(), 2);
  assert.equal(result.status, 'pending');
  assert.deepEqual(result.dependencyUpdates.map(({ to }) => to),
    versions.map((version) => `${version}.0.0`));
});

const blob = (path, sha, mode = '100644') => ({ path, sha, type: 'blob', mode });
const tree = (path, sha) => ({ path, sha, type: 'tree', mode: '040000' });
const numberedFiles = (count, prefix, suffix) => Array.from({ length: count }, (_, index) => ({
  filename: `${prefix}/${index}.${suffix}`,
}));

const stubCappedComparison = (t, trees = {}, files = numberedFiles(300, 'docs', 'md')) => {
  const repos = stubRelease(t);
  t.mock.method(repos, 'compareCommits', async () => ({ data: {
    files,
    merge_base_commit: { commit: { tree: { sha: 'merge-base-tree' } } },
    commits: [{ commit: { message: 'fix: handle empty input' } }],
  } }));
  const entries = new Map(Object.entries({ 'merge-base-tree': [], 'head-tree': [], ...trees }));
  return t.mock.method(getOctokit().git, 'getTree', async ({ tree_sha }) => {
    assert.ok(entries.has(tree_sha), `Unexpected tree request: ${tree_sha}`);
    return { data: { truncated: false, tree: entries.get(tree_sha) } };
  });
};

test('detects omitted source changes without fetching an unchanged subtree', async (t) => {
  const files = numberedFiles(301, 'src', 'ts');
  const getTree = stubCappedComparison(t, {
    'merge-base-tree': [tree('fixtures', 'same-fixtures'), tree('src', 'old-src')],
    'head-tree': [tree('fixtures', 'same-fixtures'), tree('src', 'new-src')],
    'old-src': [blob('unchanged.ts', 'same'), ...files.map((_, i) => blob(`${i}.ts`, 'old'))],
    'new-src': [blob('unchanged.ts', 'same'), ...files.map((_, i) => blob(`${i}.ts`, 'new'))],
  }, files.slice(0, 300));

  const result = await checkPendingRelease('owner', 'repo', 'node');
  assert.equal(result.status, 'pending');
  assert.deepEqual(result.changedSources.toSorted(), files.map(({ filename }) => filename).toSorted());
  assert.deepEqual(getTree.mock.calls.map(({ arguments: [params] }) => params),
    ['merge-base-tree', 'head-tree', 'old-src', 'new-src'].map((tree_sha) => ({ owner: 'owner', repo: 'repo', tree_sha })));
});

test('establishes that a capped documentation-only comparison is up to date', async (t) => {
  stubCappedComparison(t, {
    'head-tree': [tree('docs', 'new-docs')],
    'new-docs': numberedFiles(301, 'docs', 'md').map((_, i) => blob(`${i}.md`, 'new')),
  });
  assert.deepEqual(await checkPendingRelease('owner', 'repo', 'node'), { status: 'up-to-date' });
});

test('detects added and removed subtree paths, file mode changes, and file-to-directory replacements', async (t) => {
  stubCappedComparison(t, {
    'merge-base-tree': [tree('src', 'old-src'), tree('lib', 'shared')],
    'head-tree': [tree('src', 'new-src'), tree('docs', 'shared')],
    'old-src': [blob('script.ts', 'same'), blob('replaced.ts', 'old')],
    'new-src': [blob('script.ts', 'same', '100755'), tree('replaced.ts', 'shared')],
    shared: [tree('nested', 'nested')],
    nested: [blob('index.ts', 'same')],
  });
  const { files } = await compareCommits('owner', 'repo', 'v1', { sha: commitSha('main'), treeSha: 'head-tree' });
  assert.deepEqual(files.toSorted(), [
    'docs/nested/index.ts', 'lib/nested/index.ts', 'src/replaced.ts', 'src/replaced.ts/nested/index.ts', 'src/script.ts',
  ]);
  const calls = getOctokit().git.getTree.mock.calls.map(({ arguments: [{ tree_sha }] }) => tree_sha);
  assert.equal(calls.filter((sha) => sha === 'shared').length, 1);
  assert.equal(calls.filter((sha) => sha === 'nested').length, 1);
});

test('stops at the tree expansion limit when a subtree is shared across directory names, even though every tree read is cached', async (t) => {
  const depth = 14;
  // Both sides mirror each other down to identical leaf blobs, so no path is ever reported
  // as changed; only the directory SHAs differ, which forces recursion at every level.
  const trees = {
    'old-level-0': [blob('a', 'leaf'), blob('b', 'leaf')],
    'new-level-0': [blob('a', 'leaf'), blob('b', 'leaf')],
  };
  for (let level = 1; level <= depth; level++) {
    trees[`old-level-${level}`] = [tree('a', `old-level-${level - 1}`), tree('b', `old-level-${level - 1}`)];
    trees[`new-level-${level}`] = [tree('a', `new-level-${level - 1}`), tree('b', `new-level-${level - 1}`)];
  }
  const getTree = stubCappedComparison(t, { 'merge-base-tree': trees[`old-level-${depth}`], 'head-tree': trees[`new-level-${depth}`], ...trees });

  await assert.rejects(checkPendingRelease('owner', 'repo', 'node'), /exceeded the 50000-entry expansion limit/);
  // The "old-level-N"/"new-level-N" subtrees are expanded under both the "a/" and "b/"
  // prefixes at every level, so total walked entries grow exponentially even though each
  // distinct subtree SHA is only ever downloaded once.
  assert.equal(getTree.mock.callCount(), depth * 2 + 2);
});

test('stops at the retained-path limit when a single directory holds more changed files than the cap allows', async (t) => {
  const files = Array.from({ length: 10_001 }, (_, i) => blob(`${i}.md`, `new-${i}`));
  stubCappedComparison(t, { 'head-tree': files });

  await assert.rejects(checkPendingRelease('owner', 'repo', 'node'), /exceeded the 10000-path retention limit/);
});

test('skips fetching identical root trees', async (t) => {
  const getTree = stubCappedComparison(t);
  const { files } = await compareCommits('owner', 'repo', 'v1', { sha: commitSha('main'), treeSha: 'merge-base-tree' });
  assert.deepEqual(files, []);
  assert.equal(getTree.mock.callCount(), 0);
});

test(`starts a later sibling's tree requests while an earlier sibling is still blocked`, async (t) => {
  const repos = stubRelease(t);
  t.mock.method(repos, 'compareCommits', async () => ({ data: {
    files: numberedFiles(300, 'docs', 'md'),
    merge_base_commit: { commit: { tree: { sha: 'merge-base-tree' } } },
    commits: [],
  } }));

  const blocked = Promise.withResolvers();
  const trees = {
    'merge-base-tree': [tree('src', 'old-a'), tree('lib', 'old-b')],
    'head-tree': [tree('src', 'new-a'), tree('lib', 'new-b')],
    'old-a': [blob('file.ts', 'old')],
    'new-a': [blob('file.ts', 'new')],
    'old-b': [blob('file.ts', 'old')],
    'new-b': [blob('file.ts', 'new')],
  };
  const getTree = t.mock.method(getOctokit().git, 'getTree', async ({ tree_sha }) => {
    assert.ok(tree_sha in trees, `Unexpected tree request: ${tree_sha}`);
    if (tree_sha === 'old-a') await blocked.promise;
    return { data: { truncated: false, tree: trees[tree_sha] } };
  });

  const comparison = checkPendingRelease('owner', 'repo', 'node');
  await setImmediate();
  const requested = getTree.mock.calls.map(({ arguments: [{ tree_sha }] }) => tree_sha);
  assert.ok(requested.includes('old-a'), 'sibling "src" should have started its blocked request');
  assert.ok(requested.includes('old-b') && requested.includes('new-b'),
    'sibling "lib" should start its own requests instead of waiting for "src" to finish');

  blocked.resolve();
  const result = await comparison;
  assert.equal(result.status, 'pending');
  assert.deepEqual(result.changedSources.toSorted(), ['lib/file.ts', 'src/file.ts']);
});

const TREE_FETCH_CONCURRENCY = 8;

test('shares a tree-fetch concurrency limit across concurrent comparisons and returns changed paths in a stable order', async (t) => {
  const fanOut = (label, count) => {
    const mergeBaseTree = Array.from({ length: count }, (_, i) => tree(`dir${i}`, `${label}-old-${i}`));
    const headTree = Array.from({ length: count }, (_, i) => tree(`dir${i}`, `${label}-new-${i}`));
    const subtrees = {};
    for (let i = 0; i < count; i++) {
      subtrees[`${label}-old-${i}`] = [blob('file.ts', `${label}-old-${i}`)];
      subtrees[`${label}-new-${i}`] = [blob('file.ts', `${label}-new-${i}`)];
    }
    return {
      mergeBaseTree, headTree, subtrees,
      expectedFiles: Array.from({ length: count }, (_, i) => `dir${i}/file.ts`),
    };
  };

  const labels = ['cmp1', 'cmp2'];
  const comparisons = labels.map((label) => fanOut(label, 10));
  const roots = Object.assign({}, ...labels.map((label, i) => ({
    [`${label}-merge-base`]: comparisons[i].mergeBaseTree,
    [`${label}-head`]: comparisons[i].headTree,
  })));
  const subtrees = Object.assign({}, ...comparisons.map((c) => c.subtrees));

  const gate = Promise.withResolvers();
  let active = 0;
  let maxActive = 0;
  t.mock.method(getOctokit().git, 'getTree', async ({ tree_sha }) => {
    const isRoot = tree_sha in roots;
    active++;
    maxActive = Math.max(maxActive, active);
    try {
      if (!isRoot) await gate.promise;
      const data = isRoot ? roots[tree_sha] : subtrees[tree_sha];
      assert.ok(data, `Unexpected tree request: ${tree_sha}`);
      return { data: { truncated: false, tree: data } };
    } finally {
      active--;
    }
  });

  const repos = getOctokit().repos;
  t.mock.method(repos, 'compareCommits', async ({ repo }) => ({ data: {
    files: numberedFiles(300, 'docs', 'md'),
    merge_base_commit: { commit: { tree: { sha: `${repo}-merge-base` } } },
    commits: [],
  } }));

  const started = labels.map((label) =>
    compareCommits('owner', label, 'v1', { sha: commitSha(label), treeSha: `${label}-head` }));
  await setImmediate();
  // 10 changed directories per comparison need 2 tree reads each (old and new side), so 40
  // requests compete for the shared limiter; only TREE_FETCH_CONCURRENCY may run at once.
  assert.equal(maxActive, TREE_FETCH_CONCURRENCY);

  gate.resolve();
  const results = await Promise.all(started);
  results.forEach(({ files }, i) => assert.deepEqual(files, comparisons[i].expectedFiles));
});

test('stops queued and descendant tree requests for a failed comparison while another comparison completes', async (t) => {
  const repos = getOctokit().repos;
  t.mock.method(repos, 'compareCommits', async ({ repo }) => ({ data: {
    files: numberedFiles(300, 'docs', 'md'),
    merge_base_commit: { commit: { tree: { sha: `${repo}-base` } } },
    commits: [],
  } }));
  const failFirst = Promise.withResolvers();
  const finishInflight = Promise.withResolvers();
  const getTree = t.mock.method(getOctokit().git, 'getTree', async ({ repo, tree_sha }) => {
    if (repo === 'healthy') {
      const entries = tree_sha === 'healthy-base' ? [] : [blob('z.ts', 'z'), blob('a.ts', 'a')];
      return { data: { truncated: false, tree: entries } };
    }
    if (tree_sha === 'failing-base' || tree_sha === 'failing-head') {
      const entries = Array.from({ length: 100 }, (_, i) => tree(`dir${i}`, `${tree_sha}-${i}`));
      return { data: { truncated: false, tree: entries } };
    }
    if (tree_sha === 'failing-base-0') {
      await failFirst.promise;
      return { data: { truncated: true, tree: [] } };
    }
    await finishInflight.promise;
    const entries = tree_sha.endsWith('-nested') ? [] : [tree('nested', `${tree_sha}-nested`)];
    return { data: { truncated: false, tree: entries } };
  });

  const compare = (repo) => compareCommits('owner', repo, 'v1', { sha: commitSha(repo), treeSha: `${repo}-head` });
  const failed = assert.rejects(compare('failing'), /truncated tree/);
  await setImmediate();
  const healthy = compare('healthy');
  await setImmediate();
  const started = getTree.mock.callCount();
  const expectedStarted = 2 + TREE_FETCH_CONCURRENCY;

  failFirst.resolve();
  try {
    await failed;
  } finally {
    finishInflight.resolve();
  }
  assert.deepEqual((await healthy).files, ['z.ts', 'a.ts']);
  await setImmediate();
  assert.equal(started, expectedStarted);
  assert.equal(getTree.mock.calls.filter(({ arguments: [request] }) => request.repo === 'failing').length, started);
});

test('propagates tree fallback API failures instead of declaring up to date', async (t) => {
  const getTree = stubCappedComparison(t);
  const failure = new Error('Tree request failed');
  getTree.mock.mockImplementation(async () => { throw failure; });
  await assert.rejects(checkPendingRelease('owner', 'repo', 'node'), (error) => error === failure);
});

test('rejects truncated trees on either side instead of declaring up to date', async (t) => {
  for (const truncatedTree of ['merge-base-tree', 'head-tree', 'new-src']) {
    const getTree = stubCappedComparison(t);
    getTree.mock.mockImplementation(async ({ tree_sha }) => ({ data: {
      truncated: tree_sha === truncatedTree,
      tree: tree_sha === 'head-tree' ? [tree('src', 'new-src')] : [],
    } }));
    await assert.rejects(checkPendingRelease('owner', 'repo', 'node'), /truncated tree/);
    t.mock.restoreAll();
  }
});

test('rejects missing comparison tree metadata instead of declaring up to date', async (t) => {
  stubCappedComparison(t);
  getOctokit().repos.compareCommits.mock.mockImplementation(async () => ({ data: {
    files: Array.from({ length: 300 }, (_, index) => ({ filename: `docs/${index}.md` })),
    commits: commits(1),
  } }));
  await assert.rejects(checkPendingRelease('owner', 'repo', 'node'), /missing tree SHA/);
});

for (const field of ['path', 'sha', 'mode', 'type']) {
  test(`rejects a comparison tree entry without ${field}`, async (t) => {
    const getTree = stubCappedComparison(t);
    const entry = tree('src', 'new-src');
    delete entry[field];
    getTree.mock.mockImplementation(async ({ tree_sha }) => ({
      data: { truncated: false, tree: tree_sha === 'head-tree' ? [entry] : [] },
    }));

    await assert.rejects(checkPendingRelease('owner', 'repo', 'node'), {
      message: 'Cannot establish complete comparison: incomplete tree entry',
    });
  });
}

test('uses the pinned head tree to find a dependency change that requires later pages', async (t) => {
  const getTree = stubCappedComparison(t, {
    'merge-base-tree': [blob('package-lock.json', 'old')],
    'head-tree': [blob('package-lock.json', 'new')],
  });
  const compare = getOctokit().repos.compareCommits;
  const { data: firstPage } = await compare();
  compare.mock.resetCalls();
  compare.mock.mockImplementation(async ({ page }) => ({ data: page === 1
    ? { ...firstPage, commits: commits(100).map((item) => ({
      ...item, commit: { ...item.commit, tree: { sha: 'intermediate-tree' } },
    })) }
    : { commits: [{ sha: 'bump', commit: { message: 'Bump example from 1.0.0 to 2.0.0' } }] },
  }));
  mockCommitFiles(t.mock, ['package-lock.json']);
  t.mock.method(getOctokit().repos, 'getContent', async ({ path, ref }) => path === 'package-lock.json'
    ? npmLockResponse(ref, 'v1', { example: '1.0.0' }, { example: '2.0.0' })
    : { data: JSON.stringify({ dependencies: { example: '^2.0.0' } }) });

  const result = await checkPendingRelease('owner', 'repo', 'node');
  assert.equal(result.status, 'pending');
  assert.deepEqual(result.dependencyUpdates, [{ pkg: 'example', from: '1.0.0', to: '2.0.0' }]);
  assert.deepEqual(compare.mock.calls.map(({ arguments: [{ page }] }) => page), [1, 2]);
  assert.deepEqual(getTree.mock.calls.map(({ arguments: [params] }) => params.tree_sha),
    ['merge-base-tree', 'head-tree']);
});

test('does not fetch trees for file lists below the comparison limit', async (t) => {
  const repos = stubRelease(t);
  t.mock.method(repos, 'compareCommits', async () => ({ data: {
    files: Array.from({ length: 299 }, (_, index) => ({ filename: `docs/${index}.md` })),
    commits: commits(1),
  } }));
  const getTree = t.mock.method(getOctokit().git, 'getTree', async () => {
    throw new Error('Unexpected tree request');
  });
  assert.deepEqual(await checkPendingRelease('owner', 'repo', 'node'), { status: 'up-to-date' });
  assert.equal(getTree.mock.callCount(), 0);
});

test('retrieves both rename paths from later commit file pages', async (t) => {
  const getCommit = t.mock.method(getOctokit().repos, 'getCommit', async ({ page }) => ({
    headers: page === 1 ? { link: '<https://api.github.com/?page=2>; rel="next"' } : {},
    data: { files: page === 1
      ? Array.from({ length: 100 }, (_, i) => ({ filename: `docs/${i}.md` }))
      : [{ filename: 'docs/old-gemfile.lock', status: 'renamed', previous_filename: 'Gemfile.lock' }] },
  }));
  const paths = await getCommitFiles('owner', 'repo', 'bump');
  assert.equal(paths.length, 102);
  assert.deepEqual(paths.slice(-2), ['docs/old-gemfile.lock', 'Gemfile.lock']);
  assert.deepEqual(getCommit.mock.calls.map(({ arguments: [params] }) => params),
    [1, 2].map((page) => ({ owner: 'owner', repo: 'repo', ref: 'bump', per_page: 100, page })));
});

test('counts renamed files once against the commit API file limit', async (t) => {
  const files = Array.from({ length: 100 }, (_, i) => ({
    filename: `docs/new-${i}.md`,
    status: 'renamed',
    previous_filename: `docs/old-${i}.md`,
  }));
  const getCommit = t.mock.method(getOctokit().repos, 'getCommit', async ({ page }) => ({
    data: { files: page === 16 ? files.slice(0, 1) : files },
    headers: page < 16 ? { link: '<https://api.github.com/>; rel="next"' } : {},
  }));
  assert.equal((await getCommitFiles('owner', 'repo', 'bump')).length, 3002);
  assert.equal(getCommit.mock.callCount(), 16);
});

test('rejects commit file lookups when the API file limit may hide changes', async (t) => {
  const files = Array.from({ length: 100 }, (_, i) => ({ filename: `docs/${i}.md` }));
  const getCommit = t.mock.method(getOctokit().repos, 'getCommit', async () => ({
    data: { files },
    headers: { link: '<https://api.github.com/?page=2>; rel="next"' },
  }));
  await assert.rejects(getCommitFiles('owner', 'repo', 'bump'), /reached the 3000-file limit/);
  assert.equal(getCommit.mock.callCount(), 30);
});
