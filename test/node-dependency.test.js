import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkPendingRelease } from '../dist/checker.js';
import { isProductionDependency } from '../dist/dependency.js';
import { getOctokit, MAX_MANIFEST_BYTES, MAX_REPOSITORY_MANIFEST_BYTES } from '../dist/github.js';
import { commitSha, initMockOctokit, mockCommitFiles, npmLock, npmLockResponse, publicRepository } from './helpers/github.mjs';

initMockOctokit('test-token');

for (const scenario of ['diverged', 'reverted', 'ancestor']) {
  test(`verifies a production npm bump against the merge base with a ${scenario} release history`, async (t) => {
    const { repos } = getOctokit();
    const tagSha = commitSha('refs/tags/v1');
    const mergeBaseSha = scenario === 'ancestor' ? tagSha : commitSha('merge-base');
    const headSha = commitSha('heads/main');
    const reverted = scenario === 'reverted';
    t.mock.method(repos, 'listReleases', async () => ({ data: [{ tag_name: 'v1' }] }));
    t.mock.method(repos, 'get', async () => ({ data: { ...publicRepository, default_branch: 'main' } }));
    mockCommitFiles(t.mock, ['package.json']);
    t.mock.method(repos, 'compareCommits', async () => ({ data: {
      merge_base_commit: { sha: mergeBaseSha },
      files: [{ filename: 'package.json' }],
      commits: [
        { sha: 'bump', commit: { message: 'Bump foo from 1.0.0 to 1.1.0' } },
        ...(reverted ? [{ sha: 'revert', commit: { message: 'Revert bump and edit package metadata' } }] : []),
      ],
    } }));
    const versions = {
      [tagSha]: '1.1.0',
      [mergeBaseSha]: '1.0.0',
      [headSha]: reverted ? '1.0.0' : '1.1.0',
    };
    const contents = t.mock.method(repos, 'getContent', async ({ path, ref }) => {
      assert.equal(path, 'package.json');
      assert.ok(Object.hasOwn(versions, ref));
      return { data: JSON.stringify({
        dependencies: { foo: versions[ref] },
        ...(reverted && ref === headSha ? { description: 'Updated metadata' } : {}),
      }) };
    });

    assert.deepEqual(await checkPendingRelease('owner', 'repo', 'node'), reverted ? { status: 'up-to-date' } : {
      status: 'pending',
      release: { tag: 'v1' },
      changedSources: [],
      dependencyUpdates: [{ pkg: 'foo', from: '1.0.0', to: '1.1.0' }],
      compareUrl: `https://github.com/owner/repo/compare/${tagSha}...${headSha}`,
    });
    assert.deepEqual(contents.mock.calls.map(({ arguments: [{ ref }] }) => ref), [headSha, mergeBaseSha]);
  });
}

for (const scenario of ['duplicate head read', 'baseline read', 'baseline parse']) {
  test(`checks a manifest-only production bump with a ${scenario} failure`, async (t) => {
    const { repos } = getOctokit();
    const baseSha = commitSha('refs/tags/v1');
    const headSha = commitSha('heads/main');
    const unavailable = Object.assign(new Error('package.json HTTP 503'), { status: 503 });
    t.mock.method(repos, 'listReleases', async () => ({ data: [{ tag_name: 'v1' }] }));
    t.mock.method(repos, 'get', async () => ({ data: { ...publicRepository, default_branch: 'main' } }));
    mockCommitFiles(t.mock, ['package.json']);
    t.mock.method(repos, 'compareCommits', async () => ({ data: {
      files: [{ filename: 'package.json' }],
      commits: [
        { sha: 'bump', commit: { message: 'Bump runtime from 1.0.0 to 2.0.0' } },
        { sha: 'helper', commit: { message: 'Bump helper from 1.0.0 to 2.0.0' } },
      ],
    } }));
    let headReads = 0;
    const contents = t.mock.method(repos, 'getContent', async ({ path, ref }) => {
      assert.equal(path, 'package.json');
      if (ref === headSha) {
        if (++headReads > 1) throw unavailable;
        return { data: '{"dependencies":{"runtime":"^2.0.0","helper":"^1.0.0"}}' };
      }
      assert.equal(ref, baseSha);
      if (scenario === 'baseline read') throw unavailable;
      return { data: scenario === 'baseline parse' ? '{' : '{"dependencies":{"runtime":"^1.0.0"}}' };
    });

    const release = await checkPendingRelease('owner', 'repo', 'node');
    if (scenario === 'duplicate head read') {
      assert.deepEqual(release, {
        status: 'pending',
        release: { tag: 'v1' },
        changedSources: [],
        dependencyUpdates: [{ pkg: 'runtime', from: '1.0.0', to: '2.0.0' }],
        compareUrl: `https://github.com/owner/repo/compare/${baseSha}...${headSha}`,
      });
    } else {
      assert.equal(release.status, 'incomplete');
      assert.equal(release.lookupErrors.length, 1);
      if (scenario === 'baseline read') assert.equal(release.lookupErrors[0], unavailable);
      else assert.ok(release.lookupErrors[0] instanceof SyntaxError);
    }
    assert.deepEqual(contents.mock.calls.map(({ arguments: [{ ref }] }) => ref), [headSha, baseSha]);
  });
}

test('charges both pinned Node manifests to the shared repository budget', async (t) => {
  const { repos } = getOctokit();
  const baseSha = commitSha('refs/tags/v1');
  const headSha = commitSha('heads/main');
  const gemspecCount = MAX_REPOSITORY_MANIFEST_BYTES / MAX_MANIFEST_BYTES - 1;
  const gemspecs = Array.from({ length: gemspecCount }, (_, index) => `gem-${index}.gemspec`);
  const gemspec = '#'.padEnd(MAX_MANIFEST_BYTES);
  t.mock.method(repos, 'listReleases', async () => ({ data: [{ tag_name: 'v1' }] }));
  t.mock.method(repos, 'get', async () => ({ data: { ...publicRepository, default_branch: 'main' } }));
  mockCommitFiles(t.mock, ['package.json']);
  t.mock.method(repos, 'compareCommits', async () => ({ data: {
    files: [{ filename: 'package.json' }, { filename: 'Gemfile.lock' }],
    commits: [{ sha: 'bump', commit: { message: 'Bump runtime from 1.0.0 to 2.0.0' } }],
  } }));
  const contents = t.mock.method(repos, 'getContent', async ({ path, ref }) => {
    if (gemspecs.includes(path)) return { data: gemspec };
    assert.equal(path, 'package.json');
    const version = ref === baseSha ? '1.0.0' : '2.0.0';
    return { data: JSON.stringify({ dependencies: { runtime: version } }).padEnd(MAX_MANIFEST_BYTES / 2 + 1) };
  });

  const release = await checkPendingRelease('owner', 'repo', ['node', 'ruby'], undefined, async () => gemspecs);
  assert.equal(release.status, 'incomplete');
  assert.equal(release.lookupErrors.length, 1);
  assert.match(release.lookupErrors[0].message, /Manifest budget exceeded for owner\/repo/);
  const reads = contents.mock.calls.map(({ arguments: [request] }) => request);
  assert.deepEqual(reads.filter(({ path }) => path === 'package.json').map(({ ref }) => ref), [headSha, baseSha]);
});

for (const lockfile of ['pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']) {
  test(`reports a production bump in ${lockfile} alongside a manifest metadata edit`, async (t) => {
    const { repos } = getOctokit();
    const baseSha = commitSha('refs/tags/v1');
    const headSha = commitSha('heads/main');
    const paths = ['package.json', lockfile];
    t.mock.method(repos, 'listReleases', async () => ({ data: [{ tag_name: 'v1' }] }));
    t.mock.method(repos, 'get', async () => ({ data: { ...publicRepository, default_branch: 'main' } }));
    mockCommitFiles(t.mock, paths);
    t.mock.method(repos, 'compareCommits', async () => ({ data: {
      files: paths.map((filename) => ({ filename })),
      commits: [{ sha: 'bump', commit: { message: 'Bump lib from 1.0.0 to 1.1.0' } }],
    } }));
    const contents = t.mock.method(repos, 'getContent', async ({ path, ref }) => {
      assert.equal(path, 'package.json');
      return { data: JSON.stringify({
        description: ref === baseSha ? 'Original description' : 'Updated description',
        dependencies: { lib: '^1.0.0' },
      }) };
    });

    assert.deepEqual(await checkPendingRelease('owner', 'repo', 'node'), {
      status: 'pending',
      release: { tag: 'v1' },
      changedSources: [],
      dependencyUpdates: [{ pkg: 'lib', from: '1.0.0', to: '1.1.0' }],
      compareUrl: `https://github.com/owner/repo/compare/${baseSha}...${headSha}`,
    });
    assert.deepEqual(contents.mock.calls.map(({ arguments: [{ ref }] }) => ref), [headSha, baseSha]);
  });
}

for (const path of ['package-lock.json', 'package.json']) {
  test(`reports only the surviving bump after partially reverting updates in ${path}`, async (t) => {
    const { repos } = getOctokit();
    const baseSha = commitSha('refs/tags/v1');
    t.mock.method(repos, 'listReleases', async () => ({ data: [{ tag_name: 'v1' }] }));
    t.mock.method(repos, 'get', async () => ({ data: { ...publicRepository, default_branch: 'main' } }));
    mockCommitFiles(t.mock, [path]);
    t.mock.method(repos, 'compareCommits', async () => ({ data: {
      files: [{ filename: path }],
      commits: [
        { sha: 'first', commit: { message: 'Bump runtime from 1.0.0 to 1.1.0' } },
        { sha: 'second', commit: { message: 'Bump runtime from 1.1.0 to 1.2.0' } },
        { sha: 'revert', commit: { message: 'Restore runtime to 1.1.0' } },
      ],
    } }));
    t.mock.method(repos, 'getContent', async ({ path: file, ref }) => file === 'package-lock.json'
      ? npmLockResponse(ref, 'v1', { runtime: '1.0.0' }, { runtime: '1.1.0' })
      : { data: JSON.stringify({ dependencies: { runtime: ref === baseSha ? '^1.0.0' : '^1.1.0' } }) });

    const release = await checkPendingRelease('owner', 'repo', 'node');
    assert.equal(release.status, 'pending');
    assert.deepEqual(release.dependencyUpdates, [{ pkg: 'runtime', from: '1.0.0', to: '1.1.0' }]);
  });
}

for (const manifestChanged of [true, false]) {
  test(`reports each failed npm snapshot once when the manifest ${manifestChanged ? 'confirms a bump' : 'is unchanged'}`, async (t) => {
    const { repos } = getOctokit();
    const baseSha = commitSha('refs/tags/v1');
    const headSha = commitSha('heads/main');
    const paths = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json'];
    const lockError = Object.assign(new Error('Lockfile lookup failed'), { status: 503 });
    const failedReads = manifestChanged
      ? [['package-lock.json', baseSha], ['package-lock.json', headSha], ['npm-shrinkwrap.json', baseSha]]
      : [['package-lock.json', baseSha]];
    t.mock.method(repos, 'listReleases', async () => ({ data: [{ tag_name: 'v1' }] }));
    t.mock.method(repos, 'get', async () => ({ data: { ...publicRepository, default_branch: 'main' } }));
    mockCommitFiles(t.mock, paths);
    t.mock.method(repos, 'compareCommits', async () => ({ data: {
      files: paths.map((filename) => ({ filename })),
      commits: [
        { sha: 'first', commit: { message: 'Bump runtime from 1.0.0 to 2.0.0' } },
        { sha: 'second', commit: { message: 'Bump helper from 1.0.0 to 2.0.0' } },
      ],
    } }));
    const contents = t.mock.method(repos, 'getContent', async ({ path, ref }) => {
      if (failedReads.some(([file, sha]) => file === path && sha === ref)) throw lockError;
      if (path !== 'package.json') return { data: npmLock({ runtime: '1.0.0', helper: '1.0.0' }) };
      const version = manifestChanged && ref === baseSha ? '^1.0.0' : '^2.0.0';
      return { data: JSON.stringify({ dependencies: { runtime: version, helper: '^1.0.0' } }) };
    });

    const lookupErrors = failedReads.map(() => lockError);
    assert.deepEqual(await checkPendingRelease('owner', 'repo', 'node'), manifestChanged ? {
      status: 'pending',
      release: { tag: 'v1' },
      changedSources: [],
      dependencyUpdates: [{ pkg: 'runtime', from: '1.0.0', to: '2.0.0' }],
      compareUrl: `https://github.com/owner/repo/compare/${baseSha}...${headSha}`,
      lookupErrors,
    } : { status: 'incomplete', lookupErrors });
    const lockReads = contents.mock.calls.map(({ arguments: [{ path, ref }] }) => [path, ref])
      .filter(([path]) => path !== 'package.json');
    assert.deepEqual(lockReads.sort(), paths.slice(1).flatMap((path) => [[path, baseSha], [path, headSha]]).sort());
  });
}

test('reports a malformed npm lockfile alongside confirmed source changes', async (t) => {
  const { repos } = getOctokit();
  const baseSha = commitSha('refs/tags/v1');
  const headSha = commitSha('heads/main');
  t.mock.method(repos, 'listReleases', async () => ({ data: [{ tag_name: 'v1' }] }));
  t.mock.method(repos, 'get', async () => ({ data: { ...publicRepository, default_branch: 'main' } }));
  mockCommitFiles(t.mock, ['package-lock.json']);
  t.mock.method(repos, 'compareCommits', async () => ({ data: {
    files: [{ filename: 'package-lock.json' }, { filename: 'src/index.ts' }],
    commits: [{ sha: 'bump', commit: { message: 'Bump runtime from 1.0.0 to 2.0.0' } }],
  } }));
  t.mock.method(repos, 'getContent', async ({ path, ref }) => {
    if (path === 'package.json') return { data: JSON.stringify({ dependencies: { runtime: '^2.0.0' } }) };
    assert.equal(path, 'package-lock.json');
    return { data: ref === headSha ? '{"packages":' : npmLock({ runtime: '1.0.0' }) };
  });

  const { lookupErrors, ...release } = await checkPendingRelease('owner', 'repo', 'node');
  assert.deepEqual(release, {
    status: 'pending',
    release: { tag: 'v1' },
    changedSources: ['src/index.ts'],
    dependencyUpdates: [],
    compareUrl: `https://github.com/owner/repo/compare/${baseSha}...${headSha}`,
  });
  assert.equal(lookupErrors?.length, 1);
  assert.ok(lookupErrors[0] instanceof SyntaxError);
});

for (const [name, data, expected] of [
  ['malformed manifest', '{"dependencies":', { status: 'incomplete' }],
  ['malformed manifest with source changes', '{"dependencies":', {
    status: 'pending',
    release: { tag: 'v1' },
    changedSources: ['src/index.ts'],
    dependencyUpdates: [],
    compareUrl: `https://github.com/owner/repo/compare/${commitSha('refs/tags/v1')}...${commitSha('heads/main')}`,
  }],
  ['valid manifest with a development dependency', '{"devDependencies":{"lodash":"4.17.21"}}', { status: 'up-to-date' }],
]) {
  test(`checks a lockfile-only bump against a ${name}`, async (t) => {
    const { repos } = getOctokit();
    const files = ['package-lock.json', ...(expected.changedSources ?? [])];
    t.mock.method(repos, 'listReleases', async () => ({ data: [{ tag_name: 'v1' }] }));
    t.mock.method(repos, 'get', async () => ({ data: { ...publicRepository, default_branch: 'main' } }));
    mockCommitFiles(t.mock, ['package-lock.json']);
    t.mock.method(repos, 'compareCommits', async () => ({ data: {
      files: files.map((filename) => ({ filename })),
      commits: [{ sha: 'bump', commit: { message: 'Bump lodash from 4.17.20 to 4.17.21' } }],
    } }));
    const contents = t.mock.method(repos, 'getContent', async () => ({ data }));

    const { lookupErrors, ...release } = await checkPendingRelease('owner', 'repo', 'node');
    assert.deepEqual(release, expected);
    if (expected.status === 'up-to-date') {
      assert.equal(lookupErrors, undefined);
    } else {
      assert.equal(lookupErrors?.length, 1);
      assert.ok(lookupErrors[0] instanceof SyntaxError);
    }
    assert.equal(repos.getCommit.mock.calls.some(({ arguments: [{ page }] }) => page !== undefined), false);
    assert.deepEqual(contents.mock.calls.map(({ arguments: [{ path, ref }] }) => [path, ref]), [
      ['package.json', commitSha('heads/main')],
    ]);
  });
}

const cases = [
  ...['constructor', 'toString', 'hasOwnProperty'].flatMap((pkg) => [
    ['empty dependencies', { dependencies: {} }, pkg, false],
    ['absent dependencies', {}, pkg, false],
  ]),
  ['declared constructor', { dependencies: { constructor: '^2.0.0' } }, 'constructor', true],
];

cases.forEach(([name, manifest, pkg, expected]) => {
  test(`Node production dependency detection: ${name} for ${pkg}`, async (t) => {
    t.mock.method(getOctokit().repos, 'getContent', async () => ({
      data: JSON.stringify(manifest),
    }));

    assert.equal(await isProductionDependency('owner', 'repo', pkg, 'node'), expected);
  });

  test(`Node dependency-only release decision: ${name} for ${pkg}`, async (t) => {
    const repos = getOctokit().repos;
    t.mock.method(repos, 'getContent', async ({ path, ref }) => path === 'package-lock.json'
      ? npmLockResponse(ref, 'v1', { [pkg]: '1.0.0' }, { [pkg]: '2.0.0' })
      : { data: JSON.stringify(manifest) });
    t.mock.method(repos, 'listReleases', async () => ({ data: [{ tag_name: 'v1' }] }));
    t.mock.method(repos, 'get', async () => ({ data: { ...publicRepository, default_branch: 'main' } }));
    mockCommitFiles(t.mock, ['package-lock.json']);
    t.mock.method(repos, 'compareCommits', async () => ({ data: {
      files: [{ filename: 'package-lock.json' }],
      commits: [{ sha: 'bump', commit: { message: `Bump ${pkg} from 1.0.0 to 2.0.0` } }],
    } }));

    assert.deepEqual(await checkPendingRelease('owner', 'repo', 'node'), expected ? {
      status: 'pending',
      release: { tag: 'v1' },
      changedSources: [],
      dependencyUpdates: [{ pkg: 'constructor', from: '1.0.0', to: '2.0.0' }],
      compareUrl: `https://github.com/owner/repo/compare/${commitSha('refs/tags/v1')}...${commitSha('heads/main')}`,
    } : { status: 'up-to-date' });
  });
});

test('ignores a reverted production bump in package-lock.json when an unrelated yarn.lock change is also present', async (t) => {
  const { repos } = getOctokit();
  t.mock.method(repos, 'listReleases', async () => ({ data: [{ tag_name: 'v1' }] }));
  t.mock.method(repos, 'get', async () => ({ data: { ...publicRepository, default_branch: 'main' } }));
  mockCommitFiles(t.mock, ['package-lock.json']);
  t.mock.method(repos, 'compareCommits', async () => ({ data: {
    files: [{ filename: 'package-lock.json' }, { filename: 'yarn.lock' }],
    commits: [{ sha: 'bump', commit: { message: 'Bump runtime from 1.0.0 to 2.0.0' } }],
  } }));
  t.mock.method(repos, 'getContent', async ({ path }) => {
    if (path === 'package.json') return { data: JSON.stringify({ dependencies: { runtime: '^1.0.0' } }) };
    assert.equal(path, 'package-lock.json');
    return { data: npmLock({ runtime: '1.0.0' }) };
  });

  assert.deepEqual(await checkPendingRelease('owner', 'repo', 'node'), { status: 'up-to-date' });
});

for (const [lockfile, lockVersion, survivingProduction] of [
  ['package-lock.json', 3, false],
  ['package-lock.json', 3, true],
  ['npm-shrinkwrap.json', 1, true],
]) {
  test(`ignores a reverted production bump in ${lockfile} alongside a surviving ${survivingProduction ? 'production' : 'development'} bump`, async (t) => {
    const { repos } = getOctokit();
    const baseSha = commitSha('refs/tags/v1');
    const headSha = commitSha('heads/main');
    const surviving = survivingProduction ? '@scope/runtime' : 'tool';
    const message = 'Bump lib from 1.0.0 to 1.1.0';
    t.mock.method(repos, 'listReleases', async () => ({ data: [{ tag_name: 'v1' }] }));
    t.mock.method(repos, 'get', async () => ({ data: { ...publicRepository, default_branch: 'main' } }));
    mockCommitFiles(t.mock, [lockfile]);
    t.mock.method(repos, 'compareCommits', async () => ({ data: {
      files: [{ filename: lockfile }],
      commits: [
        { sha: 'bump-lib', commit: { message } },
        { sha: 'revert', commit: { message: 'Restore the released version of lib' } },
        { sha: 'bump-surviving', commit: { message: `Bump ${surviving} from 2.0.0 to 2.1.0` } },
      ],
    } }));
    const contents = t.mock.method(repos, 'getContent', async ({ path, ref }) => {
      if (path === 'package.json') return { data: JSON.stringify({
        dependencies: { lib: '^1.0.0', '@scope/runtime': '^2.0.0' },
        devDependencies: { tool: '^2.0.0' },
      }) };
      assert.equal(path, lockfile);
      const version = ref === baseSha ? '2.0.0' : '2.1.0';
      const versions = { lib: '1.0.0', [surviving]: version };
      if (lockVersion === 3) return { data: npmLock(versions) };
      return { data: JSON.stringify({
        lockfileVersion: 1,
        dependencies: { lib: { version: '1.0.0' }, [surviving]: { version } },
      }) };
    });

    const release = await checkPendingRelease('owner', 'repo', 'node');
    assert.deepEqual(release, survivingProduction ? {
      status: 'pending',
      release: { tag: 'v1' },
      changedSources: [],
      dependencyUpdates: [{ pkg: surviving, from: '2.0.0', to: '2.1.0' }],
      compareUrl: `https://github.com/owner/repo/compare/${baseSha}...${headSha}`,
    } : { status: 'up-to-date' });
    assert.deepEqual(contents.mock.calls.map(({ arguments: [{ path, ref }] }) => [path, ref]), [
      ['package.json', headSha], [lockfile, baseSha], [lockfile, headSha],
    ]);
  });
}
