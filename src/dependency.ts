import { createConcurrencyLimiter } from './concurrency-limiter.js';
import { createManifestBudget, getFileContent, getRepoContents } from './github.js';
import { parse } from 'smol-toml';
import type { ProjectType } from './types.js';
import { productionGemNames } from './gemfile.js';
import { rubyRuntimeDependencies } from './ruby.js';
import { swiftDependencies } from './swift.js';
import { parseGradleDependencies } from './gradle.js';
import { createNodeManifestLoader } from './npm-dependency-change.js';
import { decodeGoString } from './go-string.js';

type DependencyChecker = (pkg: string) => Promise<boolean>;
type DependencyMatch = { matches: boolean; lookupErrors: unknown[] };
type PartialDependencyChecker = (pkg: string) => Promise<boolean | DependencyMatch>;
type ReadManifest = (path: string, optional?: boolean) => Promise<string>;
type DependencyLoader = (
  file: ReadManifest,
  contents: () => Promise<string[]>
) => Promise<PartialDependencyChecker>;

export const createDependencyChecker = (
  ...args: Parameters<typeof createDependencyLookup>
): DependencyChecker => {
  const lookup = createDependencyLookup(...args);
  return async (pkg) => {
    const { matches, lookupErrors } = await lookup(pkg);
    if (lookupErrors.length > 0) throw lookupErrors[0];
    return matches;
  };
};

export const createDependencyLookup = (
  owner: string,
  repo: string,
  type: ProjectType | ProjectType[],
  getContents?: () => Promise<string[]>,
  ref?: string,
  budget = createManifestBudget(owner, repo),
  loadManifest = createNodeManifestLoader(owner, repo, ref, budget)
): ((pkg: string) => Promise<DependencyMatch>) => {
  const file: ReadManifest = (path, optional) => getFileContent(owner, repo, path, ref, optional, budget);
  const types = Array.isArray(type) ? [...new Set(type)] : [type];
  let checkers: Promise<PartialDependencyChecker[]> | undefined;
  return async (pkg) => {
    checkers ??= Promise.all(types.map((type) => type === 'node' ? loadNode(loadManifest) : loaders[type](file,
      getContents ?? (async () => type === 'ruby' ? getRepoContents(owner, repo, '', ref) : [])
    )));
    const results = await Promise.all((await checkers).map((check) => check(pkg)));
    return {
      matches: results.some((result) => typeof result === 'boolean' ? result : result.matches),
      lookupErrors: results.flatMap((result) => typeof result === 'boolean' ? [] : result.lookupErrors),
    };
  };
};

export const isProductionDependency = (
  owner: string,
  repo: string,
  pkg: string,
  type: ProjectType | ProjectType[],
  getContents?: () => Promise<string[]>
): Promise<boolean> => createDependencyChecker(owner, repo, type, getContents)(pkg);

const limitGemspecDownload = createConcurrencyLimiter(8);

const loadRuby: DependencyLoader = async (file, contents) => {
  const names = await contents();
  const hasGemfile = names.includes('Gemfile');
  const gemspecNames = [...new Set(names.filter((name) => name.endsWith('.gemspec')))];
  const dependencies = new Set<string>();
  const gemspecResults = await Promise.allSettled(gemspecNames.map((name) => limitGemspecDownload(async () => {
    for (const dependency of rubyRuntimeDependencies(await file(name))) {
      // Copy names so a substring cannot keep the whole gemspec alive.
      dependencies.add(Buffer.from(dependency, 'utf16le').toString('utf16le'));
    }
  })));
  const lookupErrors: unknown[] = gemspecResults.flatMap((result) =>
    result.status === 'rejected' ? [result.reason] : []
  );
  let gemfileDependencies: Promise<ReadonlySet<string>> | undefined;
  return async (pkg) => {
    const matches = dependencies.has(pkg);
    if (matches || !hasGemfile) return { matches, lookupErrors };
    try {
      gemfileDependencies ??= file('Gemfile').then(productionGemNames);
      return { matches: (await gemfileDependencies).has(pkg), lookupErrors };
    } catch (error) {
      return { matches: false, lookupErrors: [...lookupErrors, error] };
    }
  };
};

const loadNode = async (loadManifest: ReturnType<typeof createNodeManifestLoader>): Promise<PartialDependencyChecker> => {
  const manifest = await loadManifest();
  if ('parseError' in manifest) return async () => ({ matches: false, lookupErrors: [manifest.parseError] });
  const dependencies = asTable(manifest.snapshot).dependencies ?? {};
  return async (pkg) => typeof dependencies === 'object' && Object.hasOwn(dependencies, pkg);
};

const asTable = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};

const loadRust: DependencyLoader = async (file) => {
  const content = await file('Cargo.toml');
  try {
    const manifest = parse(content);
    const workspaceDependencies = asTable(asTable(manifest.workspace).dependencies);
    const tables = [manifest, ...Object.values(asTable(manifest.target))];
    const dependencies = tables.map((table) => asTable(asTable(table).dependencies));
    const packages = new Set(dependencies.flatMap((table) =>
      Object.entries(table).map(([name, declaration]) => {
        const dependency = asTable(declaration);
        const resolved = dependency.workspace === true ? asTable(workspaceDependencies[name]) : dependency;
        return resolved.package ?? name;
      })
    ));
    return async (pkg) => packages.has(pkg);
  } catch {
    return async () => false;
  }
};

const loadKotlin: DependencyLoader = async (file, contents) => {
  const files = await contents();
  const hasGroovy = files.includes('build.gradle');
  const hasKotlin = files.includes('build.gradle.kts');
  const groovy = hasKotlin && !hasGroovy ? '' : await file('build.gradle', !hasGroovy);
  const content = groovy || await file('build.gradle.kts', !hasKotlin);
  const { coordinates, aliases } = parseGradleDependencies(content, groovy ? 'groovy' : 'kotlin');
  const matches = (pkg: string) => coordinates.some((coordinate) =>
    coordinate === pkg || coordinate.startsWith(`${pkg}:`)
  );
  try {
    if (aliases.length > 0) {
      const catalog = await file('gradle/libs.versions.toml', true);
      coordinates.push(...gradleCatalogCoordinates(catalog, aliases));
    }
  } catch (error) {
    return async (pkg) => ({ matches: matches(pkg), lookupErrors: [error] });
  }
  return async (pkg) => matches(pkg);
};

const gradleAccessor = (alias: string): string => alias.replace(/[-_]/g, '.');

const gradleCatalogCoordinates = (content: string, aliases: string[]): string[] => {
  try {
    const catalog = parse(content);
    const bundles = new Map<string, unknown>(Object.entries(asTable(catalog.bundles)).map(([alias, members]) =>
      [`bundles.${gradleAccessor(alias)}`, members]
    ));
    const libraries = new Set(aliases.flatMap((alias) => {
      if (!alias.startsWith('bundles.')) return [alias];
      const members = bundles.get(alias);
      return Array.isArray(members) ? members.filter((member) => typeof member === 'string').map(gradleAccessor) : [];
    }));
    return Object.entries(asTable(catalog.libraries)).flatMap(([alias, value]) => {
      if (!libraries.has(gradleAccessor(alias))) return [];
      if (typeof value === 'string') return [value];
      const { module, group, name } = asTable(value);
      if (typeof module === 'string') return [module];
      return typeof group === 'string' && typeof name === 'string' ? [`${group}:${name}`] : [];
    });
  } catch {
    return [];
  }
};

const loadGo: DependencyLoader = async (file) => {
  const content = await file('go.mod');
  let block = '';
  const modules = content.split(/\r?\n/).flatMap((line) => {
    const declaration = line.replace(/"(?:[^"\\]|\\.)*"|\/\/.*$/g, (token) =>
      token.startsWith('//') ? '' : token
    ).trim();
    if (declaration === ')') { block = ''; return []; }
    const opening = declaration.match(/^(\w+)\s*\($/);
    if (opening) { block = opening[1]; return []; }
    const requirement = block === 'require' ? declaration :
      block === '' ? declaration.match(/^require\s+(.+)$/)?.[1] ?? '' : '';
    const module = requirement.match(/^(?:"((?:[^"\\]|\\.)+)"|([^\s"]+))\s+\S+$/);
    if (!module) return [];
    const path = module[2] ?? decodeGoString(module[1]);
    return path === undefined ? [] : [path];
  });
  return async (pkg) => modules.includes(pkg);
};

const loadSwift: DependencyLoader = async (file) => {
  const dependencies = swiftDependencies(await file('Package.swift'));
  return async (pkg) => dependencies.has(pkg.toLowerCase());
};

const loaders: Record<Exclude<ProjectType, 'node'>, DependencyLoader> = {
  ruby: loadRuby,
  rust: loadRust,
  kotlin: loadKotlin,
  go: loadGo,
  swift: loadSwift,
  unknown: async () => async () => false,
};
