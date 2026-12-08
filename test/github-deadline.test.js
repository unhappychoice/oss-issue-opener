import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { getDefaultBranchHead, getFileContent, getOctokit, initOctokit, MAX_MANIFEST_BYTES } from '../dist/github.js';
import { publicRepository } from './helpers/github.mjs';

const entryPoint = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const sha = 'a'.repeat(40);

const mockManifestFetch = (tracker, stream) => {
  tracker.method(globalThis, 'fetch', async (url) => {
    if (new URL(url).pathname === '/repos/owner/repo') return Response.json(publicRepository);
    return new Response(new ReadableStream(stream));
  });
};

test('locks an unparsed response body before outer hooks await', async (t) => {
  initOctokit('test-token');
  const body = new ReadableStream({
    start(stream) {
      stream.enqueue(new TextEncoder().encode('[package]'));
      stream.close();
    },
  });
  t.mock.method(globalThis, 'fetch', async (url) =>
    new URL(url).pathname === '/repos/owner/repo' ? Response.json(publicRepository) : new Response(body));

  const { data } = await getOctokit().request('GET /repos/{owner}/{repo}/contents/{path}', {
    owner: 'owner', repo: 'repo', path: 'Cargo.toml', request: { parseSuccessResponseBody: false },
  });

  assert.equal(body.locked, true);
  assert.notEqual(data, body);
  assert.equal(await new Response(data).text(), '[package]');
});

test('propagates a raw manifest body read failure', async (t) => {
  const failure = new Error('Manifest stream interrupted');
  initOctokit('test-token');
  mockManifestFetch(t.mock, {
    pull(stream) {
      stream.error(failure);
    },
  });

  await assert.rejects(getFileContent('owner', 'repo', 'package.json', sha), (error) => error === failure);
});

test('cancels an oversized manifest stream before reading the full response', async (t) => {
  initOctokit('test-token');
  const chunk = new Uint8Array(MAX_MANIFEST_BYTES / 2);
  let pulls = 0;
  const cancel = t.mock.fn();
  mockManifestFetch(t.mock, {
    pull(stream) {
      if (++pulls === 10) stream.close();
      else stream.enqueue(chunk);
    },
    cancel,
  });

  await assert.rejects(getFileContent('owner', 'repo', 'package.json', sha), /Manifest size limit exceeded/);
  assert.ok(pulls < 10);
  assert.equal(cancel.mock.callCount(), 1);
});

test('decodes UTF-8 characters split across manifest chunks', async (t) => {
  initOctokit('test-token');
  const bytes = new TextEncoder().encode('é');
  mockManifestFetch(t.mock, {
    start(stream) {
      stream.enqueue(bytes.subarray(0, 1));
      stream.enqueue(bytes.subarray(1));
      stream.close();
    },
  });

  assert.equal(await getFileContent('owner', 'repo', 'example.gemspec', sha), 'é');
});

test('CLI reports a stalled CI page and submits findings from another repository before exiting', () => {
  const preload = `
    const deadlines = new WeakMap();
    AbortSignal.timeout = () => {
      const controller = new AbortController();
      deadlines.set(controller.signal, controller);
      return controller.signal;
    };

    globalThis.fetch = async (url, { method, signal }) => {
      const { origin, pathname, searchParams } = new URL(url);
      if (origin !== 'https://api.github.com') throw new Error('Unexpected origin: ' + origin);
      const json = (data, options) => {
        const response = Response.json(data, options);
        Object.defineProperty(response, 'url', { value: url });
        return response;
      };

      const stalledChecks = '/repos/unhappychoice/stalled/commits/${sha}/check-runs';
      if (pathname === stalledChecks && searchParams.get('page') === '2') {
        return new Response(new ReadableStream({
          start(stream) {
            stream.enqueue(new TextEncoder().encode('{"check_runs":['));
          },
          pull(stream) {
            deadlines.get(signal).abort(new DOMException('Deadline expired', 'TimeoutError'));
            stream.error(signal.reason);
          },
        }), { headers: { 'content-type': 'application/json' } });
      }

      if (pathname === stalledChecks) {
        const next = new URL(url);
        next.searchParams.set('page', '2');
        return json({ total_count: 101, check_runs: [] }, {
          headers: { link: '<' + next + '>; rel="next"' },
        });
      }
      if (pathname === '/users/unhappychoice/repos') {
        return Response.json(['stalled', 'completed'].map((repo, index) => ({
          id: index + 1, full_name: 'unhappychoice/' + repo, default_branch: 'main',
        })));
      }
      if (pathname === '/repos/unhappychoice/oss-issue-opener/issues' && method === 'POST') {
        return Response.json({ number: 1, labels: ['ci-failure'] }, { status: 201 });
      }
      if (['/repos', '/releases', '/tags', '/issues'].some((suffix) => pathname.endsWith(suffix))) return Response.json([]);
      if (pathname.startsWith('/users/')) return Response.json({ type: 'User' });
      if (['/repos/unhappychoice/stalled', '/repos/unhappychoice/completed'].includes(pathname)) {
        return Response.json({ id: pathname.endsWith('/stalled') ? 1 : 2, private: false, visibility: 'public' });
      }
      if (pathname.endsWith('/branches/main')) {
        return Response.json({ commit: { sha: '${sha}', commit: { tree: { sha: 'tree' } } } });
      }
      if (pathname.endsWith('/check-suites')) return json({ total_count: 0, check_suites: [] });
      if (pathname.endsWith('/check-runs')) return json({ total_count: 0, check_runs: [] });
      if (pathname.endsWith('/statuses')) {
        return Response.json(pathname.includes('/completed/') ? [{ state: 'failure', context: 'build' }] : []);
      }
      throw new Error('Unexpected GitHub request: ' + method + ' ' + pathname);
    };
  `;
  const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, entryPoint], {
    env: { ...process.env, GH_TOKEN: 'test-token' },
    encoding: 'utf8',
    timeout: 5_000,
  });

  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[failed\] unhappychoice\/stalled: CI investigation.*TimeoutError/);
  assert.match(result.stderr, /Fatal error: AggregateError: Failed 1 maintenance operations/);
  assert.match(result.stdout, /\[created\] \[CI Failure\] unhappychoice\/completed/);
});

test('a deadline while resolving the default branch propagates to the investigation', async (t) => {
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  initOctokit('test-token', 20);
  t.mock.method(globalThis, 'fetch', async (_url, { signal }) =>
    new Response(new ReadableStream({
      pull(stream) {
        deadline.abort(new DOMException('Deadline expired', 'TimeoutError'));
        stream.error(signal.reason);
      },
    }, { highWaterMark: 0 }), { status: 404, headers: { 'content-type': 'application/json' } }));

  await assert.rejects(getDefaultBranchHead('owner', 'repo'), { name: 'TimeoutError' });
  assert.deepEqual(timeout.mock.calls.map(({ arguments: args }) => args), [[20]]);
});
