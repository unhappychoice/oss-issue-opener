export const ISSUE_BODY_LIMIT = 65_536;

const SUMMARY_PREFIX = '- ... and ';
const SUMMARY_SUFFIX = ' more';
const summaryLine = (hidden: number): string => `${SUMMARY_PREFIX}${hidden}${SUMMARY_SUFFIX}`;
export const SUMMARY_LINE = new RegExp(`^${SUMMARY_PREFIX.replace(/\./g, '\\.')}(\\d+)${SUMMARY_SUFFIX}$`);

// Shrinks a list of lines from the end into a growing "... and N more" summary of the trailing
// bullet lines dropped, until the result fits the budget or a non-bullet line is reached.
export const fitBulletList = (lines: string[], available: number, alreadyHidden = 0): string => {
  let shown = lines.length;
  let hidden = alreadyHidden;
  let prefixLength = lines.reduce((length, line) => length + line.length, Math.max(0, shown - 1));
  let summary = hidden > 0 ? summaryLine(hidden) : '';
  while (shown > 0 && prefixLength + (summary ? 1 + summary.length : 0) > available && lines[shown - 1].startsWith('- ')) {
    shown -= 1;
    hidden += 1;
    prefixLength -= lines[shown].length + (shown > 0 ? 1 : 0);
    summary = summaryLine(hidden);
  }
  const retained = lines.slice(0, shown);
  if (summary) retained.push(summary);
  return retained.join('\n');
};

export const formatIssueBody = (intro: string, items: string[], links: string): string => {
  const available = ISSUE_BODY_LIMIT - intro.length - links.length;
  return intro + fitBulletList(items, available) + links;
};

export const escapeMarkdown = (s: string): string => s.replace(/[`[\]()]/g, '\\$&');

export const formatCodeSpan = (text: string): string => {
  const length = Array.from(text.matchAll(/`+/g))
    .reduce((max, run) => Math.max(max, run[0].length + 1), 1);
  const delimiter = '`'.repeat(length);
  return `${delimiter} ${text} ${delimiter}`;
};

export const parseHttpUrl = (url: string): string | null => {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return /[`[\]()]/.test(parsed.href) ? null : parsed.href;
  } catch {
    return null;
  }
};

export const formatChangedSources = (changedSources: string[]): string => {
  if (changedSources.length === 0) return '';

  const lines = ['**Source code changes:**'];
  changedSources.slice(0, 5).forEach((file) => lines.push(`- \`${escapeMarkdown(file)}\``));
  if (changedSources.length > 5) {
    lines.push(`- ... and ${changedSources.length - 5} more files`);
  }
  return lines.join('\n') + '\n';
};

