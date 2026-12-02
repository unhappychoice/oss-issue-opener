import { createConcurrencyLimiter } from './concurrency-limiter.js';
import { getFileContent } from './github.js';
import type { ManifestBudget } from './github.js';
import type { DependencyUpdate } from './types.js';

type NodeManifest = { snapshot: unknown } | { parseError: unknown };

export const createNodeManifestLoader = (
  owner: string, repo: string, headRef: string | undefined, budget: ManifestBudget
) => {
  const manifests = new Map<string | undefined, Promise<NodeManifest>>();
  return (ref = headRef): Promise<NodeManifest> => {
    if (!manifests.has(ref)) {
      const download = () => getFileContent(owner, repo, 'package.json', ref, ref !== headRef, budget);
      manifests.set(ref, limitDownload(download).then((content) => {
        try {
          return { snapshot: parseSnapshot(content) };
        } catch (parseError) {
          return { parseError };
        }
      }));
    }
    return manifests.get(ref)!;
  };
};

export const createNpmDependencyChangeChecker = (
  owner: string, repo: string, mergeBaseSha: string, headSha: string, paths: string[],
  budget: ManifestBudget,
  loadManifest: ReturnType<typeof createNodeManifestLoader>
) => {
  const pathSet = new Set(paths);
  const comparisons = new Map<string, Promise<PromiseSettledResult<unknown>[]>>();
  const compare = (path: string) => {
    const cached = comparisons.get(path);
    if (cached) return cached;
    const load = (ref: string) => path === 'package.json'
      ? loadManifest(ref).then((manifest) => {
        if ('parseError' in manifest) throw manifest.parseError;
        return manifest.snapshot;
      })
      : limitDownload(() => getFileContent(owner, repo, path, ref, true, budget)).then(parseSnapshot);
    const snapshots = Promise.allSettled([...new Set([mergeBaseSha, headSha])].map(load));
    comparisons.set(path, snapshots);
    return snapshots;
  };

  return async (bump: DependencyUpdate, bumpPaths: string[]) => {
    const relevant = bumpPaths.filter((path) => pathSet.has(path));
    const npmPaths = relevant.filter((path) => npmFiles.has(path));
    const otherLockfileChanged = relevant.some((path) => otherNodeLockfile.test(path));
    const results = await Promise.all(npmPaths.map(async (path) => {
      const snapshots = await compare(path);
      const [base, head = base] = snapshots;
      return {
        changed: base.status === 'fulfilled' && head.status === 'fulfilled'
          && matchesBump(base.value, head.value, path, bump),
        snapshotFailures: snapshots.filter((snapshot) => snapshot.status === 'rejected'),
      };
    }));
    return {
      changed: otherLockfileChanged || results.some((result) => result.changed),
      snapshotFailures: results.flatMap((result) => result.snapshotFailures),
    };
  };
};

const npmFiles = new Set(['package.json', 'package-lock.json', 'npm-shrinkwrap.json']);
const otherNodeLockfile = /^(?:yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/;
const limitDownload = createConcurrencyLimiter(16);

const parseSnapshot = (content: string): unknown => content === '' ? undefined : JSON.parse(content);

const property = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;

const dependencyVersion = (snapshot: unknown, path: string, pkg: string): unknown => {
  const dependency = property(property(snapshot, 'dependencies'), pkg);
  if (path === 'package.json') return dependency;
  const packages = property(snapshot, 'packages');
  if (packages === undefined) return property(dependency, 'version');
  return property(property(packages, `node_modules/${pkg}`), 'version');
};

const matchesBump = (base: unknown, head: unknown, path: string, { pkg, to }: DependencyUpdate): boolean => {
  const version = dependencyVersion(head, path, pkg);
  if (typeof version !== 'string' || version === dependencyVersion(base, path, pkg)) return false;
  return version === to || (path === 'package.json' && version.replace(/^[~^]/, '') === to);
};
