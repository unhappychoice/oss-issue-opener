import type { ComparedCommit } from './github.js';
import type { DependencyUpdate, MergedPullRequest } from './types.js';

const BUMP_SUBJECT = /^(?:[a-z]+(?:\([^\r\n)]+\))*!?: )?bump (\S+) from (\S+) to (\S+)/i;
const MERGE_SUBJECT = /^Merge pull request #(\d+) from (\S+)/;
const SQUASH_SUBJECT = /^(.*\S) \(#(\d+)\)$/;

export const parseBumpCommit = (msg: string): DependencyUpdate | null => {
  const match = msg.match(BUMP_SUBJECT);
  return match ? { pkg: match[1], from: match[2], to: match[3] } : null;
};

export const parsePullRequest = (msg: string): MergedPullRequest | null => {
  const [subject, ...rest] = msg.split(/\r?\n/);
  const merge = subject.match(MERGE_SUBJECT);
  if (merge) return validPullRequest(merge[1], rest.map((line) => line.trim()).find(Boolean) ?? merge[2]);
  const squash = subject.match(SQUASH_SUBJECT);
  return squash ? validPullRequest(squash[2], squash[1]) : null;
};

// Records merged pull requests while the dependency scan pages through the comparison, so the
// release issue can list them without paging the comparison a second time.
export const trackPullRequests = (getCommitPages: () => AsyncIterable<ComparedCommit[]>) => {
  const found = new Map<number, MergedPullRequest>();
  const dependencyPullRequests = new Set<number>();
  const dependencyBumps = new Set<string>();
  let complete = false;
  const record = (page: ComparedCommit[]) => page
    .map(({ message }) => parsePullRequest(message))
    .filter((pr): pr is MergedPullRequest => pr !== null)
    .forEach((pr) => found.has(pr.number) || found.set(pr.number, pr));
  const getPages = async function* () {
    for await (const page of getCommitPages()) {
      record(page);
      yield page;
    }
    complete = true;
  };
  const drain = async () => {
    for await (const page of getPages()) void page;
  };
  // A merge commit carries the bump only in its pull request title, so production bumps are also
  // matched by their parsed update to hide merged dependency pull requests.
  const recordDependencyBump = (message: string) => {
    const pr = parsePullRequest(message);
    if (pr) dependencyPullRequests.add(pr.number);
    const bump = parseBumpCommit(message);
    if (bump) dependencyBumps.add(bumpKey(bump));
  };
  const isDependencyPullRequest = ({ number, title }: MergedPullRequest) => {
    const bump = parseBumpCommit(title);
    return dependencyPullRequests.has(number) || (bump !== null && dependencyBumps.has(bumpKey(bump)));
  };
  return {
    getPages, recordDependencyBump,
    drain: () => drain().catch(() => undefined),
    isComplete: () => complete,
    pullRequests: () => [...found.values()].filter((pr) => !isDependencyPullRequest(pr)),
  };
};

const bumpKey = ({ pkg, from, to }: DependencyUpdate): string => JSON.stringify([pkg, from, to]);

const validPullRequest = (identifier: string, title: string): MergedPullRequest | null => {
  const number = Number(identifier);
  return Number.isSafeInteger(number) && number > 0 ? { number, title } : null;
};
