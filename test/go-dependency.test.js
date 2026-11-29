import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { checkPendingRelease } from '../dist/checker.js';
import { isProductionDependency } from '../dist/dependency.js';
import { getOctokit } from '../dist/github.js';
import { initMockOctokit, mockCommitFiles, publicRepository } from './helpers/github.mjs';

beforeEach(() => initMockOctokit('test-token'));
afterEach(() => mock.restoreAll());

const stubGoMod = (content) => {
  mock.method(getOctokit().repos, 'getContent', async ({ path }) => {
    assert.equal(path, 'go.mod');
    return { data: content };
  });
};

const cases = [
  ['comment only', 'module example.com/app\n\ngo 1.22\n\n// example.com/library is not required\n', false],
  ['module name prefix', 'require example.com/library-extra v1.0.0', false],
  ['module name suffix', 'require other.example.com/library v1.0.0', false],
  ['single requirement', 'require example.com/library v1.0.0', true],
  ['indirect requirement', 'require example.com/library v1.0.0 // indirect', true],
  ['require block', 'require (\n\texample.com/other v1.0.0\n\texample.com/library v1.2.0\n)', true],
  ['block comments', 'require (\n// example.com/library v1.0.0\nexample.com/other v1.0.0 // example.com/library\n)', false],
  ['other directives', 'module example.com/library\nreplace example.com/library => ../library\nexclude example.com/library v1.0.0', false],
  ['other blocks', 'replace (\nexample.com/library => ../library\n)\nexclude (\nexample.com/library v1.0.0\n)', false],
  ['closed require block', 'require (\nexample.com/other v1.0.0\n)\nexclude example.com/library v1.0.0', false],
  ['multiple require blocks', 'require (\nexample.com/other v1.0.0\n)\nrequire ( // dependencies\nexample.com/library v1.0.0\n)', true],
  ['tabs and CRLF', 'require\t(\r\n\texample.com/library\tv1.0.0 // indirect\r\n)\r\n', true],
  ['quoted module', 'require "example.com/library" v1.0.0', true],
  ['hexadecimal escape', String.raw`require "example.com\x2flibrary" v1.2.3`, true],
  ['escaped module in a require block', 'require (\n\texample.com/other v1.0.0\n\t' +
    String.raw`"example.com\x2flibrary" v1.2.3 // indirect` + '\n)', true],
  ['octal escape', String.raw`require "example.com\057library" v1.0.0`, true],
  ['short Unicode escape', String.raw`require "example.com\u002flibrary" v1.0.0`, true],
  ['long Unicode escape', String.raw`require "example.com\U0000002flibrary" v1.0.0`, true],
  ['escaped module name prefix', String.raw`require "example.com\x2flibrary-extra" v1.0.0`, false],
  ['empty file', '', false],
];

cases.forEach(([name, content, expected]) => {
  test(`Go production dependency: ${name}`, async () => {
    stubGoMod(content);
    assert.equal(await isProductionDependency('owner', 'repo', 'example.com/library', 'go'), expected);
  });
});

const quotedPaths = [
  ['UTF-8 byte escapes', String.raw`example.com/\303\xa9`, 'example.com/é', true],
  ['quoted delimiters', String.raw`example.com/\"//\\`, 'example.com/"//\\', true],
  ['unknown escape', String.raw`example.com\/library`, 'example.com/library', false],
  ['out-of-range octal byte', String.raw`example.com/\457library`, 'example.com//library', false],
  ['surrogate code point', String.raw`example.com/\uD800`, 'example.com/\uD800', false],
  ['out-of-range code point', String.raw`example.com/\U00110000`, 'example.com/�', false],
  ['invalid UTF-8 byte', String.raw`example.com/\xff`, 'example.com/�', false],
];

quotedPaths.forEach(([name, path, dependency, expected]) => {
  test(`Go quoted module path: ${name}`, async () => {
    stubGoMod(`require "${path}" v1.0.0 // indirect`);
    assert.equal(await isProductionDependency('owner', 'repo', dependency, 'go'), expected);
  });
});

const stubRelease = () => {
  const repos = getOctokit().repos;
  mock.method(repos, 'listReleases', async () => ({ data: [{ tag_name: 'v1.0.0' }] }));
  mock.method(repos, 'get', async () => ({ data: { ...publicRepository, default_branch: 'main' } }));
  mockCommitFiles(mock, ['go.mod', 'go.sum']);
  mock.method(repos, 'compareCommits', async () => ({ data: {
    files: [{ filename: 'go.mod' }, { filename: 'go.sum' }],
    commits: [{ sha: 'bump', commit: { message: 'Bump example.com/library from 1.0.0 to 1.1.0' } }],
  } }));
};

[false, true].forEach((required) => {
  test(`Pending release ${required ? 'includes' : 'ignores'} a Go dependency update`, async () => {
    stubRelease();
    stubGoMod(required ? String.raw`require "example.com\x2flibrary" v1.1.0` :
      '// example.com/library was removed\nrequire example.com/library-extra v1.1.0');
    const result = await checkPendingRelease('owner', 'repo', 'go');
    if (!required) return assert.deepEqual(result, { status: 'up-to-date' });
    assert.equal(result.status, 'pending');
    assert.deepEqual(result.dependencyUpdates, [{ pkg: 'example.com/library', from: '1.0.0', to: '1.1.0' }]);
  });
});
