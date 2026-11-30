import { scanBlockComments } from './block-comments.js';

// Match expression starts and the bare because argument so division stays visible as code.
const groovySlashyString = /\/(?![/*])(?:\\\/|\\(?!\/)|[^/\\])*\//;

type GradleDialect = 'groovy' | 'kotlin';

export const parseGradleDependencies = (content: string, dialect: GradleDialect = 'kotlin'): { coordinates: string[]; aliases: string[] } =>
  collectGradleDependencies(lexGradle(content, true, dialect));

export const stripGradleComments = (content: string): string => lexGradle(content, false, 'kotlin');

const lexGradle = (content: string, maskSlashyStrings: boolean, dialect: GradleDialect): string => {
  const code = new RegExp(
    /\/\/[^\r\n]*|\/\*|"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/.source
    + '|' + /\s+|\w+|[\s\S]/.source,
    'y'
  );
  const slashy = new RegExp(groovySlashyString.source, 'y');
  let dollarSlashyExhausted = false;
  let previous = '';
  let separated = false;
  let result = '';
  scanBlockComments(content, (index) => {
    if (content[index] === '/' && (/^[(\[=,:;{~]$/.test(previous) || (previous === 'because' && separated))) {
      slashy.lastIndex = index;
      const token = slashy.exec(content);
      if (token) return token[0];
    }
    if (!dollarSlashyExhausted && content.startsWith('$/', index)) {
      const end = dollarSlashyEnd(content, index + 2);
      if (end !== -1) return content.slice(index, end);
      // Every later body starts after a slash, so it cannot change the escape
      // parity of any remaining closing delimiter.
      dollarSlashyExhausted = true;
    }
    code.lastIndex = index;
    return code.exec(content)![0];
  }, dialect === 'kotlin', (token, depth) => {
    const hidden = depth > 0 || token === '/*' || token.startsWith('//');
    const visible = hidden ? token.replace(/[^\r\n]/g, ' ') : token;
    if (/^\s/.test(visible)) {
      separated = true;
      if (previous === 'because' && /[^ \t]/.test(visible)) previous = '';
    } else {
      previous = token;
      separated = false;
    }
    const isSlashy = token.length > 1 && (token.startsWith('/') || token.startsWith('$/'));
    // Keep statement boundaries and offsets while hiding the contents of slashy strings.
    result += maskSlashyStrings && !hidden && isSlashy ? token.replace(/[^\r\n]/g, '#') : visible;
  });
  return result;
};

const dollarSlashyEnd = (content: string, start: number): number => {
  for (let slash = content.indexOf('/$', start); slash !== -1; slash = content.indexOf('/$', slash + 1)) {
    let runStart = slash;
    while (runStart > start && content[runStart - 1] === '$') runStart--;
    if ((slash - runStart) % 2 === 0) return slash + 2;
  }
  return -1;
};

const collectGradleDependencies = (content: string): { coordinates: string[]; aliases: string[] } => {
  // JVM test suites (the built-in `test` suite and any registered via the `testing` extension) declare
  // their dependencies with the same bare `implementation`/`api` names used for production dependencies,
  // so their whole `testing { suites { ... } }` block is excluded like a `constraints { ... }` block.
  const tokens = new RegExp(
    /"""[\s\S]*?(?:"""|(?![\s\S]))|'''[\s\S]*?(?:'''|(?![\s\S]))|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/.source
    + '|' + /(?<=^|[;{])[^\S\r\n\u2028\u2029]*/.source
    + '(?:(' + /(?:constraints|subprojects)\s*(?:\(\s*\)\s*)?\{|testing\s*\{/.source
    + '|' + /project\s*\(\s*(?:path\s*=\s*)?/.source
    + '(?:' + /'''(?!:''')(?:(?!''')[\s\S])+'''|"""(?!:""")(?:(?!""")[^$])+"""/.source
    + '|' + /'(?!:')[^'\r\n]+'|"(?!:")[^"$\r\n]+"/.source
    + ')' + /\s*\)\s*\{/.source
    + ')|' + /((?:implementation|api)\b)/.source + ')|[{}]',
    'gm'
  );
  const argument = new RegExp(
    /(?:\s*\(\s*|\s+)(?:(?:platform|enforcedPlatform)\s*\(\s*)?/.source
    + '(?:' + /(?<quote>['"])(?<coordinate>[^'"\r\n]+)\k<quote>/.source
    + '|' + /(?<fields>(?:\w+\s*[:=]\s*(?<leadingQuote>['"])[^'"\r\n]*\k<leadingQuote>\s*,\s*)*\w+\s*[:=]\s*(?<lastQuote>['"])[^'"\r\n]*\k<lastQuote>)/.source
    + '|' + /libs\.(?<alias>\w+(?:\.\w+)*)(?:\.get\(\s*\))?(?=[ \t]*(?:\)|[;{}\r\n]|$))/.source
    + ')',
    'y'
  );
  const coordinates: string[] = [];
  const aliases: string[] = [];
  let suppressedDepth = 0;
  for (const { 0: token, 1: suppressed, 2: configuration, index } of content.matchAll(tokens)) {
    if (suppressed || (token === '{' && suppressedDepth > 0)) suppressedDepth++;
    else if (token === '}') suppressedDepth = Math.max(0, suppressedDepth - 1);
    else if (configuration && suppressedDepth === 0) {
      argument.lastIndex = index + token.length;
      const match = argument.exec(content);
      if (!match) continue;
      const { coordinate, fields, alias } = match.groups!;
      if (coordinate) coordinates.push(coordinate);
      else if (alias) aliases.push(alias);
      else {
        const { group, name } = Object.fromEntries(Array.from(
          fields.matchAll(/(\w+)\s*[:=]\s*(['"])([^'"\r\n]*)\2/g),
          ([, key, , value]) => [key, value]
        ));
        if (group && name) coordinates.push(`${group}:${name}`);
      }
    }
  }
  return { coordinates, aliases };
};
