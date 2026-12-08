import { AsyncLocalStorage } from 'node:async_hooks';
import { Octokit } from '@octokit/rest';
import { createConcurrencyLimiter } from './concurrency-limiter.js';
import type { CISource, LatestRelease, Repository } from './types.js';

const REQUEST_TIMEOUT_MS = 30_000;
let octokit: Octokit;
const sourceRepository = new AsyncLocalStorage<number | undefined>();

export const withSourceRepository = <T>(id: number | undefined, action: () => T): T =>
  sourceRepository.run(id, action);

export const initOctokit = (token: string, requestTimeoutMs = REQUEST_TIMEOUT_MS): void => {
  const client = new Octokit({ auth: token });
  octokit = client;
  client.hook.wrap('request', (request, options) => {
    const deadline = AbortSignal.timeout(requestTimeoutMs);
    const callerSignal = options.request?.signal;
    const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
    // The inner Octokit hooks share this request's options object.
    options.request = { ...options.request, signal };
    // Octokit can swallow body-read errors while parsing a response.
    return Promise.resolve(request(options)).then(holdResponseBody).finally(() => signal.throwIfAborted());
  });
  client.hook.wrap('request', async (request, options) => {
    const endpoint = client.request.endpoint(options);
    if (endpoint.method !== 'GET') return request(options);

    const pathname = new URL(endpoint.url).pathname;
    // GitHub pagination links can refer to a repository by ID.
    const source = pathname.match(/^\/(repos\/[\w.-]+\/[\w.-]+|repositories\/\d+)\/(?!issues(?:\/|$))[^/]/)?.[1];
    if (!source) return request(options);

    const [route, ...parts] = source.split('/');
    const name = parts.join('/');
    const checkVisibility = () => route === 'repos'
      ? isPublicRepository(name)
      : hasPublicVisibility(() => client.request(`GET /${source}`, visibilityOptions), sourceRepository.getStore());
    await requirePublicRepository(name, checkVisibility);
    options.request = { ...options.request, redirect: 'error' };
    const response = await request(options);
    // Discard results if the repository stopped being public during the request.
    try {
      await requirePublicRepository(name, checkVisibility);
    } catch (error) {
      if (response.data instanceof ReadableStream) void response.data.cancel().catch(() => {});
      throw error;
    }
    return response;
  });
};

// Fetch cancels an unread body once its Response is garbage collected, and Octokit keeps only the
// body stream of an unparsed response, so lock it before any later await without reading ahead.
const holdResponseBody = <T extends { data: unknown }>(response: T): T =>
  response.data instanceof ReadableStream ? { ...response, data: lazyStream(response.data.getReader()) } : response;

const lazyStream = (reader: ReadableStreamDefaultReader<Uint8Array>): ReadableStream<Uint8Array> => new ReadableStream({
  async pull(controller) {
    const { done, value } = await reader.read();
    if (done) controller.close(); else controller.enqueue(value);
  },
  cancel: (reason) => reader.cancel(reason),
}, { highWaterMark: 0 });

export const getOctokit = (): Octokit => {
  if (!octokit) throw new Error('Octokit not initialized. Call initOctokit first.');
  return octokit;
};

export const isPublicRepository = (fullName: string, id = sourceRepository.getStore()): Promise<boolean> => {
  const match = /^([\w.-]+)\/([\w.-]+)$/.exec(fullName);
  if (!match) return Promise.resolve(false);
  const [, owner, repo] = match;
  return hasPublicVisibility(() => getOctokit().repos.get({ owner, repo, ...visibilityOptions }), id);
};

const visibilityOptions = { headers: { 'cache-control': 'no-cache' }, request: { redirect: 'error' } } as const;

const hasPublicVisibility = async (
  load: () => Promise<{ data: { visibility?: string; private: boolean; id?: number } }>,
  id: number | undefined
): Promise<boolean> => {
  try {
    const { data } = await load();
    return data.visibility === 'public' && data.private === false && (id === undefined || data.id === id);
  } catch {
    return false;
  }
};

const requirePublicRepository = async (source: string, checkVisibility: () => Promise<boolean>): Promise<void> => {
  if (!await checkVisibility()) throw new Error(`Public visibility could not be confirmed for ${source}`);
};

// Forks are excluded: their releases and CI belong to the upstream project.
const isMaintained = (repo: any): boolean => !repo.archived && !repo.private && !repo.fork && Number.isSafeInteger(repo.id);

export async function* listOrgRepos(name: string): AsyncGenerator<Repository> {
  const { data: user } = await getOctokit().users.getByUsername({ username: name });

  const [endpoint, params] =
    user.type === 'Organization'
      ? [getOctokit().repos.listForOrg, { org: name, per_page: 100, type: 'public' }]
      : [getOctokit().repos.listForUser, { username: name, per_page: 100, type: 'owner' }];

  for await (const response of getOctokit().paginate.iterator(endpoint as any, params as any)) {
    yield* (response.data as any[]).filter(isMaintained).map((r) => ({ id: r.id, fullName: r.full_name, defaultBranch: r.default_branch }));
  }
}

export const getRepoContents = async (
  owner: string, repo: string, path = '', ref?: string, rootTreeSha?: string
): Promise<string[]> => {
  const { data } = await getOctokit().repos.getContent({ owner, repo, path, ...(ref === undefined ? {} : { ref }) });
  if (path === '' && Array.isArray(data) && data.length >= 1000) {
    return getRootTreeContents(owner, repo, rootTreeSha);
  }
  return Array.isArray(data) ? data.filter((entry) => entry.type !== 'dir').map((entry) => entry.name) : [];
};

export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
export const MAX_REPOSITORY_MANIFEST_BYTES = 16 * 1024 * 1024;
export type ManifestBudget = (bytes: number) => void;

export const createManifestBudget = (owner: string, repo: string): ManifestBudget => {
  // Charge total bytes read, including data retained in parsed dependency indexes.
  let bytesRead = 0;
  let limitError: Error | undefined;
  return (bytes) => {
    bytesRead += bytes;
    if (bytesRead > MAX_REPOSITORY_MANIFEST_BYTES) {
      limitError ??= new Error(`Manifest budget exceeded for ${owner}/${repo}: ${MAX_REPOSITORY_MANIFEST_BYTES} bytes`);
      throw limitError;
    }
  };
};

export const getFileContent = async (
  owner: string, repo: string, path: string, ref?: string, optional = false, budget?: ManifestBudget
): Promise<string> => {
  try {
    budget?.(0);
    const { data } = await getOctokit().repos.getContent({
      owner, repo, path, ...(ref === undefined ? {} : { ref }),
      headers: { accept: 'application/vnd.github.raw+json' },
      request: { parseSuccessResponseBody: false },
    });
    const body = new Response((data ?? '') as unknown as ReadableStream<Uint8Array>).body!;
    const source = `${owner}/${repo}`;
    const content = await readManifest(body, `${source}/${path}`, budget);
    await requirePublicRepository(source, () => isPublicRepository(source));
    return content;
  } catch (error) {
    if (optional && isNotFound(error)) return '';
    throw error;
  }
};

const readManifest = async (body: ReadableStream<Uint8Array>, path: string, budget?: ManifestBudget): Promise<string> => {
  const reader = body.getReader();
  let content = new Uint8Array(0);
  let bytesRead = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return new TextDecoder().decode(content.subarray(0, bytesRead));
      const end = bytesRead + value.byteLength;
      if (end > MAX_MANIFEST_BYTES) {
        throw new Error(`Manifest size limit exceeded for ${path}: ${MAX_MANIFEST_BYTES} bytes`);
      }
      budget?.(value.byteLength);
      if (end > content.byteLength) {
        const expanded = new Uint8Array(Math.min(MAX_MANIFEST_BYTES, Math.max(end, content.byteLength * 2)));
        expanded.set(content);
        content = expanded;
      }
      content.set(value, bytesRead);
      bytesRead = end;
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
};

const isNotFound = (error: unknown): boolean =>
  error instanceof Error && 'status' in error && error.status === 404;

export type BranchHead = { sha: string; treeSha: string };

export type DefaultBranchHead =
  | { status: 'found'; head: BranchHead }
  | { status: 'no-branch' }
  | { status: 'no-head' };

export const getDefaultBranchHead = async (
  owner: string, repo: string, listedBranch?: string | null
): Promise<DefaultBranchHead> => {
  const branch = listedBranch || await getDefaultBranch(owner, repo);
  if (!branch) return { status: 'no-branch' };

  const result = await getBranchHead(owner, repo, branch);
  if (result.status !== 'no-head' || !listedBranch) return result;

  const refreshedBranch = await getDefaultBranch(owner, repo);
  return refreshedBranch && refreshedBranch !== branch
    ? getBranchHead(owner, repo, refreshedBranch)
    : result;
};

const getBranchHead = async (
  owner: string, repo: string, branch: string
): Promise<DefaultBranchHead> => {
  try {
    const { data } = await getOctokit().repos.getBranch({ owner, repo, branch });
    return { status: 'found', head: { sha: data.commit.sha, treeSha: data.commit.commit.tree.sha } };
  } catch (error) {
    if (isNotFound(error)) return { status: 'no-head' };
    throw error;
  }
};

const getDefaultBranch = async (owner: string, repo: string): Promise<string | null> => {
  try {
    const { data } = await getOctokit().repos.get({ owner, repo });
    return data.default_branch;
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
};

export async function* getCommitStatus(
  owner: string,
  repo: string,
  ref: string
): AsyncGenerator<CIResult[]> {
  const seen = new Set<string>();
  for (let page = 1; ; page++) {
    const { data } = await getOctokit().repos.listCommitStatusesForRef({ owner, repo, ref, per_page: 100, page });
    const results: CIResult[] = [];
    // The API returns newest first. Keep the latest status per context and publisher across pages.
    for (const status of data) {
      const context = status.context;
      const publisherId = status.creator?.id;
      if (typeof context === 'string') {
        const key = JSON.stringify([context.toLowerCase(), publisherId]);
        if (seen.has(key)) continue;
        seen.add(key);
      }
      results.push({
        state: ['success', 'failure', 'error'].includes(status.state) ? status.state : 'pending',
        context, url: status.target_url ?? '', source: 'status', passed: status.state === 'success',
        publisherId,
      });
    }
    yield results;
    if (data.length < 100) return;
  }
}

type CheckRun = Awaited<ReturnType<Octokit['checks']['listForSuite']>>['data']['check_runs'][number];

// A re-run ("Re-run failed jobs") can leave the superseded check run listed alongside the new
// one for the same name, and the Checks API gives no ordering guarantee across pages/suites to
// tell them apart by position. The run's own id (monotonically increasing) or, failing that, its
// start time is the only reliable signal of which one is actually current.
const isMoreCurrentCheckRun = (candidate: CheckRun, current: CheckRun): boolean => {
  if (typeof candidate.id === 'number' && typeof current.id === 'number') {
    return candidate.id > current.id;
  }
  const candidateStarted = candidate.started_at ? Date.parse(candidate.started_at) : NaN;
  const currentStarted = current.started_at ? Date.parse(current.started_at) : NaN;
  return !Number.isNaN(candidateStarted) && !Number.isNaN(currentStarted) && candidateStarted > currentStarted;
};

type CheckRunEntry = { run: CheckRun };
type CheckRunGroup = {
  ordered: Set<CheckRunEntry>;
  byIdentity: Map<string, CheckRunEntry[]>;
};

const addCheckRun = (group: CheckRunGroup, run: CheckRun) => {
  const identity = run.external_id || '';
  const existing = group.byIdentity.get(identity) ?? [];
  if (existing.some((other) => isMoreCurrentCheckRun(other.run, run))) return;

  const retained = existing.filter((other) => {
    if (!isMoreCurrentCheckRun(run, other.run)) return true;
    group.ordered.delete(other);
    return false;
  });
  const entry = { run };
  retained.push(entry);
  group.byIdentity.set(identity, retained);
  group.ordered.add(entry);
};

export async function* getCheckRuns(
  owner: string,
  repo: string,
  ref: string
): AsyncGenerator<CIResult[]> {
  const conclusionStates: Record<string, string> = {
    success: 'success',
    neutral: 'success',
    skipped: 'success',
    failure: 'failure',
    timed_out: 'failure',
    action_required: 'failure',
    cancelled: 'failure',
    stale: 'failure',
    startup_failure: 'failure',
  };

  const toResult = (c: CheckRun): CIResult => ({
    state: c.status === 'completed' && c.conclusion && Object.hasOwn(conclusionStates, c.conclusion)
      ? conclusionStates[c.conclusion] : 'pending',
    source: 'check',
    passed: c.status === 'completed' && c.conclusion === 'success',
    context: c.name,
    url: c.html_url ?? '',
    workflowSuiteId: c.app?.slug === 'github-actions' ? c.check_suite?.id : undefined,
  });

  // Collect across pages before yielding so later pages can supersede stale runs. Each suite and
  // name has its own identity index and preserves encounter order across surviving runs.
  const currentRuns = new Map<string, CheckRunGroup>();
  let pendingError: unknown;
  try {
    for await (const checkRuns of listCheckRunPages(owner, repo, ref)) {
      for (const run of checkRuns) {
        const key = `${run.check_suite?.id ?? ''}:${run.name}`;
        let group = currentRuns.get(key);
        if (!group) {
          group = { ordered: new Set(), byIdentity: new Map() };
          currentRuns.set(key, group);
        }
        addCheckRun(group, run);
      }
    }
  } catch (error) {
    pendingError = error;
  }
  yield [...currentRuns.values()].flatMap(({ ordered }) => Array.from(ordered, ({ run }) => toResult(run)));
  if (pendingError !== undefined) throw pendingError;
}

export type CIResult = {
  state: string;
  context: string;
  url: string;
  source: CISource;
  passed: boolean;
  workflowSuiteId?: number | undefined;
  publisherId?: number | undefined;
};

export async function listWorkflowIds(
  owner: string, repo: string, head_sha: string, neededCheckSuiteIds?: Set<number>
): Promise<Map<number, number>> {
  const workflows = new Map<number, number>();
  const resolved = () => neededCheckSuiteIds !== undefined &&
    [...neededCheckSuiteIds].every((id) => workflows.has(id));
  try {
    // GitHub caps filtered workflow-run listings at 1,000 results.
    for (let page = 1; page <= 10; page++) {
      const { data: { workflow_runs } } = await getOctokit().actions.listWorkflowRunsForRepo({
        owner, repo, head_sha, per_page: 100, page,
      });
      for (const { check_suite_id, workflow_id } of workflow_runs) {
        if (check_suite_id && workflow_id > 0) workflows.set(check_suite_id, workflow_id);
      }
      if (workflow_runs.length < 100 || resolved()) break;
    }
  } catch {
    // Keep verified mappings from earlier pages. Unresolved suites cannot contribute recovery keys.
  }
  return workflows;
}

async function* listCheckRunPages(owner: string, repo: string, ref: string) {
  const client = getOctokit();
  const params = { owner, repo, ref, per_page: 100 };
  let firstPage: Awaited<ReturnType<typeof client.checks.listSuitesForRef>> | undefined;
  let probeFailure: { error: unknown } | undefined;
  try {
    const page = await client.checks.listSuitesForRef(params);
    if (page.data.total_count === undefined) throw new Error('Check suite count unavailable');
    firstPage = page;
  } catch (error) {
    probeFailure = { error };
  }
  if (!firstPage || firstPage.data.total_count <= 1000) {
    try {
      for await (const { data: runs } of client.paginate.iterator(client.checks.listForRef, params)) yield runs;
    } catch (error) {
      if (!probeFailure) throw error;
      throw new AggregateError([probeFailure.error, error], 'Check suite probe and ref-level check run listing failed');
    }
    if (probeFailure) throw probeFailure.error;
    return;
  }

  let failure: { error: unknown } | undefined;
  for await (const suites of listCheckSuitePages(client, firstPage)) {
    const lookups = suites.map(({ id }) => loadCheckSuite(client, owner, repo, id));
    for (let start = 0; start < lookups.length; start += CHECK_SUITE_CONCURRENCY) {
      const results = await Promise.all(lookups.slice(start, start + CHECK_SUITE_CONCURRENCY));
      for (const { pages } of results) yield* pages;
      failure ??= results.find((result) => result.failure)?.failure;
    }
  }
  if (failure) throw failure.error;
}

async function* listCheckSuitePages(
  client: Octokit, firstPage: Awaited<ReturnType<Octokit['checks']['listSuitesForRef']>>,
) {
  yield firstPage.data.check_suites;
  const url = firstPage.headers.link?.match(/<([^<>]+)>;\s*rel="next"/)?.[1];
  if (!url) return;
  type CheckSuite = typeof firstPage.data.check_suites[number];
  for await (const { data } of client.paginate.iterator<CheckSuite>(`GET ${url}`)) yield data;
}

const CHECK_SUITE_CONCURRENCY = 4;
const limitCheckSuite = createConcurrencyLimiter(CHECK_SUITE_CONCURRENCY);

async function loadCheckSuite(client: Octokit, owner: string, repo: string, check_suite_id: number) {
  return limitCheckSuite(async () => {
    const pages: Awaited<ReturnType<typeof client.checks.listForSuite>>['data']['check_runs'][] = [];
    try {
      const iterator = client.paginate.iterator(client.checks.listForSuite, { owner, repo, check_suite_id, per_page: 100 });
      for await (const { data } of iterator) pages.push(data);
      return { pages };
    } catch (error) {
      return { pages, failure: { error } };
    }
  });
}

export const getLatestRelease = async (owner: string, repo: string): Promise<LatestRelease | null> => {
  for (let page = 1; ; page++) {
    const { data: releases } = await getOctokit().repos.listReleases({ owner, repo, per_page: 100, page });
    const release = releases.find((release) => !release.draft);
    if (release) return { tag: release.tag_name, ...(release.published_at ? { publishedAt: release.published_at } : {}) };
    if (releases.length < 100) break;
  }

  const { data: tags } = await getOctokit().repos.listTags({ owner, repo, per_page: 1 });
  return tags[0] ? { tag: tags[0].name } : null;
};

const getRootTreeContents = async (owner: string, repo: string, tree_sha?: string): Promise<string[]> => {
  if (!tree_sha) throw new Error('Cannot establish complete root listing: missing tree SHA');
  const { data } = await getOctokit().git.getTree({ owner, repo, tree_sha });
  if (data.truncated !== false) throw new Error('Cannot establish complete root listing: truncated tree');
  return data.tree.flatMap(({ path, type }) => {
    if (!path || !type) throw new Error('Cannot establish complete root listing: incomplete tree entry');
    return type === 'tree' ? [] : [path];
  });
};

type TreeEntry = { sha: string; mode: string; type: string };

// Shared across concurrent comparisons so a single release scan can't flood the API with
// simultaneous tree requests, however many sibling subtrees change at once.
const TREE_FETCH_CONCURRENCY = 8;
const limitTreeFetch = createConcurrencyLimiter(TREE_FETCH_CONCURRENCY);

// A shared subtree can be reached under many directory names, so even cache-deduplicated
// downloads can expand into far more walked entries and changed paths than files actually
// changed. Cap both to bound memory for a single comparison.
const MAX_TREE_EXPANSIONS = 50_000;
const MAX_CHANGED_PATHS = 10_000;

const compareTrees = async (owner: string, repo: string, base?: string, head?: string): Promise<string[]> => {
  if (!base || !head) throw new Error('Cannot establish complete comparison: missing tree SHA');
  if (base === head) return [];
  const cache = new Map<string, Promise<Map<string, TreeEntry>>>();
  const empty = new Map<string, TreeEntry>();
  let failure: { error: unknown } | undefined;
  const fail = (error: unknown): never => {
    failure ??= { error };
    throw failure.error;
  };
  const throwIfFailed = () => {
    if (failure) throw failure.error;
  };
  const readTree = (tree_sha: string) => limitTreeFetch(async () => {
    throwIfFailed();
    try {
      const { data } = await getOctokit().git.getTree({ owner, repo, tree_sha });
      if (data.truncated !== false) throw new Error('Cannot establish complete comparison: truncated tree');
      return new Map(data.tree.map(({ path, sha, mode, type }) => {
        if (!path || !sha || !mode || !type) {
          throw new Error('Cannot establish complete comparison: incomplete tree entry');
        }
        return [path, { sha, mode, type }];
      }));
    } catch (error) {
      // Record the failure before the limiter hands the slot to another request.
      return fail(error);
    }
  });
  const read = (sha?: string) => {
    if (!sha) return Promise.resolve(empty);
    const cached = cache.get(sha);
    if (cached) return cached;
    const pending = readTree(sha);
    cache.set(sha, pending);
    return pending;
  };

  let expansions = 0;
  let changedPathCount = 0;
  // Each call returns its own subtree's changed paths in traversal order; the caller
  // interleaves them with its siblings' so the final order stays deterministic no matter
  // which sibling's requests happen to resolve first.
  const walk = async (prefix: string, before?: string, after?: string): Promise<string[]> => {
    const [left, right] = await Promise.all([read(before), read(after)]);
    throwIfFailed();
    const entries = [...new Set([...left.keys(), ...right.keys()])].map((name) => {
      if (++expansions > MAX_TREE_EXPANSIONS) {
        fail(new Error(`Cannot establish complete comparison: exceeded the ${MAX_TREE_EXPANSIONS}-entry expansion limit`));
      }
      const oldEntry = left.get(name);
      const newEntry = right.get(name);
      const path = prefix + name;
      const oldTree = oldEntry?.type === 'tree' ? oldEntry.sha : undefined;
      const newTree = newEntry?.type === 'tree' ? newEntry.sha : undefined;
      const oldFile = oldTree ? undefined : oldEntry;
      const newFile = newTree ? undefined : newEntry;
      const changed = oldFile?.sha !== newFile?.sha || oldFile?.mode !== newFile?.mode || oldFile?.type !== newFile?.type;
      if (changed && ++changedPathCount > MAX_CHANGED_PATHS) {
        fail(new Error(`Cannot establish complete comparison: exceeded the ${MAX_CHANGED_PATHS}-path retention limit`));
      }
      return { path, oldTree, newTree, changed };
    });

    const subtreeFiles = await Promise.all(entries.map((entry) =>
      entry.oldTree !== entry.newTree ? walk(`${entry.path}/`, entry.oldTree, entry.newTree) : Promise.resolve<string[]>([])
    ));

    return entries.flatMap((entry, index) => [...(entry.changed ? [entry.path] : []), ...subtreeFiles[index]]);
  };

  return walk('', base, head);
};

export const getCommitFiles = async (owner: string, repo: string, ref: string): Promise<string[]> => {
  const paths: string[] = [];
  for await (const page of getCommitFilePages(owner, repo, ref)) paths.push(...page);
  return paths;
};

export async function* getCommitFilePages(owner: string, repo: string, ref: string): AsyncGenerator<string[]> {
  const perPage = 100;
  const fileLimit = 3000;
  let fileCount = 0;
  for (let page = 1; ; page++) {
    const { data, headers } = await getOctokit().repos.getCommit({ owner, repo, ref, per_page: perPage, page });
    if (!data.files) {
      throw new Error(`Cannot establish complete commit files for ${owner}/${repo}@${ref}: missing files on page ${page}`);
    }
    fileCount += data.files.length;
    if (fileCount >= fileLimit) {
      throw new Error(`Cannot establish complete commit files for ${owner}/${repo}@${ref}: reached the ${fileLimit}-file limit`);
    }
    yield changedPaths(data.files);
    if (!headers?.link?.includes('rel="next"')) return;
  }
}

export type ComparedCommit = { sha: string; message: string };

export const compareCommits = async (
  owner: string,
  repo: string,
  base: string,
  head: BranchHead
): Promise<{
  baseSha: string;
  mergeBaseSha: string;
  headSha: string;
  files: string[];
  totalCommits?: number;
  getCommitPages: () => AsyncGenerator<ComparedCommit[]>;
}> => {
  const { repos } = getOctokit();
  const { data: resolvedBase } = await repos.getCommit({
    owner, repo, ref: base, headers: { accept: 'application/vnd.github.sha' },
  });
  if (typeof resolvedBase !== 'string') {
    throw new Error(`Expected a commit SHA for ${owner}/${repo}@${base}`);
  }
  const endpoints = { owner, repo, base: resolvedBase, head: head.sha };
  const { base: baseSha, head: headSha } = endpoints;
  if (baseSha === headSha) {
    return { baseSha, mergeBaseSha: baseSha, headSha, files: [], getCommitPages: async function* () { yield* []; } };
  }

  const per_page = 100;
  const { data } = await repos.compareCommits({ ...endpoints, per_page, page: 1 });
  if (!data.files) {
    throw new Error(`Cannot establish complete comparison files for ${owner}/${repo} ${baseSha}...${headSha}: missing files on page 1`);
  }
  const files = data.files.length >= 300
    ? await compareTrees(owner, repo, data.merge_base_commit?.commit.tree?.sha, head.treeSha)
    : [...new Set(changedPaths(data.files))];

  async function* getCommitPages(): AsyncGenerator<ComparedCommit[]> {
    let pageCommits = data.commits;
    for (let page = 2; ; page++) {
      yield pageCommits.map(({ sha, commit }) => ({ sha, message: commit.message }));
      if (pageCommits.length < per_page) return;
      pageCommits = (await repos.compareCommits({ ...endpoints, per_page, page })).data.commits;
    }
  }

  const totalCommits = typeof data.total_commits === 'number' ? { totalCommits: data.total_commits } : {};
  return { baseSha, mergeBaseSha: data.merge_base_commit?.sha ?? baseSha, headSha, files, ...totalCommits, getCommitPages };
};

export const listOpenIssues = async (
  owner: string,
  repo: string,
  label: string
): Promise<{ title: string; number: number }[]> => {
  const data = await listOpenIssueDetails(owner, repo, label);
  return data.map((i) => ({ title: i.title, number: i.number }));
};

export const listOpenIssueDetails = async (owner: string, repo: string, label: string) => {
  const data = await getOctokit().paginate(getOctokit().issues.listForRepo, {
    owner,
    repo,
    labels: label,
    state: 'open',
    per_page: 100,
  });
  return data.filter((i) => !i.pull_request);
};

export const getAuthenticatedLogin = async (): Promise<string> => {
  const { data } = await getOctokit().users.getAuthenticated();
  if (!data.login) throw new Error('Authenticated GitHub account has no login');
  return data.login;
};

export const completeIssue = async (
  owner: string, repo: string, issue_number: number, author: string, body: string,
  isEligible: (issue: Awaited<ReturnType<Octokit['issues']['get']>>['data']) => boolean | Promise<boolean>
): Promise<boolean> => {
  const client = getOctokit();
  const params = { owner, repo, issue_number };
  const pages = client.paginate.iterator(client.issues.listComments, { ...params, per_page: 100 });
  let hasRecoveryComment = false;
  for await (const { data: comments } of pages) {
    if (comments.some((comment) => comment.user?.login === author && comment.body === body)) {
      hasRecoveryComment = true;
      break;
    }
  }
  if (!hasRecoveryComment) {
    if (!(await isEligible((await client.issues.get(params)).data))) return false;
    await client.issues.createComment({ ...params, body });
  }
  if (!(await isEligible((await client.issues.get(params)).data))) return false;
  await client.issues.update({ ...params, state: 'closed', state_reason: 'completed' });
  return true;
};

export const updateIssueBody = async (
  owner: string, repo: string, issue_number: number,
  revise: (issue: Awaited<ReturnType<Octokit['issues']['get']>>['data']) => string | null | undefined | Promise<string | null | undefined>
): Promise<'ineligible' | 'unchanged' | 'updated'> => {
  const client = getOctokit();
  const params = { owner, repo, issue_number };
  const body = await revise((await client.issues.get(params)).data);
  if (body === undefined) return 'ineligible';
  if (body === null) return 'unchanged';
  await client.issues.update({ ...params, body });
  return 'updated';
};

export const createIssue = async (
  owner: string,
  repo: string,
  title: string,
  body: string,
  labels: string[]
): Promise<number> => {
  const { data } = await getOctokit().issues.create({ owner, repo, title, body, labels });
  const appliedLabels = new Set(data.labels.map((label) => typeof label === 'string' ? label : label.name));
  const missingLabels = labels.filter((label) => !appliedLabels.has(label));
  if (missingLabels.length > 0) {
    throw new Error(`Issue ${owner}/${repo}#${data.number} was created without expected labels: ${missingLabels.join(', ')}`);
  }
  return data.number;
};

const changedPaths = (files: { filename: string; status: string; previous_filename?: string }[]): string[] =>
  files.flatMap(({ filename, status, previous_filename }) =>
    status === 'renamed' && previous_filename ? [filename, previous_filename] : [filename]
  );
