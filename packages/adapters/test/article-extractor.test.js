import assert from 'node:assert/strict';
import test from 'node:test';

import { TrafilaturaArticleExtractor } from '../src/article-extractor.js';

test('TrafilaturaArticleExtractor runs the local CLI and returns the article', async () => {
  const calls = [];
  const adapter = new TrafilaturaArticleExtractor({
    pythonBin: 'python-test',
    scriptPath: '/tmp/adapter-cli.py',
    resolver: async () => ['93.184.216.34'],
    runCommand: async (options) => {
      calls.push(options);
      return { url: options.args[1], title: 'Titular', main_content: 'Cuerpo del articulo', author: 'Autor' };
    },
  });

  const result = await adapter.extract({ url: 'https://news.example.com/nota' });

  assert.equal(calls[0].pythonBin, 'python-test');
  assert.deepEqual(calls[0].args, ['extract', 'https://news.example.com/nota']);
  assert.equal(result.article.main_content, 'Cuerpo del articulo');
  assert.equal(result.extractor, 'trafilatura');
});

test('TrafilaturaArticleExtractor requires a URL and a body', async () => {
  const adapter = new TrafilaturaArticleExtractor({ resolver: async () => ['93.184.216.34'], runCommand: async () => ({ title: 'Vacio' }) });
  await assert.rejects(() => adapter.extract({ url: '' }), /URL is required/);
  await assert.rejects(() => adapter.extract({ url: 'https://news.example.com/x' }), /no article body/);
});

test('TrafilaturaArticleExtractor blocks private and single-label article URLs before spawning', async () => {
  let spawned = false;
  const adapter = new TrafilaturaArticleExtractor({
    resolver: async () => ['127.0.0.1'],
    runCommand: async () => { spawned = true; return {}; },
  });

  await assert.rejects(
    () => adapter.extract({ url: 'http://169.254.169.254/latest/meta-data/' }),
    (error) => error.code === 'extract_url_blocked',
  );
  await assert.rejects(
    () => adapter.extract({ url: 'http://approval-editor:3042/api/projects' }),
    (error) => error.code === 'extract_url_blocked',
  );
  await assert.rejects(
    () => adapter.extract({ url: 'https://news.example.com/nota' }),
    (error) => error.code === 'extract_url_blocked',
  );
  assert.equal(spawned, false);
});

test('TrafilaturaArticleExtractor lets an exact allowlisted host through without the public-address check', async () => {
  const calls = [];
  const adapter = new TrafilaturaArticleExtractor({
    allowedHosts: ['e2e-fixtures'],
    resolver: async () => ['172.18.0.5'],
    runCommand: async (options) => { calls.push(options); return { main_content: 'Cuerpo' }; },
  });

  const result = await adapter.extract({ url: 'http://e2e-fixtures:8000/aurenia-mediocampo.html' });

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['extract', 'http://e2e-fixtures:8000/aurenia-mediocampo.html']);
  assert.equal(result.article.main_content, 'Cuerpo');
});

test('TrafilaturaArticleExtractor keeps blocking internal hosts when no allowlist is configured', async () => {
  let spawned = false;
  const adapter = new TrafilaturaArticleExtractor({
    resolver: async () => ['172.18.0.5'],
    runCommand: async () => { spawned = true; return { main_content: 'x' }; },
  });
  await assert.rejects(() => adapter.extract({ url: 'http://e2e-fixtures:8000/a.html' }), /not a public http\(s\) destination/);
  assert.equal(spawned, false);
});

test('TrafilaturaArticleExtractor allowlist matches only the exact host over http(s)', async () => {
  let spawned = false;
  const adapter = new TrafilaturaArticleExtractor({
    allowedHosts: ['e2e-fixtures', '169.254.169.254', '127.0.0.1', '*.example.com', ''],
    resolver: async () => ['10.0.0.7'],
    runCommand: async () => { spawned = true; return { main_content: 'x' }; },
  });
  const blocked = [
    'http://sub.e2e-fixtures:8000/a.html',
    'http://e2e-fixtures.evil.com/a.html',
    'http://e2e-fixtures-2:8000/a.html',
    'http://e2e-fixtures@169.254.169.254/latest/meta-data/',
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1:8000/a.html',
    'http://news.example.com/a.html',
    'file://e2e-fixtures/etc/passwd',
    'ftp://e2e-fixtures/a.html',
  ];
  for (const url of blocked) {
    await assert.rejects(() => adapter.extract({ url }), /not a public http\(s\) destination/, url);
  }
  assert.equal(spawned, false);
});

test('TrafilaturaArticleExtractor allowlist is case-insensitive and ignores a trailing dot', async () => {
  let calls = 0;
  const adapter = new TrafilaturaArticleExtractor({
    allowedHosts: [' E2E-Fixtures. '],
    resolver: async () => ['172.18.0.5'],
    runCommand: async () => { calls += 1; return { main_content: 'x' }; },
  });
  await adapter.extract({ url: 'http://e2e-fixtures:8000/a.html' });
  assert.equal(calls, 1);
});
