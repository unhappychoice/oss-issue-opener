import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getOctokit, initOctokit } from '../dist/github.js';
import { ISSUE_BODY_LIMIT } from '../dist/issue-format.js';
import { createIssuesInBatch } from '../dist/issue.js';
import { buildPendingReleaseIssue, refreshPendingReleaseIssue } from '../dist/release-issue.js';
import { mockPublicRepository } from './helpers/github.mjs';

const compareUrl = 'https://github.com/owner/repo/compare/a...b';
const details = (overrides = {}) => ({
  release: { tag: 'v1.2.0', publishedAt: '2026-11-20T03:04:05Z' }, commitCount: 7, ...overrides,
});

test('renders the release summary, merged pull requests, sources, and dependency updates', () => {
  const { body } = buildPendingReleaseIssue('owner/repo', ['src/a.ts'], [{ pkg: 'clap', from: '1', to: '2' }], compareUrl,
    details({ pullRequests: [{ number: 3, title: 'feat: add widget' }] }));

  assert.equal(body, [
    '**Latest release**: ` v1.2.0 ` (2026-11-20)',
    '**Commits since release**: 7',
    '',
    '**Merged pull requests:**',
    '- [#3](https://github.com/owner/repo/pull/3) feat: add widget',
    '',
    '**Source code changes:**',
    '- `src/a.ts`',
    '',
    '**Dependency updates:**',
    '- ` clap ` ` 1 ` -> ` 2 `',
    '',
    `**Diff**: ${compareUrl}`,
    '**Releases**: https://github.com/owner/repo/releases',
  ].join('\n'));
});

test('omits the date and commit count when they are unknown', () => {
  const { body } = buildPendingReleaseIssue('owner/repo', ['src/a.ts'], [], compareUrl, { release: { tag: 'v1' } });

  assert.ok(body.startsWith('**Latest release**: ` v1 `\n\n**Source code changes:**'));
});

test('neutralizes mentions and issue references in pull request titles', () => {
  const { body } = buildPendingReleaseIssue('owner/repo', [], [], compareUrl,
    details({ pullRequests: [{ number: 9, title: 'fix [link](x) for @alice, see #12' }] }));

  assert.ok(body.includes('- [#9](https://github.com/owner/repo/pull/9) fix \\[link\\]\\(x\\) for @​alice, see #​12'));
});

test('summarizes pull requests beyond the display limit', () => {
  const pullRequests = Array.from({ length: 32 }, (_, index) => ({ number: index + 1, title: `change ${index + 1}` }));
  const { body } = buildPendingReleaseIssue('owner/repo', [], [], compareUrl, details({ pullRequests }));

  assert.ok(body.includes('/pull/30) change 30\n- ... and 2 more pull requests\n'));
  assert.ok(!body.includes('/pull/31)'));
});

test('bounds long escaped pull request titles and retains the compare link', () => {
  const title = '[@alice](#123)`'.repeat(5000);
  const pullRequests = Array.from({ length: 30 }, (_, index) => ({ number: index + 1, title }));
  const dependencies = [{ pkg: 'package', from: '1', to: '2' }];
  const { body } = buildPendingReleaseIssue('owner/repo', ['src/a.ts'], dependencies, compareUrl, details({ pullRequests }));

  assert.ok(body.length <= ISSUE_BODY_LIMIT);
  assert.match(body, /…\n/);
  assert.ok(body.includes('/pull/30)'));
  assert.ok(body.includes('- ` package ` ` 1 ` -> ` 2 `'));
  assert.ok(body.includes(compareUrl));
});

const setupRefresh = (t, current, author = 'bot') => {
  initOctokit('test-token');
  mockPublicRepository(t.mock);
  t.mock.method(getOctokit().issues, 'get', async () => ({ data: current }));
  const update = t.mock.method(getOctokit().issues, 'update', async () => ({ data: {} }));
  t.after(() => t.mock.restoreAll());
  return { update, refresh: (issue) => refreshPendingReleaseIssue(1, issue, author) };
};

const fresh = buildPendingReleaseIssue('owner/repo', ['src/a.ts'], [], compareUrl, details());
const listed = { number: 1, state: 'open', title: fresh.title, user: { login: 'bot' }, labels: [{ name: 'pending-release' }], body: 'old body' };

test('rewrites the body of an open pending release issue created by the scanner', async (t) => {
  const { update, refresh } = setupRefresh(t, listed);

  assert.equal(await refresh(fresh), true);
  assert.deepEqual(update.mock.calls[0].arguments[0],
    { owner: 'unhappychoice', repo: 'oss-issue-opener', issue_number: 1, body: fresh.body });
});

for (const [scenario, changes] of [
  ['already current', { body: fresh.body }],
  ['closed', { state: 'closed' }],
  ['created by someone else', { user: { login: 'someone-else' } }],
  ['retitled', { title: 'Something else' }],
  ['missing the pending-release label', { labels: ['ci-failure'] }],
]) {
  test(`leaves a pending release issue alone when it is ${scenario}`, async (t) => {
    const { update, refresh } = setupRefresh(t, { ...listed, ...changes });

    assert.equal(await refresh(fresh), false);
    assert.equal(update.mock.callCount(), 0);
  });
}

test('skips the rewrite when the source repository is not public', async (t) => {
  const { update, refresh } = setupRefresh(t, listed);
  getOctokit().repos.get.mock.mockImplementation(async () => ({ data: { private: true, visibility: 'private' } }));

  assert.equal(await refresh(fresh), false);
  assert.equal(update.mock.callCount(), 0);
});

test('a batch refreshes an existing pending release issue instead of creating a duplicate', async (t) => {
  const { update } = setupRefresh(t, listed);
  t.mock.method(getOctokit(), 'paginate', async () => [listed]);
  t.mock.method(getOctokit().users, 'getAuthenticated', async () => ({ data: { login: 'bot' } }));
  const create = t.mock.method(getOctokit().issues, 'create', async () => { throw new Error('unexpected create'); });
  const logs = t.mock.method(console, 'log', () => {});

  await createIssuesInBatch([fresh]);

  assert.equal(create.mock.callCount(), 0);
  assert.equal(update.mock.calls[0].arguments[0].body, fresh.body);
  assert.ok(logs.mock.calls.some(({ arguments: [message] }) => message === `  [updated] ${fresh.title} (#1)`));
});

test('keeps the current issue body when comparison pagination is incomplete', async (t) => {
  const { update, refresh } = setupRefresh(t, listed);
  const partial = buildPendingReleaseIssue('owner/repo', ['src/a.ts'], [], compareUrl,
    details({ pullRequestsIncomplete: true }));
  t.mock.method(getOctokit(), 'paginate', async () => [listed]);

  assert.equal(await refresh(partial), false);
  await createIssuesInBatch([partial]);

  assert.equal(getOctokit().issues.get.mock.callCount(), 0);
  assert.equal(update.mock.callCount(), 0);
});

test('refreshes all eligible issues with the same title even when a human issue is listed last', async (t) => {
  const { update } = setupRefresh(t, listed);
  const matches = [listed, { ...listed, number: 2 }, { ...listed, number: 3, user: { login: 'human' } }];
  getOctokit().issues.get.mock.mockImplementation(async ({ issue_number }) => ({
    data: matches.find(({ number }) => number === issue_number),
  }));
  t.mock.method(getOctokit(), 'paginate', async () => matches);
  t.mock.method(getOctokit().users, 'getAuthenticated', async () => ({ data: { login: 'bot' } }));

  await createIssuesInBatch([fresh]);

  assert.deepEqual(update.mock.calls.map(({ arguments: [{ issue_number }] }) => issue_number), [1, 2]);
});

test('continues refreshing same-title issues when one update fails', async (t) => {
  const { update } = setupRefresh(t, listed);
  t.mock.method(getOctokit(), 'paginate', async () => [listed, { ...listed, number: 2 }]);
  t.mock.method(getOctokit().users, 'getAuthenticated', async () => ({ data: { login: 'bot' } }));
  update.mock.mockImplementation(async ({ issue_number }) => {
    if (issue_number === 1) throw new Error('Update failed');
    return { data: {} };
  });
  t.mock.method(console, 'error', () => {});

  await assert.rejects(createIssuesInBatch([fresh]), { message: 'Issue batch failed with 1 errors' });
  assert.deepEqual(update.mock.calls.map(({ arguments: [{ issue_number }] }) => issue_number), [1, 2]);
});
