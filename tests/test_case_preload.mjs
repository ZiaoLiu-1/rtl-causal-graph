import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { gzipSync } from 'node:zlib';
import { fetchCaseDataWithDigest } from '../frontend/src/engine/runtime.js';

export async function testCasePreload() {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const [, manifestScript] = html.match(/<script id="case-manifest-loader">([\s\S]*?)<\/script>/);
  const base = 'https://example.test/workbench/';
  const m06 = { id: 'picorv32-m06', file: 'data/picorv32-m06.json' };
  const m22 = { id: 'picorv32-m22', file: 'data/picorv32-m22.json' };
  const rawText = '{"test":"preserve the exact export bytes"}\n';
  const digest = createHash('sha256').update(rawText).digest('hex');
  const document = { baseURI: base };

  function browser(search, cases = [m06, m22], getGzip = () => new Response(gzipSync(rawText)), stream = true) {
    const requests = [];
    const fetch = async (url, options) => {
      assert.equal(options.cache, 'no-store');
      const file = String(url).slice(base.length);
      requests.push(file);
      if (file === 'cases.json') return Response.json(cases, { headers: { 'Cache-Control': 'no-store' } });
      if (file === m06.file + '.gz') return getGzip();
      if (file === m06.file) return new Response(rawText);
      assert.fail(`Unexpected request: ${file}`);
    };
    const window = {};
    vm.runInNewContext(manifestScript, {
      window, location: { search }, document, URL, URLSearchParams, Response, fetch,
      DecompressionStream: stream ? DecompressionStream : undefined,
    });
    assert.deepEqual(requests, [], 'Landing must not fetch a manifest or an archive');
    return { readManifest: window.__rtlReadCaseManifest, requests, fetch };
  }

  for (const [search, cases, stream] of [
    ['?case=picorv32-m01'], ['?case=picorv32-m22'], ['?case=missing'], ['?sha=bad'],
    ['?case=picorv32-m06&sha='], ['', [m22, m06]], ['', [{ ...m06, custom: true }]],
    ['', [{ ...m06, embedded: true }]], ['', [{ ...m06, embeddedRawText: rawText }]],
    ['', [{ ...m06, file: 'different.json' }]], ['', [m06], false],
  ]) {
    const ctx = browser(search, cases, undefined, stream);
    assert.equal((await ctx.readManifest()).initialGzip, undefined);
    assert.deepEqual(ctx.requests, ['cases.json']);
  }

  const oldDocument = globalThis.document;
  const oldFetch = globalThis.fetch;
  const oldStream = globalThis.DecompressionStream;
  globalThis.document = document;
  try {
    for (const [search, cases, deliver, plainFallback] of [
      ['?app=1', [m06], () => new Response(gzipSync(rawText)), false],
      ['?view=debug&case=picorv32-m06&obsId=selected', [m22, m06], () => new Response(gzipSync(rawText)), false],
      ['?case=picorv32-m06', [m06], () => new Response('', { status: 404 }), true],
      ['', [m06], () => { throw Error('network unavailable'); }, true],
      ['', [m06], () => new Response('invalid gzip'), true],
    ]) {
      let release;
      const pending = new Promise(resolve => { release = resolve; });
      const ctx = browser(search, cases, async () => { await pending; return deliver(); });
      globalThis.fetch = ctx.fetch;
      let timer;
      const stalled = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Manifest waited for the gzip body')), 2000);
      });
      const manifest = await Promise.race([ctx.readManifest(), stalled]).finally(() => clearTimeout(timer));
      assert.deepEqual(ctx.requests, ['cases.json', m06.file + '.gz']);
      assert.equal(manifest.noStore, true);
      const selected = manifest.list.find(entry => entry.id === m06.id);
      assert.equal(manifest.initialGzip.entry, selected);
      release();
      const data = await fetchCaseDataWithDigest(selected, manifest.initialGzip.request);
      assert.equal(data.rawText, rawText);
      assert.equal(data.exportSha256, digest);
      assert.deepEqual(data.raw, JSON.parse(rawText));
      assert.deepEqual(ctx.requests, ['cases.json', m06.file + '.gz', ...(plainFallback ? [m06.file] : [])]);
    }

    const fingerprinted = browser('?case=picorv32-m06&sha=expected');
    globalThis.fetch = fingerprinted.fetch;
    await fingerprinted.readManifest();
    assert.deepEqual(fingerprinted.requests, ['cases.json']);
    assert.equal((await fetchCaseDataWithDigest(m06)).exportSha256, digest);
    assert.deepEqual(fingerprinted.requests, ['cases.json', m06.file + '.gz']);

    const noStream = browser('?app=1', [m06], undefined, false);
    globalThis.fetch = noStream.fetch;
    globalThis.DecompressionStream = undefined;
    const plain = await noStream.readManifest();
    assert.deepEqual(noStream.requests, ['cases.json']);
    assert.equal((await fetchCaseDataWithDigest(plain.list[0])).exportSha256, digest);
    assert.deepEqual(noStream.requests, ['cases.json', m06.file]);
    assert.equal((await fetchCaseDataWithDigest({ embeddedRawText: rawText })).exportSha256, digest);
    assert.deepEqual(noStream.requests, ['cases.json', m06.file]);
  } finally {
    globalThis.DecompressionStream = oldStream;
    globalThis.fetch = oldFetch;
    if (oldDocument === undefined) delete globalThis.document;
    else globalThis.document = oldDocument;
  }
}
