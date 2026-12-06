import { createConcurrencyLimiter } from './concurrency-limiter.js';
import { getCommitStatus, getCheckRuns, listWorkflowIds, getDefaultBranchHead, getLatestRelease, compareCommits, getCommitFilePages, getRepoContents, createManifestBudget } from './github.js';
import type { CIResult, ComparedCommit, ManifestBudget } from './github.js';
import { createNodeManifestLoader, createNpmDependencyChangeChecker } from './npm-dependency-change.js';
import { createDependencyLookup } from './dependency.js';
import { getDependencyProjectTypes, getSourcePatterns } from './project-type.js';
import { recoveryCheckKey } from './recovery-key.js';
import { parseBumpCommit, trackPullRequests } from './commit-message.js';
import type { CheckIdentity, CIStatus, DependencyUpdate, FailedCheck, ProjectType, ReleaseStatus } from './types.js';

// Share the lookup budget across repository scans, including paginated lookups.
const commitFileLookupCapacity = 16;
const limitCommitFileLookup = createConcurrencyLimiter(commitFileLookupCapacity);

export const checkCIStatus = async (
  owner: string,
  repo: string,
  getHead = () => getDefaultBranchHead(owner, repo),
  recoveryJobNames?: ReadonlySet<string>
): Promise<CIStatus> => {
  const result = await getHead();
  if (result.status === 'no-branch') return { status: 'no-branch', failedChecks: [] };
  if (result.status === 'no-head') return { status: 'no-ci', failedChecks: [] };

  const { sha } = result.head;
  const verifyRecovery = recoveryJobNames !== undefined;
  const results = await Promise.all([
    collectCIResults(getCommitStatus(owner, repo, sha), verifyRecovery),
    collectCIResults(getCheckRuns(owner, repo, sha), verifyRecovery),
  ]);

  const failures = results.flatMap(({ failures }) => failures);
  const endpointErrors = results.flatMap(({ errors }) => errors);
  if (failures.length > 0) {
    const workflows = await loadWorkflows(owner, repo, sha, failures);
    return {
      status: 'failure',
      failedChecks: failures.map((result) => failedCheck(result, workflows)),
      ...(endpointErrors.length > 0 ? { endpointErrors } : {}),
    };
  }
  if (endpointErrors.length > 0) return { status: 'incomplete', failedChecks: [], endpointErrors };
  if (results.some(({ hasPending }) => hasPending)) return { status: 'pending', failedChecks: [] };
  if (!results.some(({ hasRelevant }) => hasRelevant)) return { status: 'no-ci', failedChecks: [] };
  if (recoveryJobNames === undefined) return { status: 'success', failedChecks: [] };

  const candidates = results.flatMap(({ recovery }) => recovery)
    .filter(({ source, context }) => source === 'status' || recoveryJobNames.has(context));
  const passingJobNames = new Set(candidates
    .filter(({ passed, workflowSuiteId }) => passed && workflowSuiteId !== undefined)
    .map(({ context }) => context));
  const workflows = await loadWorkflows(owner, repo, sha,
    candidates.filter(({ context }) => passingJobNames.has(context)));
  return { status: 'success', failedChecks: [], recovery: { sha, passedChecks: collectPassedChecks(candidates, workflows) } };
};

const loadWorkflows = (owner: string, repo: string, sha: string, results: CIResult[]) => {
  const neededCheckSuiteIds = new Set(
    results.flatMap(({ workflowSuiteId }) => workflowSuiteId === undefined ? [] : [workflowSuiteId])
  );
  return neededCheckSuiteIds.size > 0 ? listWorkflowIds(owner, repo, sha, neededCheckSuiteIds) : undefined;
};

const checkIdentity = ({ context, source, workflowSuiteId, publisherId }: CIResult, workflows?: Map<number, number>): CheckIdentity => {
  const workflowId = workflowSuiteId === undefined ? undefined : workflows?.get(workflowSuiteId);
  return {
    name: context, source,
    ...(publisherId === undefined ? {} : { publisherId }),
    ...(workflowId === undefined ? {} : { workflowId }),
  };
};

const failedCheck = (result: CIResult, workflows?: Map<number, number>): FailedCheck =>
  ({ ...checkIdentity(result, workflows), url: result.url });

const collectCIResults = async (pages: AsyncIterable<CIResult[]>, verifyRecovery: boolean) => {
  const summary = {
    hasRelevant: false,
    hasPending: false,
    failures: [] as CIResult[],
    errors: [] as unknown[],
    recovery: [] as CIResult[],
  };

  try {
    for await (const page of pages) {
      for (const result of page) {
        if (/codecov/i.test(result.context)) continue;
        summary.hasRelevant = true;
        summary.hasPending ||= result.state === 'pending' || typeof result.context !== 'string' || result.context.length === 0;
        if (result.state === 'failure' || result.state === 'error') {
          summary.failures.push(result);
        }
        if (verifyRecovery && !summary.hasPending && summary.failures.length === 0) summary.recovery.push(result);
      }
    }
  } catch (error) {
    summary.errors.push(error);
  }
  return summary;
};

const collectPassedChecks = (results: CIResult[], workflows?: Map<number, number>): CheckIdentity[] => {
  const candidates: { identity: CheckIdentity; key: string }[] = [];
  const unpassed = new Set<string>();
  const unidentified = new Set<string>();

  for (const result of results) {
    const identity = checkIdentity(result, workflows);
    const key = recoveryCheckKey(identity);
    if (result.passed) {
      if (key) candidates.push({ identity, key });
    } else if (key) {
      unpassed.add(key);
    } else {
      unidentified.add(identity.name);
    }
  }
  return candidates
    .filter(({ identity, key }) => !unpassed.has(key) &&
      (identity.source === 'status' || !unidentified.has(identity.name)))
    .map(({ identity }) => identity);
};

type GetContents = () => Promise<string[]>;

export const checkPendingRelease = async (
  owner: string,
  repo: string,
  projectTypes: ProjectType | ProjectType[] | ((getContents: GetContents) => Promise<ProjectType[]>),
  getHead = () => getDefaultBranchHead(owner, repo),
  getContents?: GetContents
): Promise<ReleaseStatus> => {
  const release = await getLatestRelease(owner, repo);
  if (!release) return { status: 'no-tag' };

  const result = await getHead();
  if (result.status !== 'found') return { status: result.status };

  const { baseSha, mergeBaseSha, headSha, files, totalCommits, getCommitPages } = await compareCommits(
    owner, repo, `refs/tags/${release.tag}`, result.head
  );
  if (files.length === 0) return { status: 'up-to-date' };

  let rootContents: Promise<string[]> | undefined;
  const getPinnedContents = getContents ?? (() => rootContents ??= getRepoContents(owner, repo, '', headSha, result.head.treeSha));
  const resolvedTypes = typeof projectTypes === 'function' ? await projectTypes(getPinnedContents) : projectTypes;
  const types = Array.isArray(resolvedTypes) ? resolvedTypes : [resolvedTypes];
  const sourcePatterns = types.map(getSourcePatterns);
  const changedSources = files.filter((f) => sourcePatterns.some((pattern) => pattern.test(f)));

  const changedDependencyTypes = getDependencyProjectTypes(files);
  const dependencyTypes = types.filter((type) => changedDependencyTypes.includes(type));
  const budget = createManifestBudget(owner, repo);
  const loadManifest = createNodeManifestLoader(owner, repo, headSha, budget);
  const pullRequests = trackPullRequests(getCommitPages);
  const { dependencyUpdates, lookupErrors } = await findDependencyUpdates(
    owner, repo, pullRequests.getPages, dependencyTypes, headSha, getPinnedContents, budget, loadManifest,
    createNpmDependencyChangeChecker(owner, repo, mergeBaseSha, headSha, files, budget, loadManifest),
    pullRequests.recordDependencyBump
  );

  const compareUrl = `https://github.com/${owner}/${repo}/compare/${baseSha}...${headSha}`;
  if (changedSources.length > 0 || dependencyUpdates.length > 0) {
    if (dependencyTypes.length === 0) await pullRequests.drain();
    const merged = pullRequests.pullRequests();
    return {
      status: 'pending', changedSources, dependencyUpdates, compareUrl, release,
      ...(totalCommits === undefined ? {} : { commitCount: totalCommits }),
      ...(merged.length > 0 ? { pullRequests: merged } : {}),
      ...(!pullRequests.isComplete() ? { pullRequestsIncomplete: true } : {}),
      ...(lookupErrors.length > 0 ? { lookupErrors } : {}),
    };
  }
  return lookupErrors.length > 0 ? { status: 'incomplete', lookupErrors } : { status: 'up-to-date' };
};

const findDependencyUpdates = async (
  owner: string,
  repo: string,
  getCommitPages: () => AsyncIterable<ComparedCommit[]>,
  types: ProjectType[],
  headSha: string,
  getContents: GetContents,
  budget: ManifestBudget,
  loadManifest: ReturnType<typeof createNodeManifestLoader>,
  hasNpmChange: ReturnType<typeof createNpmDependencyChangeChecker>,
  recordDependencyBump: (message: string) => void
): Promise<{ dependencyUpdates: DependencyUpdate[]; lookupErrors: unknown[] }> => {
  if (types.length === 0) return { dependencyUpdates: [], lookupErrors: [] };
  const checkers = types.map((type) => ({
    type,
    check: createDependencyLookup(owner, repo, type, getContents, headSha, budget, loadManifest),
  }));
  const checkBump = async (sha: string, bump: DependencyUpdate) => {
    const checkResults = await Promise.allSettled(checkers.map(async ({ type, check }) => ({
      type, ...await check(bump.pkg),
    })));
    const productionTypes = checkResults.flatMap((result) =>
      result.status === 'fulfilled' && result.value.matches ? [result.value.type] : []
    );
    const productionErrors = checkResults.flatMap((result): unknown[] =>
      result.status === 'rejected' ? [result.reason] : result.value.lookupErrors
    );
    try {
      const attribution = productionTypes.length > 0
        ? await attributeBump(owner, repo, sha, productionTypes)
        : undefined;
      const { changed, snapshotFailures } = attribution?.type === 'node'
        ? await hasNpmChange(bump, attribution.paths)
        : { changed: attribution !== undefined, snapshotFailures: [] };
      return { updates: changed ? [bump] : [], productionErrors, snapshotFailures, fileErrors: [] };
    } catch (error) {
      return { updates: [], productionErrors, snapshotFailures: [], fileErrors: [error] };
    }
  };

  const results: { index: number; result: Awaited<ReturnType<typeof checkBump>> }[] = [];
  const active = new Set<Promise<void>>();
  let nextIndex = 0;
  let notifySlot: (() => void) | undefined;
  const lookupErrors: unknown[] = [];
  const schedule = (sha: string, bump: DependencyUpdate, message: string) => {
    const index = nextIndex++;
    const task = checkBump(sha, bump).then((result) => {
      if (result.updates.length) recordDependencyBump(message);
      if (result.updates.length || result.productionErrors.length || result.snapshotFailures.length || result.fileErrors.length) {
        results.push({ index, result });
      }
    }).finally(() => {
      active.delete(task);
      notifySlot?.();
      notifySlot = undefined;
    });
    active.add(task);
  };

  try {
    for await (const page of getCommitPages()) {
      for (const { sha, message } of page) {
        const bump = parseBumpCommit(message);
        if (!bump) continue;
        if (active.size >= commitFileLookupCapacity) {
          await new Promise<void>((resolve) => { notifySlot = resolve; });
        }
        schedule(sha, bump, message);
      }
    }
  } catch (error) {
    lookupErrors.push(error);
  }
  await Promise.all(active);

  const dependencyUpdates: DependencyUpdate[] = [];
  const productionErrors = new Set<unknown>();
  const fileErrors: unknown[] = [];
  const snapshotFailures = new Set<PromiseRejectedResult>();
  for (const { result } of results.sort((a, b) => a.index - b.index)) {
    dependencyUpdates.push(...result.updates);
    result.productionErrors.forEach((error) => productionErrors.add(error));
    fileErrors.push(...result.fileErrors);
    for (const failure of result.snapshotFailures) {
      if (snapshotFailures.has(failure)) continue;
      snapshotFailures.add(failure);
      fileErrors.push(failure.reason);
    }
  }
  return { dependencyUpdates, lookupErrors: [...lookupErrors, ...productionErrors, ...fileErrors] };
};

const attributeBump = async (
  owner: string, repo: string, sha: string, productionTypes: ProjectType[]
): Promise<{ type: ProjectType; paths: string[] } | undefined> => limitCommitFileLookup(async () => {
  const bumpPaths: string[] = [];
  const affected = new Set<ProjectType>();
  for await (const paths of getCommitFilePages(owner, repo, sha)) {
    paths.forEach((path) => bumpPaths.push(path));
    for (const type of getDependencyProjectTypes(paths)) {
      if (!productionTypes.includes(type)) return undefined;
      affected.add(type);
      if (affected.size > 1) return undefined;
    }
  }
  const [type] = affected;
  return type === undefined ? undefined : { type, paths: bumpPaths };
});
