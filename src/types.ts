export interface Repository {
  id?: number;
  fullName: string;
  defaultBranch?: string | null;
}

export type ProjectType = 'ruby' | 'node' | 'rust' | 'kotlin' | 'go' | 'swift' | 'unknown';

export type CIStatusType = 'success' | 'failure' | 'pending' | 'no-ci' | 'no-branch' | 'incomplete';

export type CISource = 'status' | 'check';

export interface CheckIdentity {
  name: string;
  source: CISource;
  workflowId?: number;
  publisherId?: number;
}

export interface FailedCheck extends CheckIdentity {
  url: string;
}

export interface CIStatus {
  status: CIStatusType;
  failedChecks: FailedCheck[];
  endpointErrors?: unknown[];
  recovery?: { repositoryId?: number; sha: string; passedChecks: CheckIdentity[] };
}

export type IssueType = 'ci-failure' | 'pending-release';

export interface PendingIssue {
  pullRequestsIncomplete?: boolean;
  repositoryId?: number;
  type: IssueType;
  repo: string;
  title: string;
  body: string;
}

export interface DependencyUpdate {
  pkg: string;
  from: string;
  to: string;
}

export interface LatestRelease {
  tag: string;
  publishedAt?: string;
}

export interface MergedPullRequest {
  number: number;
  title: string;
}

export interface ReleaseDetails {
  release: LatestRelease;
  commitCount?: number;
  pullRequests?: MergedPullRequest[];
  pullRequestsIncomplete?: boolean;
}

export type ReleaseStatus = (
  | { status: 'no-tag' }
  | { status: 'no-branch' | 'no-head' }
  | { status: 'up-to-date' }
  | { status: 'incomplete'; lookupErrors: unknown[] }
  | ({ status: 'pending'; changedSources: string[]; dependencyUpdates: DependencyUpdate[]; compareUrl: string } & ReleaseDetails)
) & { lookupErrors?: unknown[] };

export const ORGS = ['unhappychoice', 'irasutoya-tools', 'bitflyer-tools', 'circleci-tools'] as const;
export const ISSUE_REPO = 'unhappychoice/oss-issue-opener';
