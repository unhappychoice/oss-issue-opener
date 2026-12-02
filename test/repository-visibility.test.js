import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getFileContent, getOctokit, initOctokit, isPublicRepository } from '../dist/github.js';
import { runChecks } from '../dist/runner.js';
import { publicRepository } from './helpers/github.mjs';

const fullName = 'unhappychoice/source';
const sourcePath = `/repos/${fullName}`;
const issuePath = '/repos/unhappychoice/oss-issue-opener/issues';
const head = 'a'.repeat(40);
const base = 'b'.repeat(40);

for (const scenario of ['before scan', 'before comparison', 'during comparison', 'replaced during comparison', 'before publication', 'replaced at publication', 'unavailable at publication', 'missing at publication', 'public']) {
  test(`handles source visibility ${scenario}`, async (t) => {
    let visibility = 'public';
    let id = 42;
    let baseRead = false;
    let comparisons = 0;
    let lookups = 0;
    const published = [];
    initOctokit('test-token');
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'error', () => {});
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      const { pathname } = new URL(url);
      const json = (data, init) => {
        const response = Response.json(data, init);
        Object.defineProperty(response, 'url', { value: url });
        return response;
      };
      assert.equal(new Headers(options.headers).get('authorization'), 'token test-token');
      if (pathname === '/users/unhappychoice/repos') {
        const listing = [{ ...publicRepository, id, full_name: fullName, default_branch: 'main' }];
        if (scenario === 'before scan') visibility = 'private';
        return Response.json(listing);
      }
      if (pathname.startsWith('/users/')) return Response.json(pathname.endsWith('/repos') ? [] : { type: 'User' });
      if (pathname === sourcePath) {
        if (visibility === 'unavailable') return Response.json({ message: 'Unavailable' }, { status: 503 });
        if (visibility === 'missing') return Response.json({});
        const metadata = Response.json({ id, private: visibility === 'private', visibility });
        if (scenario === 'before comparison' && baseRead) visibility = 'private';
        return metadata;
      }
      if (pathname === issuePath) {
        if (options.method === 'POST') {
          const issue = JSON.parse(options.body);
          published.push(issue);
          return Response.json({ number: 1, labels: issue.labels }, { status: 201 });
        }
        lookups++;
        if (scenario === 'replaced at publication') id++;
        else if (scenario.endsWith('at publication')) visibility = scenario.split(' ')[0];
        if (scenario === 'before publication') visibility = 'private';
        return json([]);
      }
      if (pathname === `${sourcePath}/releases`) return Response.json([{ tag_name: 'v1' }]);
      if (pathname === `${sourcePath}/branches/main`) {
        return Response.json({ commit: { sha: head, commit: { tree: { sha: 'head-tree' } } } });
      }
      if (pathname.endsWith('/statuses')) return Response.json([]);
      if (pathname.endsWith('/check-suites')) return Response.json({ total_count: 0 });
      if (pathname.endsWith('/check-runs')) return json({ total_count: 0, check_runs: [] });
      if (pathname.startsWith(`${sourcePath}/commits/`)) {
        baseRead = true;
        return new Response(base, { headers: { 'content-type': 'application/vnd.github.sha; charset=utf-8' } });
      }
      if (pathname.startsWith(`${sourcePath}/compare/`)) {
        comparisons++;
        if (scenario === 'during comparison') visibility = 'private';
        if (scenario === 'replaced during comparison') id++;
        return Response.json({ files: [{ filename: 'src/example.ts' }], commits: [] });
      }
      if (pathname === `${sourcePath}/contents/` || pathname === `${sourcePath}/contents`) {
        return Response.json([]);
      }
      assert.fail(`Unexpected GitHub endpoint: ${pathname}`);
    });

    if (['before comparison', 'during comparison', 'replaced during comparison'].includes(scenario)) {
      await assert.rejects(runChecks(undefined, false), (error) => {
        assert.match(error.errors[0].cause.message, /Public visibility could not be confirmed/);
        return true;
      });
    } else {
      await runChecks(undefined, false);
    }

    assert.equal(comparisons, ['before scan', 'before comparison'].includes(scenario) ? 0 : 1);
    assert.equal(lookups, ['before scan', 'before comparison', 'during comparison', 'replaced during comparison'].includes(scenario) ? 0 : 1);
    assert.equal(published.length, scenario === 'public' ? 1 : 0);
    if (scenario === 'public') {
      assert.deepEqual(published[0].labels, ['pending-release']);
      assert.match(published[0].body, /src\/example\.ts/);
    }
  });
}

test('rejects invalid source repository names before making a request', async () => {
  for (const name of ['/repo', 'owner/', 'owner/repo/extra']) {
    assert.equal(await isPublicRepository(name), false);
  }
});

for (const visibility of ['private', 'unavailable']) {
  test(`discards a manifest when its repository becomes ${visibility} during the body read`, async (t) => {
    let bodyFinished = false;
    let visibilityChecks = 0;
    initOctokit('test-token');
    t.mock.method(globalThis, 'fetch', async (url) => {
      const { pathname } = new URL(url);
      if (pathname === sourcePath) {
        visibilityChecks++;
        if (!bodyFinished) return Response.json(publicRepository);
        return visibility === 'private'
          ? Response.json({ private: true, visibility })
          : Response.json({ message: 'Unavailable' }, { status: 503 });
      }
      assert.equal(pathname, `${sourcePath}/contents/package.json`);
      return new Response(new ReadableStream({
        pull(stream) {
          assert.equal(visibilityChecks, 2);
          stream.enqueue(new TextEncoder().encode('{"dependencies":{"example":"1.0.0"}}'));
          bodyFinished = true;
          stream.close();
        },
      }, { highWaterMark: 0 }));
    });

    await assert.rejects(getFileContent('unhappychoice', 'source', 'package.json', head, true), {
      message: `Public visibility could not be confirmed for ${fullName}`,
    });
    assert.equal(visibilityChecks, 3);
  });
}

test('cancels an unread manifest and preserves the visibility error if cancellation fails', async (t) => {
  let manifestFetched = false;
  const cancel = t.mock.fn(() => { throw new Error('Cancellation failed'); });
  const pull = t.mock.fn(() => { assert.fail('The manifest body must remain unread'); });
  initOctokit('test-token');
  t.mock.method(globalThis, 'fetch', async (url) => {
    const { pathname } = new URL(url);
    if (pathname === sourcePath) {
      return Response.json(manifestFetched ? { private: true, visibility: 'private' } : publicRepository);
    }
    assert.equal(pathname, `${sourcePath}/contents/package.json`);
    manifestFetched = true;
    return new Response(new ReadableStream({ cancel, pull }, { highWaterMark: 0 }));
  });

  await assert.rejects(getFileContent('unhappychoice', 'source', 'package.json', head, true), {
    message: `Public visibility could not be confirmed for ${fullName}`,
  });
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal(pull.mock.callCount(), 0);
});

test('rechecks visibility on a source pagination route addressed by repository ID', async (t) => {
  const path = '/repositories/42/commits/head/check-runs';
  const requests = [];
  initOctokit('test-token');
  t.mock.method(globalThis, 'fetch', async (url) => {
    const { pathname } = new URL(url);
    requests.push(pathname);
    if (pathname === path) return Response.json({ total_count: 0, check_runs: [] });
    assert.equal(pathname, '/repositories/42');
    return Response.json(requests.length === 1 ? publicRepository : { private: true, visibility: 'private' });
  });

  await assert.rejects(getOctokit().request(`GET ${path}?page=2`), {
    message: 'Public visibility could not be confirmed for 42',
  });
  assert.deepEqual(requests, ['/repositories/42', path, '/repositories/42']);
});
