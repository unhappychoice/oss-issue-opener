import { createHash } from 'node:crypto';
import { mock } from 'node:test';
import { getOctokit, initOctokit } from '../../dist/github.js';

export const commitSha = (ref) => createHash('sha1').update(ref).digest('hex');

export const publicRepository = { private: false, visibility: 'public' };

export const mockPublicRepository = (tracker) =>
  tracker.method(getOctokit().repos, 'get', async () => ({ data: publicRepository }));

export const initMockOctokit = (token) => {
  initOctokit(token);
  mockPublicRepository(mock);
  mock.method(getOctokit().repos, 'getBranch', async ({ branch }) => ({
    data: { commit: { sha: commitSha(`heads/${branch}`), commit: { tree: { sha: 'head-tree' } } } },
  }));
  mock.method(getOctokit().repos, 'getCommit', async ({ ref }) => ({
    data: commitSha(ref),
  }));
};

export const mockCheckRunIterator = (tracker, iterate) => {
  const client = getOctokit();
  tracker.method(client.checks, 'listSuitesForRef', async () => ({ data: { total_count: 0, check_suites: [] } }));
  return tracker.method(client.paginate, 'iterator', iterate);
};

export const mockCommitFiles = (tracker, paths) => {
  const { repos } = getOctokit();
  const resolveCommit = repos.getCommit.bind(repos);
  tracker.method(repos, 'getCommit', async (params) => params.page === undefined
    ? resolveCommit(params)
    : { data: { files: paths?.map((filename) => ({ filename })) } });
};

export const mockRubyRepository = (gemspec, gemfile = '') => {
  initMockOctokit('test-token');
  const repos = getOctokit().repos;
  mock.method(repos, 'getContent', async ({ path }) => ({
    data: path === '' ? [{ name: 'example.gemspec' }, { name: 'Gemfile' }] : path.endsWith('.gemspec') ? gemspec : gemfile,
  }));
  mock.method(repos, 'listReleases', async () => ({ data: [{ tag_name: 'v1' }] }));
  mock.method(repos, 'get', async () => ({ data: { ...publicRepository, default_branch: 'main' } }));
  mockCommitFiles(mock, ['Gemfile.lock']);
  mock.method(repos, 'compareCommits', async ({ repo }) => ({ data: {
    files: [{ filename: 'Gemfile.lock' }],
    commits: [{ sha: 'bump', commit: { message: repo === 'malicious'
      ? 'Bump (a+)+$ from 1 to 2' : 'Bump rake from 1 to 2' } }],
  } }));
};

export const npmLock = (versions) => JSON.stringify({
  lockfileVersion: 3,
  packages: Object.fromEntries(Object.entries(versions).map(([pkg, version]) =>
    [`node_modules/${pkg}`, { version }]
  )),
});

export const npmLockResponse = (ref, tag, before, after) => ({
  data: npmLock(ref === commitSha(`refs/tags/${tag}`) ? before : after),
});
