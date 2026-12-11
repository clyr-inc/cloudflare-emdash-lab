import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const APP_DIR = '/work/node-blog';
const PORT = 4321;
const BASE_URL = `http://127.0.0.1:${PORT}`;

function gz(buf) {
  return zlib.gzipSync(buf, { level: 9 }).length;
}

function percentile(arr, p) {
  const s = [...arr].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.floor((p / 100) * s.length));
  return Number(s[idx].toFixed(2));
}

function collectJsAssets(html) {
  const srcs = new Set();
  for (const m of html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)) {
    srcs.add(m[1]);
  }
  for (const m of html.matchAll(/\b(?:component-url|renderer-url)=["']([^"']+)["']/gi)) {
    srcs.add(m[1]);
  }
  const files = [];
  const visited = new Set();
  const queue = [...srcs];
  const clientRoot = path.join(APP_DIR, 'dist', 'client');

  while (queue.length > 0) {
    const rel = queue.shift().split('?')[0].replace(/^\//, '');
    if (visited.has(rel)) continue;
    const full = path.join(clientRoot, rel);
    if (!fs.existsSync(full)) continue;
    visited.add(rel);
    const buf = fs.readFileSync(full);
    files.push({ file: rel, raw: buf.length, gzip: gz(buf) });
    const code = buf.toString('utf8');
    const dirRel = path.posix.dirname(rel);
    for (const m of code.matchAll(/from\s*["'](\.[^"']+)["']/g)) {
      const dep = path.posix.normalize(path.posix.join(dirRel, m[1]));
      if (!visited.has(dep)) queue.push(dep);
    }
  }
  return files;
}

async function fetchPageMetrics(urlPath) {
  const res = await fetch(`${BASE_URL}${urlPath}`, { redirect: 'follow' });
  const text = await res.text();
  const buf = Buffer.from(text, 'utf8');
  const jsFiles = collectJsAssets(text);
  const inlineScripts = [...text.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map(
    (m) => Buffer.byteLength(m[1], 'utf8')
  );
  return {
    status: res.status,
    finalPath: new URL(res.url).pathname,
    htmlRaw: buf.length,
    htmlGzip: gz(buf),
    externalJsCount: jsFiles.length,
    externalJsRaw: jsFiles.reduce((s, f) => s + f.raw, 0),
    externalJsGzip: jsFiles.reduce((s, f) => s + f.gzip, 0),
    inlineScriptCount: inlineScripts.length,
    inlineScriptRaw: inlineScripts.reduce((s, n) => s + n, 0),
    jsFiles,
  };
}

async function measureLatency(urlPath, warmup = 10, runs = 100) {
  for (let i = 0; i < warmup; i++) {
    const r = await fetch(`${BASE_URL}${urlPath}`);
    await r.text();
  }
  const times = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    const r = await fetch(`${BASE_URL}${urlPath}`);
    await r.text();
    times.push(performance.now() - t0);
  }
  return {
    runs,
    p50Ms: percentile(times, 50),
    p95Ms: percentile(times, 95),
    minMs: percentile(times, 0),
    maxMs: percentile(times, 100),
  };
}

async function waitForServer() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE_URL}/`);
      if (r.status) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Server did not start in time');
}

function startServer(encKey) {
  const t0 = performance.now();
  const proc = spawn('node', ['./dist/server/entry.mjs'], {
    cwd: APP_DIR,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(PORT),
      EMDASH_ENCRYPTION_KEY: encKey,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  proc.stdout.on('data', (d) => (logs += d.toString()));
  proc.stderr.on('data', (d) => (logs += d.toString()));
  return { proc, t0, getLogs: () => logs };
}

async function querySearchHits(q) {
  const res = await fetch(`${BASE_URL}/search?q=${encodeURIComponent(q)}`);
  const html = await res.text();
  const countMatch = html.match(/(\d+)\s+results?|Top\s+(\d+)\s+results/i);
  const links = [...html.matchAll(/href="\/posts\/jp-article-\d+"/g)].length;
  return { status: res.status, countText: countMatch ? countMatch[0] : '0 results', matchedLinks: links };
}

async function main() {
  // 1. Generate valid encryption key
  const keyOut = execFileSync('node', ['./node_modules/.bin/emdash', 'secrets', 'generate'], {
    cwd: APP_DIR,
    encoding: 'utf8',
  });
  const keyMatch = keyOut.match(/emdash_enc_v1_[A-Za-z0-9_-]{43}/);
  const encKey = keyMatch ? keyMatch[0] : '';
  if (!encKey) throw new Error('Failed to generate valid EMDASH_ENCRYPTION_KEY: ' + keyOut);

  // 2. Build 100-post Japanese seed JSON
  const baseSeed = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'seed/seed.json'), 'utf8'));
  const jpPosts = [];
  for (let i = 1; i <= 100; i++) {
    const num = String(i).padStart(3, '0');
    const isSpecial = i <= 10;
    const title = isSpecial
      ? `第${num}回 EmDashで始めるクラウド移行と権限設計の実務メモ`
      : `第${num}回 コーポレートサイト運用と表示速度改善の記録`;
    const body1 = isSpecial
      ? `社内ブログのクラウド移行を進める際、EmDashのプラグイン隔離や権限設計を事前に確認しておくと公開後の運用が安定します。`
      : `日々の記事公開や検索機能の改善では、余計なスクリプトを増やさず軽快な表示を保つことが現場では重視されます。`;
    const body2 = `記事番号${num}の検証データです。日本語の全文検索やページ表示速度を測るためのサンプル本文を含んでいます。`;
    jpPosts.push({
      id: `jp-post-${num}`,
      slug: `jp-article-${num}`,
      status: 'published',
      data: {
        title,
        excerpt: body1,
        content: [
          { _type: 'block', style: 'normal', _key: `b1-${num}`, children: [{ _type: 'span', _key: `s1-${num}`, text: body1 }] },
          { _type: 'block', style: 'h2', _key: `b2-${num}`, children: [{ _type: 'span', _key: `s2-${num}`, text: '現場での確認ポイント' }] },
          { _type: 'block', style: 'normal', _key: `b3-${num}`, children: [{ _type: 'span', _key: `s3-${num}`, text: body2 }] },
        ],
      },
      taxonomies: { category: ['development'], tag: ['opinion'] },
    });
  }
  const jpSeed = {
    ...baseSeed,
    settings: { title: 'CLYR EmDash 検証ブログ', tagline: 'Cloudflare EmDash 実機検証用サイト' },
    content: {
      posts: jpPosts,
      pages: baseSeed.content.pages || [],
    },
  };
  fs.writeFileSync('/work/seed-jp-100.json', JSON.stringify(jpSeed, null, 2));

  // Reset DB cleanly
  for (const f of ['data.db', 'data.db-shm', 'data.db-wal']) {
    fs.rmSync(path.join(APP_DIR, f), { force: true });
  }

  // Seed 100 JP posts
  const tSeed0 = performance.now();
  execFileSync(
    'node',
    ['./node_modules/.bin/emdash', 'seed', '--skip-media', '/work/seed-jp-100.json'],
    { cwd: APP_DIR, env: { ...process.env, EMDASH_ENCRYPTION_KEY: encKey }, stdio: 'pipe' }
  );
  const seedMs = Math.round(performance.now() - tSeed0);

  // Start server #1 (default tokenizer: porter unicode61)
  const srv1 = startServer(encKey);
  await waitForServer();
  const startupMs = Math.round(performance.now() - srv1.t0);

  const defaultSearch = {
    EmDash: await querySearchHits('EmDash'),
    クラウド移行: await querySearchHits('クラウド移行'),
    権限設計: await querySearchHits('権限設計'),
    検索: await querySearchHits('検索'),
  };

  const pages = {
    home: await fetchPageMetrics('/'),
    post: await fetchPageMetrics('/posts/jp-article-001'),
    adminSetup: await fetchPageMetrics('/_emdash/admin/setup'),
  };

  const latencies = {
    home: await measureLatency('/'),
    post: await measureLatency('/posts/jp-article-001'),
    searchAscii: await measureLatency('/search?q=EmDash'),
  };

  const mcpGet = await fetch(`${BASE_URL}/_emdash/api/mcp`);
  const mcpPost = await fetch(`${BASE_URL}/_emdash/api/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  const mcpCheck = {
    getStatus: mcpGet.status,
    getBody: await mcpGet.text(),
    postStatus: mcpPost.status,
    postBody: await mcpPost.text(),
  };

  srv1.proc.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 500));

  // Switch _emdash_fts_posts to trigram tokenizer and repopulate FTS index
  const db = new DatabaseSync(path.join(APP_DIR, 'data.db'));
  const oldFtsSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE name = '_emdash_fts_posts'")
    .get()?.sql;
  const existingRows = db.prepare('SELECT id, locale, title, content FROM _emdash_fts_posts').all();
  db.exec('DROP TABLE _emdash_fts_posts;');
  db.exec(`CREATE VIRTUAL TABLE "_emdash_fts_posts" USING fts5(id UNINDEXED, locale UNINDEXED, title, content, tokenize='trigram');`);
  const ins = db.prepare('INSERT INTO _emdash_fts_posts (id, locale, title, content) VALUES (?, ?, ?, ?)');
  for (const row of existingRows) {
    ins.run(row.id, row.locale, row.title, row.content);
  }
  const newFtsSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE name = '_emdash_fts_posts'")
    .get()?.sql;
  db.close();

  // Start server #2 (trigram tokenizer)
  const srv2 = startServer(encKey);
  await waitForServer();
  const trigramSearch = {
    EmDash: await querySearchHits('EmDash'),
    クラウド移行: await querySearchHits('クラウド移行'),
    権限設計: await querySearchHits('権限設計'),
    検索: await querySearchHits('検索'),
    日本語: await querySearchHits('日本語'),
  };
  const trigramLatency = await measureLatency('/search?q=' + encodeURIComponent('クラウド移行'));
  srv2.proc.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 300));

  // Test WordPress WXR import CLI
  const sampleWxr = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"
  xmlns:excerpt="http://wordpress.org/export/1.2/excerpt/"
  xmlns:content="http://purl.org/rss/1.0/modules/content/"
  xmlns:wfw="http://wellformedweb.org/CommentAPI/"
  xmlns:dc="http://purl.org/dc/elements/1.1/"
  xmlns:wp="http://wordpress.org/export/1.2/">
  <channel>
    <title>旧WordPressブログ</title>
    <link>https://example.com</link>
    <wp:wxr_version>1.2</wp:wxr_version>
    <item>
      <title>WordPressからの移行テスト記事</title>
      <link>https://example.com/wp-migration-test/</link>
      <dc:creator><![CDATA[admin]]></dc:creator>
      <content:encoded><![CDATA[<p>WordPressで書いた本文です。</p><h2>見出しサンプル</h2><p>段落テキストです。</p>]]></content:encoded>
      <excerpt:encoded><![CDATA[抜粋テスト]]></excerpt:encoded>
      <wp:post_id>101</wp:post_id>
      <wp:post_date><![CDATA[2026-11-01 10:00:00]]></wp:post_date>
      <wp:post_name><![CDATA[wp-migration-test]]></wp:post_name>
      <wp:status><![CDATA[publish]]></wp:status>
      <wp:post_type><![CDATA[post]]></wp:post_type>
    </item>
  </channel>
</rss>`;
  fs.writeFileSync('/work/sample-wp.xml', sampleWxr, 'utf8');
  fs.rmSync('/work/wp-out', { recursive: true, force: true });
  const wpPrepare = execFileSync(
    'node',
    ['./node_modules/.bin/emdash', 'import', 'wordpress', '/work/sample-wp.xml', '--prepare', '-o', '/work/wp-out', '--json'],
    { cwd: APP_DIR, encoding: 'utf8' }
  );
  const wpExecute = execFileSync(
    'node',
    ['./node_modules/.bin/emdash', 'import', 'wordpress', '/work/sample-wp.xml', '--execute', '--skip-media', '-o', '/work/wp-out', '--json'],
    { cwd: APP_DIR, encoding: 'utf8' }
  );

  const dbSizeBytes = fs.statSync(path.join(APP_DIR, 'data.db')).size;
  const output = {
    versions: {
      node: process.version,
      emdash: JSON.parse(fs.readFileSync(path.join(APP_DIR, 'node_modules/emdash/package.json'), 'utf8')).version,
      astro: JSON.parse(fs.readFileSync(path.join(APP_DIR, 'node_modules/astro/package.json'), 'utf8')).version,
      react: JSON.parse(fs.readFileSync(path.join(APP_DIR, 'node_modules/react/package.json'), 'utf8')).version,
    },
    seed100PostsMs: seedMs,
    dbSizeBytes,
    serverStartupMs: startupMs,
    pages,
    latencies: { ...latencies, searchTrigramJp: trigramLatency },
    mcpCheck,
    fts: {
      oldFtsSql,
      newFtsSql,
      defaultSearch,
      trigramSearch,
    },
    wpImport: {
      prepare: JSON.parse(wpPrepare),
      execute: JSON.parse(wpExecute),
    },
  };

  fs.writeFileSync('/work/verification-results.json', JSON.stringify(output, null, 2));
  console.log(JSON.stringify(output, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
