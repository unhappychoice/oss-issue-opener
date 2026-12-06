import { isPublicRepository, updateIssueBody } from './github.js';
import { escapeMarkdown, formatChangedSources, formatCodeSpan, formatIssueBody } from './issue-format.js';
import type { DependencyUpdate, MergedPullRequest, PendingIssue, ReleaseDetails } from './types.js';
import { ISSUE_REPO } from './types.js';

const [issueOwner, issueRepo] = ISSUE_REPO.split('/') as [string, string];
const PULL_REQUEST_LIMIT = 30;
const PULL_REQUEST_TITLE_LIMIT = 256;

export const buildPendingReleaseIssue = (
  repo: string,
  changedSources: string[],
  dependencyUpdates: DependencyUpdate[],
  compareUrl: string,
  details?: ReleaseDetails
): PendingIssue => {
  const pullRequestsIncomplete = details?.pullRequestsIncomplete;
  const sections = [
    formatSummary(details),
    formatPullRequests(repo, details?.pullRequests ?? []),
    pullRequestsIncomplete ? 'The merged pull request list is incomplete because some commits could not be loaded.\n' : '',
    formatChangedSources(changedSources),
  ].filter(Boolean);
  const items = dependencyUpdates.map(({ pkg, from, to }) =>
    `- ${formatCodeSpan(pkg)} ${formatCodeSpan(from)} -> ${formatCodeSpan(to)}`);
  const heading = items.length ? '\n**Dependency updates:**\n' : '';
  const links = `\n\n**Diff**: ${compareUrl}
**Releases**: https://github.com/${repo}/releases`;
  return {
    type: 'pending-release',
    ...(pullRequestsIncomplete ? { pullRequestsIncomplete } : {}),
    repo,
    title: `[Pending Release] ${repo}`,
    body: formatIssueBody(`${sections.join('\n')}${heading}`, items, links),
  };
};

export const refreshPendingReleaseIssue = async (number: number, issue: PendingIssue, author: string): Promise<boolean> =>
  !issue.pullRequestsIncomplete && await updateIssueBody(issueOwner, issueRepo, number, async ({ state, title, user, labels, body }) => {
    const eligible = state === 'open' && title === issue.title && user?.login === author &&
      labels.some((label) => (typeof label === 'string' ? label : label.name) === 'pending-release');
    if (!eligible) return undefined;
    if (body === issue.body) return null;
    return await isPublicRepository(issue.repo, issue.repositoryId) ? issue.body : null;
  }) === 'updated';

const formatSummary = (details?: ReleaseDetails): string => {
  if (!details) return 'Changes since last release:\n';
  const { release: { tag, publishedAt }, commitCount } = details;
  const date = publishedAt ? ` (${publishedAt.slice(0, 10)})` : '';
  const commits = commitCount === undefined ? '' : `\n**Commits since release**: ${commitCount}`;
  return `**Latest release**: ${formatCodeSpan(tag)}${date}${commits}\n`;
};

const formatPullRequests = (repo: string, pullRequests: MergedPullRequest[]): string => {
  if (pullRequests.length === 0) return '';
  const lines = pullRequests.slice(0, PULL_REQUEST_LIMIT).map(({ number, title }) =>
    `- [#${number}](https://github.com/${repo}/pull/${number}) ${formatPullRequestTitle(title)}`);
  const hidden = pullRequests.length - PULL_REQUEST_LIMIT;
  return ['**Merged pull requests:**', ...lines, ...(hidden > 0 ? [`- ... and ${hidden} more pull requests`] : [])].join('\n') + '\n';
};

// Titles are rendered in this tracker repository, where @mentions would ping people and #N would
// link to unrelated tracker issues; a zero-width space keeps them readable but inert.
const neutralizeReferences = (text: string): string => text.replace(/([@#])(?=\w)/g, '$1​');

const formatPullRequestTitle = (title: string): string => {
  const characters = Array.from(title.slice(0, (PULL_REQUEST_TITLE_LIMIT + 1) * 2));
  const shortened = characters.length > PULL_REQUEST_TITLE_LIMIT
    ? characters.slice(0, PULL_REQUEST_TITLE_LIMIT).join('') + '…'
    : title;
  return neutralizeReferences(escapeMarkdown(shortened));
};
