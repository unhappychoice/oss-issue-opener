import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePullRequest, trackPullRequests } from '../dist/commit-message.js';

const pages = (...messages) => async function* () {
  for (const page of messages) yield page.map((message, index) => ({ sha: `sha-${index}`, message }));
};

test('parses a merge commit with the pull request title from its body', () => {
  assert.deepEqual(parsePullRequest('Merge pull request #12 from owner/feature\r\n\r\nfeat: add widget\r\n'),
    { number: 12, title: 'feat: add widget' });
});

test('falls back to the branch name for a merge commit without a body', () => {
  assert.deepEqual(parsePullRequest('Merge pull request #12 from owner/feature'), { number: 12, title: 'owner/feature' });
});

test('parses a squash commit subject', () => {
  assert.deepEqual(parsePullRequest('fix: handle empty config (#34)\n\n* detail'), { number: 34, title: 'fix: handle empty config' });
});

test('ignores commits without a pull request reference', () => {
  assert.equal(parsePullRequest('docs: mention #34 in passing'), null);
});

test('rejects zero and unsafe pull request numbers in merge and squash commits', () => {
  for (const number of ['0', '9007199254740993']) {
    assert.equal(parsePullRequest(`Merge pull request #${number} from owner/feature`), null);
    assert.equal(parsePullRequest(`feat: add widget (#${number})`), null);
  }
});

test('tracks unique pull requests in commit order and removes confirmed dependency bumps', async () => {
  const dependencyBump = 'build(deps): bump clap from 1 to 2 (#3)';
  const timeoutBump = 'feat: bump timeout from 10s to 30s';
  const tracker = trackPullRequests(pages(
    ['Merge pull request #2 from owner/a\n\nfeat: first', dependencyBump],
    [`${timeoutBump} (#4)`, 'feat: first again (#2)'],
  ));
  const seen = [];
  for await (const page of tracker.getPages()) seen.push(page.length);
  tracker.recordDependencyBump(dependencyBump);

  assert.deepEqual(seen, [2, 2]);
  assert.equal(tracker.isComplete(), true);
  assert.deepEqual(tracker.pullRequests(), [{ number: 2, title: 'feat: first' }, { number: 4, title: timeoutBump }]);
});

test('removes a merged dependency pull request whose bump commit was confirmed', async () => {
  const tracker = trackPullRequests(pages([
    'chore(deps)(deps): bump clap from 1 to 2',
    'Merge pull request #6 from owner/dependabot/cargo/clap\n\nchore(deps)(deps): bump clap from 1 to 2',
    'Merge pull request #7 from owner/dependabot/npm/eslint\n\nchore(deps-dev): bump eslint from 8 to 9',
  ]));
  await tracker.drain();
  tracker.recordDependencyBump('chore(deps)(deps): bump clap from 1 to 2');

  assert.deepEqual(tracker.pullRequests(), [{ number: 7, title: 'chore(deps-dev): bump eslint from 8 to 9' }]);
});

test('drains pages and keeps pull requests found before a page failure', async () => {
  const tracker = trackPullRequests(async function* () {
    yield [{ sha: 'a', message: 'feat: kept (#5)' }];
    throw new Error('page 2 failed');
  });

  await tracker.drain();
  assert.equal(tracker.isComplete(), false);
  assert.deepEqual(tracker.pullRequests(), [{ number: 5, title: 'feat: kept' }]);
});
