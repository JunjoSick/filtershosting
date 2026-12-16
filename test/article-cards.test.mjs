import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { classify, describeNonJSON, collect, registry, exactPath, build, check, load, discover, httpClient } from '../tools/article-cards.mjs';
import { DisclosureClassifier } from '../tools/article-classifier.mjs';
import { parseRSSDate } from '../tools/article-rss.mjs';
const repo = fileURLToPath(new URL('../', import.meta.url));
// Each fixture starts with a copy of the published state. Only the baseline
// is frozen. Keep every earlier addition when checking the simulated run.
const published = await load(repo);
const expectedAdditions = (site, ...extra) => [...published.sites[site].additions, ...extra].sort();
const disclosureMatrix = JSON.parse(await readFile(new URL('./fixtures/article-disclosure-matrix.json', import.meta.url), 'utf8'));
const response = (rows, pages = 1) => ({ text: JSON.stringify(rows), headers: new Headers({ 'x-wp-totalpages': String(pages) }) });
const record = (site = 'colli', url = '/invented-new/', html = '<p>Articolo ADV</p>') => ({ id: 1, link: (site === 'colli' ? 'https://daicollifiorentini.it' : 'https://www.quiantella.it') + url, date_gmt: '2026-10-02T10:00:00', modified_gmt: '2026-10-02T10:01:00', content: { rendered: html } });
async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'article-cards-test-')); t.after(() => rm(root, { recursive: true, force: true }));
  await cp(path.join(repo, 'article-cards'), path.join(root, 'article-cards'), { recursive: true });
  await cp(path.join(repo, 'fucksponsors.txt'), path.join(root, 'fucksponsors.txt'));
  await cp(path.join(repo, 'sponsored-article-cards.txt'), path.join(root, 'sponsored-article-cards.txt'));
  return root;
}
test('frozen baseline and unchanged build stay byte-stable', async t => {
  const root = await fixture(t);
  const stateFile = path.join(root, 'article-cards/state.json');
  const before = await readFile(stateFile);
  assert.equal(await build(root), 0);
  await check(root);
  assert.deepEqual(await readFile(stateFile), before);
});
test('canonical paths retain encoding/slashes and reject aliases/query routes', () => {
  assert.equal(exactPath('colli', '/invented%20encoded/'), '/invented%20encoded/');
  for (const url of ['//evil.invalid/a/', 'https://www.daicollifiorentini.it/a/', '/a/?q=1', '/a/#part', '/', '/a"/']) assert.equal(exactPath('colli', url), null, url);
  assert.throws(() => registry('colli', ['/a/', '/a/']));
});
test('standalone and terminal BR disclosures, including short PRE, are accepted', () => {
  for (const html of ['<p>Text.</p><pre><strong>(CONTENUTO SPONSORIZZATO)</strong></pre>', '<p>Text<br><strong>CONTENUTO SPONSORIZZATO</strong></p>', '<p>Text<span><br>CONTENUTO SPONSORIZZATO</span></p>', '<p>CONTENUTO SPONSORIZZATO</p><p>Short attribution</p>']) assert.equal(classify('gdc', html), 'block', html);
  assert.equal(classify('quiantella', '<p>Informazione promozionale</p>'), 'block');
  for (const label of ['Articolo ADV', 'Contenuto adv', '#adv']) assert.equal(classify('colli', `<p>${label}</p>`), 'block');
});
test('review diagnostics survive the worker without relaxing disclosure evidence', async t => {
  const worker = new DisclosureClassifier(); t.after(() => worker.close());
  const label = '<p>CONTENUTO SPONSORIZZATO</p>';
  const cases = [
    ['<p>Ordinary local news.</p>', 'no-supported-disclosure'],
    ['<p>INFORMAZIONE PUBBLICITARIA</p>', 'no-supported-disclosure'],
    ['<p>Discussing CONTENUTO SPONSORIZZATO.</p>', 'no-supported-disclosure'],
    ['<h2>CONTENUTO SPONSORIZZATO</h2>', 'no-supported-disclosure'],
    ['<p hidden>CONTENUTO SPONSORIZZATO</p>', 'unsupported-disclosure-context'],
    ['<div class="unknown">' + label + '</div>', 'unsupported-disclosure-context'],
    ['<blockquote>' + label + '</blockquote>', 'unsupported-disclosure-context'],
    [label + '<p>' + 'x'.repeat(600) + '</p>', 'unsafe-disclosure-tail'],
    [label + '<figure><img src="invented.png"></figure>', 'unsafe-disclosure-tail'],
    ['<style>p{display:none}</style>' + label, 'document-active-content'],
    ['<img ONERROR="hideLabel()">' + label, 'document-active-content'],
    ['<iframe src="about:blank"></iframe><p>Ordinary news.</p>', 'document-active-content'],
  ];
  for (const [html, reason] of cases) {
    const metrics = {};
    assert.equal(classify('gdc', html, { metrics }), 'review', html);
    assert.equal(metrics.reason, reason, html);
    const result = await worker.classify('gdc', html);
    assert.equal(result.decision, 'review', html); assert.equal(result.reason, reason, html);
  }
  // A rejected earlier label cannot veto a later independently valid one.
  const metrics = { reason: 'stale', limited: 'stale' };
  assert.equal(classify('gdc', '<p hidden>CONTENUTO SPONSORIZZATO</p>' + label, { metrics }), 'block');
  assert.equal(metrics.reason, undefined); assert.equal(metrics.limited, undefined);
  assert.equal(classify('gdc', label + '<p>' + 'x'.repeat(599) + '</p>'), 'block');
  assert.equal((await worker.classify('gdc', label)).reason, undefined);
});
test('discovery logs explain held evidence without publishing it', async t => {
  const root = await fixture(t);
  const bodies = [
    '<p>Ordinary local news.</p>',
    '<p hidden>Articolo ADV</p>',
    '<p>Articolo ADV</p><p>' + 'x'.repeat(600) + '</p>',
    '<script>/* invented active content */</script><p>Articolo ADV</p>',
  ];
  const names = ['article-cards/state.json', 'fucksponsors.txt', 'sponsored-article-cards.txt', ...Object.keys((await load(root)).sites).map(site => `article-cards/baseline/${site}.json`), ...['gazzettinodelchianti.it', 'quiantella.it', 'daicollifiorentini.it', 'firenzedintorni.it'].map(host => `article-cards/registries/${host}.json`)];
  const before = await Promise.all(names.map(name => readFile(path.join(root, name))));
  let logged;
  const report = await discover(root, { now: Date.parse('2026-10-02T12:00Z'), log: value => { logged = JSON.parse(value); }, get: async u => {
    if (u.startsWith('https://daicollifiorentini.it')) return response(bodies.map((html, i) => record('colli', `/invented-held-${i}/`, html)));
    throw Error('invented offline');
  } });
  assert.equal(report.colli.added, 0);
  assert.deepEqual(report.colli.review.map(r => r.reason), ['no-supported-disclosure', 'unsupported-disclosure-context', 'unsafe-disclosure-tail', 'document-active-content']);
  assert.deepEqual(logged, report);
  for (const row of report.colli.review.slice(0, 3)) assert.deepEqual(Object.keys(row).sort(), ['path', 'reason']);
  assert.deepEqual(report.colli.review[3], { path: '/invented-held-3/', reason: 'document-active-content', disclosureHint: true });
  for (const [i, name] of names.entries()) assert.deepEqual(await readFile(path.join(root, name)), before[i], name);
});
test('held WordPress wording can prompt review without becoming blocking evidence', async t => {
  const worker = new DisclosureClassifier(); t.after(() => worker.close());
  const metrics = {};
  for (const [site, html, hint] of [
    ['colli', '<style>/* changed theme */</style><h5>Title <i>Contenuto</i><i>&nbsp;Adv.</i></h5>', true],
    ['colli', '<h5>Title <span>Articolo ADV</span></h5>', true],
    ['colli', '<p>Writing about #adv.</p><iframe></iframe>', true],
    ['quiantella', '<h2>Informazione <b>promozionale</b></h2>', true],
    ['quiantella', '<img onerror="hide()"><p>Informazione promozionale</p>', true],
    ['colli', '<p>Ordinary article.</p><script>Articolo ADV</script><style>#adv{}</style>', false],
    ['colli', '<img alt="Contenuto Adv."><!-- Articolo ADV --><template>#adv</template>', false],
    ['colli', '<p>Articolo adventure, #advice and #adv2.</p>', false],
    ['colli', '<h2>Informazione promozionale</h2>', false],
    ['quiantella', '<p>Contenuto Adv.</p>', false],
  ]) {
    assert.equal(classify(site, html, { metrics }), 'review');
    const result = await worker.classify(site, html);
    assert.equal(result.decision, 'review');
    assert.equal(!!metrics.disclosureHint, hint, html);
    assert.equal(!!result.metrics.disclosureHint, hint, html);
  }
  assert.equal(classify('colli', '<style></style><p>#adv</p>', { metrics, maxNodes: 2 }), 'review');
  assert.equal(metrics.disclosureHint, undefined);
  assert.equal(metrics.limited, 'disclosure-hint-limit');
  assert.equal(classify('colli', '<p>Articolo ADV</p>', { metrics }), 'block');
  assert.equal(metrics.disclosureHint, undefined);
  assert.equal(metrics.limited, undefined);
});
test('gallery markup and linked attribution still hold a right-aligned disclosure for review', () => {
  // Reproduce the observed structures using invented text/URLs, not live bodies.
  const label = '<pre style="text-align: right;"><strong>(CONTENUTO SPONSORIZZATO)</strong></pre>';
  const plain = '<pre><strong>(CONTENUTO SPONSORIZZATO)</strong></pre>';
  const footer = '<p>Invented article <a href="https://example.invalid/story/">Story</a> from <a href="https://example.invalid/">Publisher</a>.</p>';
  for (const [html, reason] of [
    ['<style type="text/css">.invented-gallery { color: black }</style><div>Gallery</div>' + label + footer, 'document-active-content'],
    // Alignment is allowed. The unrelated attribution links still fail the tail check.
    [label + footer, 'unsafe-disclosure-tail'],
    [plain + footer, 'unsafe-disclosure-tail'],
  ]) {
    const metrics = {}; assert.equal(classify('gdc', html, { metrics }), 'review'); assert.equal(metrics.reason, reason);
  }
  assert.equal(classify('gdc', label + '<p>Short attribution</p>'), 'block');
  assert.equal(classify('gdc', plain + '<p>Short attribution</p>'), 'block');
});
test('incidental, hidden, code, quote, widget, nonterminal, and ancestor-tail examples fail open', () => {
  for (const html of ['<p>Discussing CONTENUTO SPONSORIZZATO.</p>', '<script>CONTENUTO SPONSORIZZATO</script>', '<style>CONTENUTO SPONSORIZZATO</style>', '<template><p>CONTENUTO SPONSORIZZATO</p></template>', '<pre><code>CONTENUTO SPONSORIZZATO</code></pre>', '<pre>Example: CONTENUTO SPONSORIZZATO</pre>', '<aside><p>CONTENUTO SPONSORIZZATO</p></aside>', '<blockquote><p>CONTENUTO SPONSORIZZATO</p></blockquote>', '<p hidden>CONTENUTO SPONSORIZZATO</p>', '<div style="display: none"><p>CONTENUTO SPONSORIZZATO</p></div>', '<div class="embedded-widget"><p>CONTENUTO SPONSORIZZATO</p></div>', '<p>Text<br>CONTENUTO SPONSORIZZATO<br>More text</p>', '<section><div><pre>CONTENUTO SPONSORIZZATO</pre></div></section><p>' + 'Long editorial. '.repeat(60) + '</p>']) assert.equal(classify('gdc', html), 'review', html);
  for (const label of ['INFORMAZIONE PUBBLICITARIA', 'Contenuto promozionale in collaborazione con Invented Brand']) assert.equal(classify('gdc', `<p>${label}</p>`), 'review');
  assert.equal(classify('firenze', '<p>Sponsored</p>'), 'review');
});
test('WordPress validates GMT ordering, headers, missing bodies and bounded overlap', async () => {
  const good = await collect('colli', { get: async () => response([record()]), now: Date.parse('2026-10-02T12:00Z') }); assert.equal(good.complete, true);
  for (const rows of [[{ ...record(), modified_gmt: '' }], [{ ...record(), content: null }], [record(), { ...record(), modified_gmt: '2026-10-02T10:02:00' }]]) await assert.rejects(collect('colli', { get: async () => response(rows) }));
  await assert.rejects(collect('colli', { get: async () => ({ text: '[]', headers: new Headers() }) }));
  let calls = 0; const limited = await collect('colli', { get: async () => { calls++; return response([record()], 10); }, now: Date.parse('2026-10-02T12:00Z') });
  assert.equal(calls, 4); assert.equal(limited.complete, false);
});
test('RSS parses article-local CDATA and publication dates without article fetches', async () => {
  let calls = 0;
  const batch = await collect('gdc', { get: async () => { calls++; return { text: '<rss xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><item><link>https://www.gazzettinodelchianti.it/invented/</link><pubDate>Fri, 02 Oct 2026 10:00:00 GMT</pubDate><content:encoded><![CDATA[<p>CONTENUTO SPONSORIZZATO</p>]]></content:encoded></item></channel></rss>' }; }, now: Date.parse('2026-10-02T12:00Z') });
  assert.equal(calls, 2); assert.equal(batch.complete, true); assert.equal(classify('gdc', batch.records[0].html), 'block');
});
test('partial site failure retains paths; changed and repeated inputs have deterministic outputs', async t => {
  const root = await fixture(t); const get = async u => { if (u.startsWith('https://daicollifiorentini.it')) return response([record(), { ...record('colli', '/historic-keep/'), date_gmt: '2020-01-01T00:00:00' }, record('colli', '/ambiguous/', '<p>ordinary editorial</p>')]); throw new Error('invented offline response'); };
  const report = await discover(root, { get, now: Date.parse('2026-10-02T12:00Z'), log: () => {} });
  assert.equal(report.gdc.status, 'failed'); assert.equal(report.colli.added, 1); assert.equal(report.colli.review.length, 2);
  const state = await load(root); assert.deepEqual(state.sites.colli.additions, expectedAdditions('colli', '/invented-new/'));
  await check(root); const before = await readFile(path.join(root, 'sponsored-article-cards.txt'));
  assert.equal((await discover(root, { get, now: Date.parse('2026-10-02T12:00Z'), log: () => {} })).colli.added, 0);
  assert.deepEqual(await readFile(path.join(root, 'sponsored-article-cards.txt')), before);
  await discover(root, { get: async () => { throw new Error('offline'); }, log: () => {} });
  assert.deepEqual(await readFile(path.join(root, 'sponsored-article-cards.txt')), before);
});
test('a second discovery keeps earlier additions after the first path leaves the feed', async t => {
  const root = await fixture(t);
  for (const slug of ['/invented-first/', '/invented-second/']) {
    const report = await discover(root, { now: Date.parse('2026-10-03T12:00Z'), log: () => {}, get: async url => {
      if (url.startsWith('https://daicollifiorentini.it/')) return response([record('colli', slug)]);
      throw Error('invented offline');
    } });
    assert.equal(report.colli.added, 1);
    await check(root);
  }
  assert.deepEqual((await load(root)).sites.colli.additions,
    expectedAdditions('colli', '/invented-first/', '/invented-second/'));
});
test('a truncated overlap discards even plausible additions', async t => {
  const root = await fixture(t);
  await discover(root, { get: async () => response([record()], 100), now: Date.parse('2026-10-02T12:00Z'), log: () => {} });
  assert.equal(await build(root), 0); assert.deepEqual((await load(root)).sites.colli.additions, expectedAdditions('colli'));
});
test('HTTP retries are bounded, denied/rate-limit responses are terminal, redirect and size fail closed', async () => {
  let calls = 0; let waits = 0;
  const client = httpClient({ fetcher: async () => { calls++; throw new Error('timeout'); }, wait: async () => { waits++; } });
  await assert.rejects(client('https://example.invalid')); assert.equal(calls, 2); assert.equal(waits, 1);
  for (const status of [401,403,404,429]) { calls = 0; await assert.rejects(httpClient({ fetcher: async () => { calls++; return new Response('', { status }); } })('https://example.invalid')); assert.equal(calls, 1); }
  calls = 0; await assert.rejects(httpClient({ fetcher: async () => { calls++; return new Response('x'.repeat(4_000_001)); } })('https://example.invalid')); assert.equal(calls, 1);
});
test('only the first retry per publisher gets extra time without adding requests', async t => {
  const deadlines = [];
  t.mock.method(AbortSignal, 'timeout', ms => { deadlines.push(ms); return new AbortController().signal; });
  const client = httpClient({ fetcher: async () => { throw Error('timeout'); }, wait: async () => {} });
  for (const host of ['one', 'one', 'two']) await assert.rejects(client(`https://${host}.invalid/`), /timeout/);
  assert.deepEqual(deadlines, [15000, 30000, 15000, 15000, 15000, 30000]);
});
test('real stalled response bodies respect request timeout and the global discovery deadline', async t => {
  let calls = 0;
  const server = createServer((req, res) => { calls++; res.writeHead(200); res.write('partial'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/invented`;
  await assert.rejects(httpClient({ requestTimeoutMs: 100, wait: async () => {} })(url)); assert.equal(calls, 2);
  calls = 0; await assert.rejects(httpClient({ requestTimeoutMs: 10000, signal: AbortSignal.timeout(100), wait: async () => {} })(url)); assert.equal(calls, 1);
});
const rss = html => `<rss xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><item><link>https://www.gazzettinodelchianti.it/invented-safe/</link><pubDate>Fri, 02 Oct 2026 10:00:00 GMT</pubDate><content:encoded><![CDATA[${html}]]></content:encoded></item></channel></rss>`;
test('hidden and template disclosure examples cannot become persistent additions', async t => {
  const bodies = ['<details><summary>Example</summary><p>CONTENUTO SPONSORIZZATO</p></details>', '<p style="display:/**/none">CONTENUTO SPONSORIZZATO</p>', '<p aria-hidden="TRUE">CONTENUTO SPONSORIZZATO</p>', '<div inert><p>CONTENUTO SPONSORIZZATO</p></div>', '<p style="visibility:var(--visibility)">CONTENUTO SPONSORIZZATO</p>', '<div class="sponsor-box"><p>CONTENUTO SPONSORIZZATO</p></div>'];
  for (const html of bodies) assert.equal(classify('gdc', html), 'review');
  const root = await fixture(t);
  const report = await discover(root, { now: Date.parse('2026-10-03T12:00Z'), log: () => {}, get: async u => { if (u.startsWith('https://www.gazzettinodelchianti.it')) return { text: rss(bodies[0]) }; throw Error('invented offline'); } });
  assert.equal(report.gdc.added, 0); assert.equal(report.gdc.review.length, 1); assert.deepEqual((await load(root)).sites.gdc.additions, expectedAdditions('gdc'));
  assert.equal(classify('gdc', '<details open><p>CONTENUTO SPONSORIZZATO</p></details>'), 'review');
});
test('unsupported disclosure structure and unsafe styles remain review-only through the real worker', async t => {
  const label = '<p>CONTENUTO SPONSORIZZATO</p>';
  const bodies = [
    ...['display:none ! important', 'visibility:hidden ! important', 'display:/**/none', 'display:none !\tIMPORTANT', 'visibility:/**/hidden ! /**/important', 'opacity:0', 'display:block', 'color:black'].map(style => `<p style="${style}">CONTENUTO SPONSORIZZATO</p>`),
    ...['canvas', 'audio', 'video', 'noscript', 'iframe', 'select', 'textarea', 'object', 'svg', 'math', 'x-invented', 'details'].map(tag => `<${tag}>${label}</${tag}>`),
    `<div class="unknown-style">${label}</div>`, `<div id="unknown-style">${label}</div>`, `<p><span style="display:none ! important">CONTENUTO SPONSORIZZATO</span></p>`,
    label + '<x-invented>' + 'Unknown later editorial. '.repeat(60) + '</x-invented>',
    ...['HIDDEN', 'STYLE="display:none"', 'StYlE="visibility:hidden"', 'popover', 'popover="manual"', 'data-unknown="value"', 'aria-hidden="false"'].map(attributes => `<p ${attributes}>CONTENUTO SPONSORIZZATO</p>`),
    '<style>p{display:none}</style>' + label, '<script>document.querySelector("p").hidden=true</script>' + label,
  ];
  for (const html of bodies) assert.equal(classify('gdc', html), 'review', html);
  const root = await fixture(t);
  const text = '<rss xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel>' + bodies.map((html, i) => `<item><link>https://www.gazzettinodelchianti.it/invented-hidden-${i}/</link><pubDate>Fri, 02 Oct 2026 10:00:00 GMT</pubDate><content:encoded><![CDATA[${html}]]></content:encoded></item>`).join('') + '<item><link>https://www.gazzettinodelchianti.it/invented-overlap-end/</link><pubDate>Fri, 25 Sep 2026 10:00:00 GMT</pubDate><content:encoded>Old editorial</content:encoded></item></channel></rss>';
  const report = await discover(root, { now: Date.parse('2026-10-03T12:00Z'), log: () => {}, get: async u => { if (u.startsWith('https://www.gazzettinodelchianti.it')) return { text }; throw Error('invented offline'); } });
  assert.equal(report.gdc.status, 'complete'); assert.equal(report.gdc.added, 0); assert.equal(report.gdc.review.length, bodies.length + 1); assert.deepEqual((await load(root)).sites.gdc.additions, expectedAdditions('gdc'));
  assert.equal(classify('gdc', '<p>Editorial.</p><p><strong>CONTENUTO SPONSORIZZATO</strong></p>'), 'block');
});
test('48 realistic disclosure cases allow unrelated markup but retain strict label contexts', async t => {
  const classifier = new DisclosureClassifier(); t.after(() => classifier.close());
  assert.equal(disclosureMatrix.length, 48);
  const totals = { block: 0, review: 0 };
  for (const { site, name, html, expected } of disclosureMatrix) {
    assert.equal(classify(site, html), expected, `${site}: ${name}`);
    assert.equal((await classifier.classify(site, html)).decision, expected, `worker ${site}: ${name}`);
    totals[expected]++;
  }
  assert.deepEqual(totals, { block: 42, review: 6 });
  console.log('Disclosure matrix:', JSON.stringify({ cases: disclosureMatrix.length, ...totals }));
  // These two former blanket-veto fixtures are deliberately retained as
  // positives. Their earlier markup does not conceal the separate clean label.
  for (const html of ['<p><a href="/ordinary-link/">Editorial reference</a></p><p>CONTENUTO SPONSORIZZATO</p>', '<p><img src="invented.png"></p><p>CONTENUTO SPONSORIZZATO</p>']) {
    assert.equal((await classifier.classify('gdc', html)).decision, 'block');
  }
});
test('active hazards anywhere still veto otherwise clean terminal disclosure', () => {
  const label = '<p>CONTENUTO SPONSORIZZATO</p>';
  const hazards = [
    '<style>p{display:none}</style>', '<STYLE>p{display:none}</STYLE>',
    '<script>document.querySelector("p").hidden=true</script>', '<svg><style>p{display:none}</style></svg>',
    '<link rel="stylesheet" href="https://example.invalid/site.css">',
    '<img src="invented.png" OnErRoR="document.querySelector(\'p\').hidden=true">',
    '<a href="/ordinary/" ONCLICK="document.querySelector(\'p\').hidden=true">Ordinary link</a>',
    '<iframe srcdoc="&lt;script&gt;parent.document.querySelector(\'p\').hidden=true&lt;/script&gt;"></iframe>',
    '<object data="https://example.invalid/embed"></object>', '<embed src="https://example.invalid/embed">',
  ];
  for (const html of hazards) {
    assert.equal(classify('gdc', html + label), 'review', html);
    assert.equal(classify('gdc', label + html), 'review', html);
  }
});
test('unrelated markup cannot launder hidden evidence or ambiguous trailing context', () => {
  const ordinary = '<h2>Ordinary heading</h2><p class="intro"><a href="/reference/">Reference</a><img src="invented.png" alt="Photo"></p>';
  const label = '<p>CONTENUTO SPONSORIZZATO</p>';
  const bad = [
    '<p HIDDEN>CONTENUTO SPONSORIZZATO</p>', '<p popover>CONTENUTO SPONSORIZZATO</p>',
    '<p><span style="display:none">CONTENUTO SPONSORIZZATO</span></p>',
    `<div aria-hidden="true">${label}</div>`, `<section class="widget">${label}</section>`,
    `<blockquote>${label}</blockquote>`, `<template>${label}</template>`, `<canvas>${label}</canvas>`,
    '<pre><code>CONTENUTO SPONSORIZZATO</code></pre>', '<p><a href="/example/">CONTENUTO SPONSORIZZATO</a></p>',
    '<p><a href="/reference/">Reference</a><br>CONTENUTO SPONSORIZZATO</p>',
    label + '<p class="unknown">Short following context</p>', label + '<img src="invented.png">',
    label + '<aside>Short widget</aside>', label + '<div>' + 'Long editorial. '.repeat(60) + '</div>',
  ];
  for (const html of bad) assert.equal(classify('gdc', ordinary + html), 'review', html);
  assert.equal(classify('gdc', `<section><div>${ordinary}${label}</div></section>`), 'block');
  assert.equal(classify('gdc', ordinary + '<p hidden>Ordinary hidden text</p>' + label), 'block');
  assert.equal(classify('gdc', ordinary + '<p HIDDEN>CONTENUTO SPONSORIZZATO</p><p>Ordinary conclusion</p>'), 'review');
  assert.equal(classify('gdc', ordinary + label + '<p>Short attribution</p>'), 'block');
});
test('real daily discovery accepts the matrix rich bodies and repeats as a coherent no-op', async t => {
  const root = await fixture(t);
  const get = async url => {
    const site = url.startsWith('https://www.gazzettinodelchianti.it') ? 'gdc' : url.startsWith('https://www.quiantella.it') ? 'quiantella' : url.startsWith('https://daicollifiorentini.it') ? 'colli' : null;
    if (!site) throw Error('invented offline');
    const rows = disclosureMatrix.filter(row => row.site === site);
    if (site !== 'gdc') return response(rows.map(row => record(site, `/invented-matrix-${row.name}/`, row.html)));
    return { text: '<rss xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel>' + rows.map(row => `<item><link>https://www.gazzettinodelchianti.it/invented-matrix-${row.name}/</link><pubDate>Fri, 02 Oct 2026 10:00:00 GMT</pubDate><content:encoded><![CDATA[${row.html}]]></content:encoded></item>`).join('') + '<item><link>https://www.gazzettinodelchianti.it/invented-overlap-end/</link><pubDate>Fri, 25 Sep 2026 10:00:00 GMT</pubDate><content:encoded>Old editorial</content:encoded></item></channel></rss>' };
  };
  const options = { get, now: Date.parse('2026-10-03T12:00Z'), log: () => {} };
  const report = await discover(root, options);
  for (const site of ['gdc', 'quiantella', 'colli']) {
    assert.equal(report[site].added, 14); assert.equal(report[site].status, 'complete');
    assert.equal(report[site].review.length, site === 'gdc' ? 3 : 2);
  }
  assert.equal(report.firenze.status, 'failed'); await check(root);
  const repeated = await discover(root, options);
  for (const site of ['gdc', 'quiantella', 'colli']) assert.equal(repeated[site].added, 0);
  assert.equal(await build(root), 0); await check(root);
});
test('RSS requires supported UTC grammar, real calendar and agreeing weekday', async () => {
  const valid = 'Fri, 02 Oct 2026 10:00:00 GMT';
  assert.equal(parseRSSDate(valid), Date.parse('2026-10-02T10:00:00Z'));
  assert.equal(parseRSSDate(valid.replace('GMT', '+0000')), parseRSSDate(valid));
  const invalid = ['10/02/2026', '2026-10-02T00:30:00', '2026-10-02T00:30:00Z', 'Fri, 02 Oct 2026 10:00:00', valid.replace('GMT', '+0200'), valid.replace('GMT', 'CET'), valid.replace('Fri', 'Thu'), valid.replace('02 Oct', '32 Oct'), valid.replace('02 Oct', '29 Feb'), valid.replace('10:00:00', '24:00:00'), valid.replace('10:00:00', '10:60:00'), valid.replace('10:00:00', '10:00:60')];
  for (const value of invalid) {
    assert.throws(() => parseRSSDate(value), /RSS UTC date/, value);
    await assert.rejects(collect('gdc', { now: Date.parse('2026-10-03T12:00Z'), get: async () => ({ text: rss('<p>CONTENUTO SPONSORIZZATO</p>').replace(valid, value) }) }), /RSS UTC date/);
  }
});
test('ambiguous RSS date cannot create an addition and valid UTC cutoff boundaries stay exact', async t => {
  for (const [date, added, status] of [['10/02/2026', 0, 'failed'], ['Thu, 01 Oct 2026 23:59:59 GMT', 0, 'complete'], ['Fri, 02 Oct 2026 00:00:00 +0000', 1, 'complete']]) {
    const root = await fixture(t); const before = await readFile(path.join(root, 'article-cards/registries/gazzettinodelchianti.it.json'));
    const report = await discover(root, { now: Date.parse('2026-10-03T12:00Z'), log: () => {}, get: async u => { if (u.startsWith('https://www.gazzettinodelchianti.it')) return { text: rss('<p>CONTENUTO SPONSORIZZATO</p>').replace('Fri, 02 Oct 2026 10:00:00 GMT', date) }; throw Error('invented offline'); } });
    assert.equal(report.gdc.status, status); assert.equal(report.gdc.added || 0, added);
    const expected = added ? expectedAdditions('gdc', '/invented-safe/') : expectedAdditions('gdc');
    assert.deepEqual((await load(root)).sites.gdc.additions, expected);
    if (!added) assert.deepEqual(await readFile(path.join(root, 'article-cards/registries/gazzettinodelchianti.it.json')), before);
  }
});
test('strict RSS rejects incomplete XML, stray channels, duplicate fields and declarations', async () => {
  const valid = rss('<p>CONTENUTO SPONSORIZZATO</p>');
  for (const text of [valid.replace('</channel></rss>', ''), valid + '<channel/>', valid.replace('</channel>', '<channel/></channel>'), valid.replace('<pubDate>', '<link>https://example.invalid/</link><pubDate>'), '<!DOCTYPE rss [<!ENTITY custom "x">]>' + valid, valid.replace('http://purl.org/rss/1.0/modules/content/', 'https://evil.invalid/')]) await assert.rejects(collect('gdc', { get: async () => ({ text }), now: Date.parse('2026-10-03T12:00Z') }));
  const alias = valid.replaceAll('content:encoded', 'c:encoded').replace('xmlns:content=', 'xmlns:c=');
  assert.equal((await collect('gdc', { get: async () => ({ text: alias }), now: Date.parse('2026-10-03T12:00Z') })).complete, true);
});
test('malformed RSS leaves GDC unchanged while complete Colli additions still reconcile', async t => {
  const root = await fixture(t); const before = await readFile(path.join(root, 'article-cards/registries/gazzettinodelchianti.it.json'));
  const report = await discover(root, { now: Date.parse('2026-10-03T12:00Z'), log: () => {}, get: async u => {
    if (u.startsWith('https://www.gazzettinodelchianti.it')) return { text: rss('<p>CONTENUTO SPONSORIZZATO</p>').replace('</channel></rss>', '') };
    if (u.startsWith('https://daicollifiorentini.it')) return response([record()]); throw Error('invented offline');
  } });
  assert.equal(report.gdc.status, 'failed'); assert.equal(report.colli.added, 1); assert.deepEqual(await readFile(path.join(root, 'article-cards/registries/gazzettinodelchianti.it.json')), before); await check(root);
});
test('global abort retains a previously complete site and discards an interrupted site', async t => {
  const root = await fixture(t); const controller = new AbortController();
  const report = await discover(root, { signal: controller.signal, now: Date.parse('2026-10-03T12:00Z'), log: () => {}, get: async u => {
    if (u.startsWith('https://www.gazzettinodelchianti.it')) return { text: rss('<p>CONTENUTO SPONSORIZZATO</p>') };
    controller.abort(Error('invented global deadline')); return response([record('quiantella', '/interrupted/', '<p>Informazione promozionale</p>')]);
  } });
  assert.equal(report.gdc.added, 1); assert.equal(report.quiantella.status, 'failed'); assert.deepEqual((await load(root)).sites.quiantella.additions, expectedAdditions('quiantella')); await check(root);
});
test('Firenze discovery bounds its review-only archive without classifying section membership', async () => {
  const link = '<article class="thumb-info"><a href="/invented-editorial/">Editorial</a></article>';
  const good = await collect('firenze', { get: async () => ({ text: link }) }); assert.equal(good.reviewOnly, true); assert.equal(good.records.length, 3);
  await assert.rejects(collect('firenze', { get: async () => ({ text: link.repeat(201) }) }));
});
test('Firenze section archive titles are collected once per card and remain review-only', async t => {
  const card = '<article class="post post-large"><div class="post-content"><h2><a href="/it/articolo/123/invented.html">Editorial title</a></h2><div><a href="/image-link.html">Image</a></div><div class="post-meta"><a href="/read-more.html">Continue</a></div></div></article>';
  const unrelated = '<aside><h2><a href="/sidebar.html">Sidebar</a></h2></aside><a href="/navigation.html">Navigation</a>';
  const urls = [];
  const batch = await collect('firenze', { get: async url => { urls.push(url); return { text: card + unrelated }; } });
  assert.deepEqual(urls, [1, 2, 3].map(page => `https://www.firenzedintorni.it/it/sezione/19/economia-e-lavoro/pag-${page}.html`));
  assert.equal(batch.complete, true); assert.equal(batch.reviewOnly, true);
  assert.deepEqual(batch.records.map(r => r.url), Array(3).fill('/it/articolo/123/invented.html'));
  assert.ok(batch.records.every(r => Number.isNaN(r.published) && r.html === ''));
  await assert.rejects(collect('firenze', { get: async () => ({ text: unrelated }) }), /Unrecognized\/unbounded/);
  await assert.rejects(collect('firenze', { get: async () => ({ text: card.repeat(201) }) }), /Unrecognized\/unbounded/);
  const root = await fixture(t); const before = await readFile(path.join(root, 'article-cards/registries/firenzedintorni.it.json'));
  const report = await discover(root, { log: () => {}, get: async url => {
    if (url.startsWith('https://www.firenzedintorni.it/')) return { text: card };
    throw Error('invented offline');
  } });
  assert.equal(report.firenze.status, 'complete'); assert.equal(report.firenze.added, 0);
  assert.equal(report.firenze.reviewOnly, true); assert.ok(report.firenze.review.length > 0);
  assert.deepEqual(await readFile(path.join(root, 'article-cards/registries/firenzedintorni.it.json')), before);
});

test('overlength candidates do not poison otherwise valid generated registry', async t => {
  const root = await fixture(t); const long = '/' + 'x'.repeat(4096) + '/';
  assert.equal(exactPath('colli', long), null); assert.throws(() => registry('colli', [long]));
  const report = await discover(root, { now: Date.parse('2026-10-02T12:00Z'), log: () => {}, get: async u => { if (u.startsWith('https://daicollifiorentini.it')) return response([record('colli', long), record()]); throw Error('invented offline'); } });
  assert.equal(report.colli.invalidURLs, 1); assert.equal(report.colli.added, 1);
  const emitted = JSON.parse(await readFile(path.join(root, 'article-cards/registries/daicollifiorentini.it.json')));
  assert.ok(emitted.paths.every(p => p.length <= 4096)); assert.deepEqual((await load(root)).sites.colli.additions, expectedAdditions('colli', '/invented-new/'));
});
test('conflicting disclosure records and future or invalid publication dates stay visible', async t => {
  for (const date_gmt of ['2099-01-01T10:00:00', '2026-02-30T00:00:00', '2026-10-03T10:00:00']) await assert.rejects(collect('colli', { get: async () => response([{ ...record(), date_gmt }]), now: Date.parse('2026-10-03T12:00Z') }));
  const root = await fixture(t); const report = await discover(root, { now: Date.parse('2026-10-02T12:00Z'), log: () => {}, get: async u => { if (u.startsWith('https://daicollifiorentini.it')) return response([record(), record('colli', '/invented-new/', '<p>Editorial</p>')]); throw Error('invented offline'); } });
  assert.equal(report.colli.added, 0); assert.equal(report.colli.review[0].reason, 'conflicting-records');
});
test('classifier work is linear and excessive node/depth/work inputs fail open', () => {
  for (const n of [100, 500, 1000]) {
    const html = ('<p>CONTENUTO SPONSORIZZATO</p><p>' + 'editorial '.repeat(75) + '</p>').repeat(n); const metrics = {};
    const start = performance.now(); assert.equal(classify('gdc', html, { budgetMs: 2000, metrics }), 'review');
    assert.ok(!metrics.limited); assert.ok(metrics.operations < metrics.nodes * 5);
    console.log('Linear classifier measurement', JSON.stringify({ n, bytes: Buffer.byteLength(html), elapsedMs: performance.now() - start, ...metrics }));
  }
  for (const options of [{ maxNodes: 2 }, { maxDepth: 2 }, { budgetMs: 0 }]) {
    const metrics = {}; assert.equal(classify('gdc', '<div><p>CONTENUTO SPONSORIZZATO</p></div>', { ...options, metrics }), 'review'); assert.ok(metrics.limited);
  }
});
test('actual classifier worker is cancellable during parsing and recovers after timeout', async t => {
  const pool = new DisclosureClassifier(); t.after(() => pool.close());
  assert.equal((await pool.classify('gdc', '<p>CONTENUTO SPONSORIZZATO</p>')).decision, 'block');
  const heavy = '<p>x</p>'.repeat(200000); const start = performance.now();
  await assert.rejects(pool.classify('gdc', heavy, { signal: AbortSignal.timeout(10) })); assert.ok(performance.now() - start < 2000);
  assert.equal((await pool.classify('gdc', '<p>CONTENUTO SPONSORIZZATO</p>')).decision, 'block');
  pool.timeoutMs = 5; assert.equal((await pool.classify('gdc', heavy)).reason, 'classification-time-limit');
  pool.timeoutMs = 1000; assert.equal((await pool.classify('gdc', '<p>CONTENUTO SPONSORIZZATO</p>')).decision, 'block');
});

// Shape observed on live Gazzettino del Chianti feed items (Nov 2026).
const publisher = 'Il Gazzettino del Chianti e delle colline fiorentine';
const gdcLive = (link = 'https://www.gazzettinodelchianti.it/invented-live/', footer = `<p>L'articolo <a rel="nofollow" href="${link}">Invented &amp; hypothetical</a> proviene da <a rel="nofollow" href="https://www.gazzettinodelchianti.it">${publisher}</a>.</p>`) =>
  '<p>Il negozio immaginario apre domenica con una degustazione.</p><pre style="text-align: right;"><strong>(CONTENUTO SPONSORIZZATO)</strong></pre><p>©RIPRODUZIONE RISERVATA</p><p>&nbsp;</p>\n' + footer;
test('live GDC shape: right-aligned PRE label plus feed footer is a block', async t => {
  assert.equal(classify('gdc', '<p>Text.</p><pre style="text-align: right;"><strong>(CONTENUTO SPONSORIZZATO)</strong></pre><p>©RIPRODUZIONE RISERVATA</p>'), 'block');
  for (const style of ['text-align:center', 'TEXT-ALIGN: Left;', 'text-align: justify']) assert.equal(classify('gdc', `<p style="${style}">CONTENUTO SPONSORIZZATO</p>`), 'block', style);
  for (const style of ['text-align: right; display:none', 'text-align: right; color: white', 'text-align:/**/right', 'text-align: var(--a)', 'text-align: right !important']) assert.equal(classify('gdc', `<p style="${style}">CONTENUTO SPONSORIZZATO</p>`), 'review', style);
  assert.equal(classify('gdc', gdcLive()), 'review', 'footer alone still blocks the terminal rule');
  const root = await fixture(t);
  const report = await discover(root, { now: Date.parse('2026-10-03T12:00Z'), log: () => {}, get: async u => { if (u.startsWith('https://www.gazzettinodelchianti.it')) return { text: rss(gdcLive('https://www.gazzettinodelchianti.it/invented-safe/')) }; throw Error('invented offline'); } });
  assert.equal(report.gdc.status, 'complete'); assert.equal(report.gdc.added, 1); assert.deepEqual((await load(root)).sites.gdc.additions, expectedAdditions('gdc', '/invented-safe/'));
});
test('feed footer is stripped only for the exact trailing self-link shape', () => {
  const link = 'https://www.gazzettinodelchianti.it/a/'; const origin = 'https://www.gazzettinodelchianti.it';
  const body = '<p>CONTENUTO SPONSORIZZATO</p>';
  const ok = `<p>L'articolo <a href="${link}">A</a> proviene da <a href="${origin}">${publisher}</a>.</p>`;
  assert.equal(classify('gdc', body + ok, { link }), 'block');
  assert.equal(classify('gdc', body + ok.replace('>A<', '>A &amp; &#8220;B&#8221;<'), { link }), 'block');
  assert.equal(classify('gdc', body + ok, { link: origin + '/different/' }), 'review');
  for (const footer of [
    ok.replace(link, 'https://evil.invalid/'), ok.replace(publisher, 'Editorial note'),
    ok.replace('proviene da', 'is discussed by'), ok.replace('>A<', '><em>A</em><'),
    ok.replace('>A<', '>A<!-- note --><'), ok.replace('>A<', '><'), ok.replace('>.</p>', '>! More.</p>'),
    ok.replace('href=', 'hidden href='), ok.replace('<p>', '<p class="x">'),
    ok.replace(`href="${origin}"`, `href="${link}"`), ok.replace('>A<', '>' + 'a'.repeat(600) + '<'),
    `<p>Editorial note about <a href="${link}">this wording</a> in the story.</p>`,
    `<p>Solo <a href="${origin}">home</a>.</p>`,
    `<p class="x">L'articolo <a href="${link}">A</a>.</p>`,
    `<p>L'articolo <a href="${link}" style="display:none">A</a>.</p>`,
    `<p>L'articolo <a href="${link}"><img src="x"></a>.</p>`,
    `<div>L'articolo <a href="${link}">A</a>.</div>`,
    `<p>L'articolo <a href="${link}">A</a> ${'lungo '.repeat(120)}</p>`,
  ]) assert.equal(classify('gdc', body + footer, { link }), 'review', footer);
  assert.equal(classify('gdc', body + ok + '<p>Editorial after.</p>', { link }), 'review');
});

test('only the exact GDC JPEG gallery and a truly empty WordPress spacer pass', async t => {
  const worker = new DisclosureClassifier(); t.after(() => worker.close());
  const link = 'https://www.gazzettinodelchianti.it/invented/';
  const rule = '#tdi_3  .td-doubleSlider-2 .td-item1 { background: url(https://www.gazzettinodelchianti.it/wp-content/uploads/2026/12/example-1.jpg) 0 0 no-repeat; }';
  const style = `<style type="text/css">\n${rule}\n${rule.replace('item1', 'item2').replace('.jpg', '.jpeg')}\n</style>`;
  const spacer = '<p class="wp-block-paragraph"></p>';
  const short = gdcLive(link).replace('<p>&nbsp;</p>', spacer);
  for (const html of [short, style + gdcLive(link), style + short]) {
    assert.equal((await worker.classify('gdc', html, { link })).decision, 'block');
  }
  for (const bad of [style.replace('text/css', 'x/css'), style.replace('td-item1', 'td-item1, pre'),
    style.replace('background:', 'display:none; background:'), style.replace('www.', 'cdn.'),
    style.replace('.jpg', '.svg'), style.replace('.jpg', '.jpg?query'), style.replace('.jpg', '\\29.jpg'),
    style.replace('0 0', '/* comment */0 0'), style.replace('</style>', 'pre{opacity:0}</style>'),
    `<style type="text/css">${rule.repeat(33)}</style>`, style + '<script>void 0</script>']) {
    assert.equal((await worker.classify('gdc', bad + short, { link })).reason, 'document-active-content');
  }
  for (const other of [spacer.replace('></p>', '>text</p>'), spacer.replace('class', 'hidden class'),
    spacer.replace('></p>', '><img></p>'), spacer.replace('paragraph', 'paragraph another')]) {
    assert.equal(classify('gdc', short.replace(spacer, other), { link }), 'review');
  }
  assert.equal(classify('colli', style + '<p>Articolo ADV</p>'), 'review');
  assert.equal(classify('quiantella', '<p style="text-align: right;">Informazione promozionale</p>'), 'review');
});

test('GDC compares original records before interpreting the feed attribution', async t => {
  const root = await fixture(t);
  const link = 'https://www.gazzettinodelchianti.it/invented-safe/';
  let page = 0;
  const report = await discover(root, { now: Date.parse('2026-10-03T12:00Z'), log: () => {}, get: async u => {
    if (!u.startsWith('https://www.gazzettinodelchianti.it/')) throw Error('invented offline');
    return { text: rss(gdcLive(link).replace('Invented', 'Title ' + ++page)) };
  } });
  assert.equal(report.gdc.added, 0);
  assert.deepEqual(report.gdc.review, [{ path: '/invented-safe/', reason: 'conflicting-records' }]);
});

test('Colli disclosure must be a separate label in the first Elementor post heading', async t => {
  const worker = new DisclosureClassifier(); t.after(() => worker.close());
  const prefix = '<div data-elementor-type="wp-post" data-elementor-id="123" class="elementor elementor-123" data-elementor-post-type="post">' +
    '<div class="elementor-element elementor-element-ab1234 e-flex e-con-boxed e-con e-parent" data-id="ab1234" data-element_type="container" data-core-v316-plus="true">' +
    '<div class="e-con-inner"><div class="elementor-element elementor-element-cafe123 elementor-widget elementor-widget-text-editor" data-id="cafe123" data-element_type="widget" data-widget_type="text-editor.default">' +
    '<div class="elementor-widget-container">';
  const label = '<span class="Apple-converted-space"><i style="color: #000000;">&nbsp;</i><span style="color: #000000;"><span style="caret-color: #000000;"><i>Contenuto</i></span></span><i style="color: #000000;">&nbsp;Adv.</i></span>';
  const intro = `<h5 style="text-align: center;"><i>Invented opening.</i>${label}</h5>`;
  const html = prefix + intro + '<p>Ordinary article body.</p></div></div></div></div></div>';
  assert.equal((await worker.classify('colli', html)).decision, 'block');
  for (const bad of [intro, '<p>Earlier text.</p>' + html, html.replace('wp-post', 'wp-page'),
    html.replace('e-con-inner', 'e-con-inner hidden'), html.replace('widget-container"', 'widget-container" hidden'),
    html.replace('Contenuto', 'About Contenuto'), html.replace(label, ' Contenuto Adv.'),
    html.replace('Adv.', 'Adv. More text'), html.replace('Adv.', 'Adv'), html.replace('caret-color', 'visibility'),
    html.replace('text-align: center;', 'opacity: 0;'), html.replace('</h5>', ' more</h5>'),
    html.replace('<h5', '<style>h5{display:none}</style><h5'), html + '<iframe></iframe>',
    html + '<img onerror="hide()">', html.replace('<h5', '<blockquote><h5').replace('</h5>', '</h5></blockquote>')]) {
    assert.equal((await worker.classify('colli', bad)).decision, 'review');
  }
  assert.equal(classify('gdc', html), 'review');
  assert.equal(classify('quiantella', html), 'review');
});

test('worker startup has its own deadline and recovers after a cold-start failure', async t => {
  const pool = new DisclosureClassifier({ startupMs: 1 }); t.after(() => pool.close());
  const label = '<p>CONTENUTO SPONSORIZZATO</p>';
  assert.equal((await pool.classify('gdc', label)).reason, 'classification-startup-time-limit');
  pool.startupMs = 10_000;
  assert.equal((await pool.classify('gdc', label)).decision, 'block');
  const ready = pool.worker;
  assert.equal((await pool.classify('gdc', label)).decision, 'block');
  assert.equal(pool.worker, ready);
});

test('HTML served as 200 to a JSON request is named and retried once', async () => {
  let calls = 0; let waits = 0;
  const page = '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body></body></html>';
  const client = httpClient({ fetcher: async () => { calls++; return new Response(page, { headers: { 'content-type': 'text/html; charset=UTF-8' } }); }, wait: async () => { waits++; } });
  await assert.rejects(client('https://example.invalid', { json: true }), /Non-JSON response \(text\/html; charset=UTF-8, title "Just a moment\.\.\."\)/);
  assert.equal(calls, 2); assert.equal(waits, 1);
  calls = 0; assert.equal((await client('https://example.invalid')).text, page); assert.equal(calls, 1);
  calls = 0; let first = true;
  const recovering = httpClient({ fetcher: async () => { calls++; if (first) { first = false; return new Response(page); } return new Response('[]'); }, wait: async () => {} });
  assert.equal((await recovering('https://example.invalid', { json: true })).text, '[]'); assert.equal(calls, 2);
  assert.equal(describeNonJSON('<title>Errore\u0007 "503"</title>', new Headers()), 'Non-JSON response (unknown, title "Errore 503")');
  assert.equal(describeNonJSON('<title><script>x</script></title>', new Headers()), 'Non-JSON response (unknown)');
});

const colliRoot = 'https://daicollifiorentini.it';
const colliNow = Date.parse('2026-10-12T12:00:00Z');
const recent = 'Sun, 11 Oct 2026 10:00:00 GMT';
const earlier = 'Fri, 02 Oct 2026 10:00:00 GMT';
const feed = (...items) => `<rss xmlns:c="http://purl.org/rss/1.0/modules/content/"><channel>${items.join('')}</channel></rss>`;
function feedItem(slug, date = recent, html = '<p>Articolo ADV</p>') {
  const link = `${colliRoot}/${slug}/`;
  const footer = `<p>L'articolo <a href="${link}">Invented &amp; hypothetical</a> proviene da <a href="${colliRoot}">Notizie in Tempo Reale dal Territorio</a>.</p>`;
  return `<item><link>${link}?utm_source=rss&amp;utm_medium=rss&amp;utm_campaign=${slug}</link><pubDate>${date}</pubDate><c:encoded><![CDATA[${html}${footer}]]></c:encoded></item>`;
}
const oldItem = feedItem('invented-older', earlier, '<p>Old article</p>');
const wpHTML = () => new Response('<title>One moment, please...</title>', { headers: { 'content-type': 'text/html; charset=UTF-8' } });
function fallbackScan(root, pages, wp = wpHTML, now = colliNow) {
  const calls = []; const waits = [];
  const get = httpClient({ wait: async ms => waits.push(ms), fetcher: async (url, options) => {
    if (!url.startsWith(colliRoot + '/')) return new Response('', { status: 403 });
    calls.push(url);
    if (url.startsWith(colliRoot + '/wp-json/')) {
      assert.equal(options.headers.Accept, 'application/json');
      return wp(url);
    }
    const page = Number(new URL(url).searchParams.get('paged') || 1);
    return new Response(pages[page - 1], { headers: { 'content-type': 'application/rss+xml' } });
  } });
  return discover(root, { get, now, log: () => {} }).then(({ colli }) => ({ colli, calls, waits }));
}
test('the public Colli feed recovers new posts after HTML, with exact tracking and self-link checks', async t => {
  const root = await fixture(t);
  const first = feed(feedItem('invented-feed'),
    feedItem('invented-wrong-self').replace('href="' + colliRoot + '/invented-wrong-self/', 'href="' + colliRoot + '/another/'),
    feedItem('invented-wrong-publisher').replace('Notizie in Tempo Reale dal Territorio', 'Other'),
    feedItem('invented-hidden', recent, '<p hidden>Articolo ADV</p>'),
    ...Array.from({ length: 6 }, (_, i) => feedItem('ordinary-' + i, recent, '<p>Ordinary article.</p>')));
  const pages = [first, feed(oldItem)];
  const { colli, calls, waits } = await fallbackScan(root, pages);
  assert.equal(colli.status, 'published-only'); assert.equal(colli.added, 1); assert.equal(colli.records, 11);
  assert.match(colli.reason, /Non-JSON response/);
  assert.deepEqual(waits, [5000]);
  assert.equal(calls.length, 4); assert.equal(calls[0], calls[1]);
  assert.deepEqual(calls.slice(2), [colliRoot + '/feed/', colliRoot + '/feed/?paged=2']);
  assert.deepEqual(colli.review.slice(0, 3).map(r => r.reason), ['unverified-feed-attribution', 'unverified-feed-attribution', 'unsupported-disclosure-context']);
  assert.deepEqual((await load(root)).sites.colli.additions, expectedAdditions('colli', '/invented-feed/'));
  await check(root);
  const before = await readFile(path.join(root, 'fucksponsors.txt'));
  assert.equal((await fallbackScan(root, pages)).colli.added, 0);
  assert.deepEqual(await readFile(path.join(root, 'fucksponsors.txt')), before);
  const resumed = await fallbackScan(root, [], () => new Response(JSON.stringify([record('colli', '/invented-resumed/')]), { headers: { 'x-wp-totalpages': '1' } }));
  assert.equal(resumed.calls.length, 1); assert.equal(resumed.colli.status, 'complete'); assert.equal(resumed.colli.added, 1);
  assert.deepEqual((await load(root)).sites.colli.additions, expectedAdditions('colli', '/invented-feed/', '/invented-resumed/'));
  assert.ok(!(await readFile(path.join(root, 'fucksponsors.txt'))).equals(before));
});
test('Colli fallback never publishes a stale, incomplete, duplicate, malformed or out-of-order feed', async t => {
  const root = await fixture(t); const item = feedItem('invented-feed');
  for (const xml of [feed(item), feed(oldItem), feed(item, item, oldItem), feed(oldItem, item), feed(item, oldItem).slice(0, -3),
    feed(item, oldItem).replaceAll('Notizie in Tempo Reale dal Territorio', 'Unknown'),
    feed(item.replace('utm_campaign=invented-feed', 'utm_campaign=unrelated'), oldItem),
    feed(item.replace('utm_source=rss', 'route=something'), oldItem),
    feed(item.replace(colliRoot, 'https://example.invalid'), oldItem),
    feed(item.replace(recent, 'Tue, 13 Oct 2026 10:00:00 GMT'), oldItem)]) {
    const { colli } = await fallbackScan(root, [xml]);
    assert.ok(['failed', 'bounded-gap'].includes(colli.status)); assert.ok(!colli.added);
    assert.deepEqual((await load(root)).sites.colli.additions, expectedAdditions('colli'));
  }
  await check(root);
});
test('no Colli RSS fallback on denied requests, malformed JSON or a failed non-HTML response', async t => {
  const root = await fixture(t);
  for (const reply of [() => new Response('', { status: 403 }), () => new Response('', { status: 429 }),
    () => new Response('[broken JSON'), () => new Response('unrecognized'), () => new Response('unavailable', { status: 503 })]) {
    const { colli, calls } = await fallbackScan(root, [feed(feedItem('invented-feed'), oldItem)], reply);
    assert.equal(colli.status, 'failed');
    assert.ok(!calls.some(url => url.includes('/feed/')));
  }
  assert.deepEqual((await load(root)).sites.colli.additions, expectedAdditions('colli'));
});
test('a refused update preserves all paths and the next ordinary overlap catches a disclosure once', async t => {
  const root = await fixture(t);
  const before = await readFile(path.join(root, 'fucksponsors.txt'));
  const refused = await fallbackScan(root, [], () => new Response('', { status: 403 }));
  assert.equal(refused.calls.length, 1); assert.deepEqual(refused.waits, []);
  assert.deepEqual(refused.colli, { status: 'failed', reason: 'HTTP 403' });
  assert.deepEqual(await readFile(path.join(root, 'fucksponsors.txt')), before);
  const missed = { ...record('colli', '/invented-missed/'), date_gmt: '2026-10-12T10:00:00', modified_gmt: '2026-10-12T10:01:00' };
  const available = () => new Response(JSON.stringify([missed]), { headers: { 'x-wp-totalpages': '1' } });
  const tomorrow = await fallbackScan(root, [], available, colliNow + 86400000);
  assert.equal(tomorrow.colli.status, 'complete'); assert.equal(tomorrow.colli.added, 1);
  const recovered = await readFile(path.join(root, 'fucksponsors.txt'));
  assert.equal((await fallbackScan(root, [], available, colliNow + 2 * 86400000)).colli.added, 0);
  assert.deepEqual(await readFile(path.join(root, 'fucksponsors.txt')), recovered);
  assert.deepEqual((await load(root)).sites.colli.additions, expectedAdditions('colli', '/invented-missed/'));
  await check(root);
});
test('Colli cannot spend the three Firenze requests or mix an incomplete REST page with RSS', async t => {
  const root = await fixture(t); let count = 0; let feeds = 0;
  const report = await discover(root, { now: colliNow, log: () => {}, get: async url => {
    count++;
    const u = new URL(url); const page = Number(u.searchParams.get('page') || u.searchParams.get('paged'));
    if (u.hostname.includes('gazzettino')) {
      const recentItem = rss('<p>News.</p>').match(/<item>.*<\/item>/)[0].replace('Fri, 02 Oct 2026 10:00:00 GMT', recent);
      return { text: page === 3 ? rss('<p>Old.</p>') : feed(recentItem.repeat(10)).replace('xmlns:c=', 'xmlns:content=') };
    }
    if (u.hostname.includes('firenze')) return { text: '<article class="thumb-info"><a href="/news.html">News</a></article>' };
    if (u.pathname === '/feed/') { feeds++; throw Error('budget exceeded'); }
    const site = u.origin === colliRoot ? 'colli' : 'quiantella';
    if (site === 'colli' && page === 4) throw Object.assign(Error('HTML'), { code: 'WP_HTML_RESPONSE' });
    return response([{ ...record(site, '/invented-early/'), modified_gmt: '2026-10-11T12:00:00' }], 4);
  } });
  assert.equal(count, 17); assert.equal(feeds, 0); assert.equal(report.firenze.status, 'complete');
  assert.equal(report.colli.status, 'bounded-gap'); assert.equal(report.colli.added, 0);
  assert.deepEqual((await load(root)).sites.colli.additions, expectedAdditions('colli'));
});
