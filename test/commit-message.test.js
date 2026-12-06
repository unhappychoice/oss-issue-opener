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

test('tracks unique non-bump pull requests in commit order while passing pages through', async () => {
  const tracker = trackPullRequests(pages(
    ['Merge pull request #2 from owner/a\n\nfeat: first', 'build(deps): bump clap from 1 to 2 (#3)'],
    ['Merge pull request #3 from owner/dependabot/cargo/clap\n\nchore(deps)(deps): bump clap from 1 to 2', 'feat: second (#4)', 'feat: first again (#2)'],
  ));
  const seen = [];
  for await (const page of tracker.getPages()) seen.push(page.length);

  assert.deepEqual(seen, [2, 3]);
  assert.deepEqual(tracker.pullRequests(), [{ number: 2, title: 'feat: first' }, { number: 4, title: 'feat: second' }]);
});

test('drains pages and keeps pull requests found before a page failure', async () => {
  const tracker = trackPullRequests(async function* () {
    yield [{ sha: 'a', message: 'feat: kept (#5)' }];
    throw new Error('page 2 failed');
  });

  assert.equal(await tracker.drain(), undefined);
  assert.deepEqual(tracker.pullRequests(), [{ number: 5, title: 'feat: kept' }]);
});
