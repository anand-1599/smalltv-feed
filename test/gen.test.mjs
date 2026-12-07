import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ascii, encodeFeed, parseFeed, quoteFor, selectStories, truncate } from '../gen.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const fixtures = join(root, 'test', 'fixtures');
const day = '2026-12-05';

async function workspace(t) {
  const dir = await mkdtemp(join(root, 'test', 'run-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function run(out, offline = fixtures) {
  return spawnSync(process.execPath, ['gen.mjs', '--offline', offline, '--out', out, '--date', day],
    { cwd: root, encoding: 'utf8' });
}

function rss(items) {
  return `<rss><channel>${items.map(([title, description]) =>
    `<item><title>${title}</title><description>${description}</description>
    <pubDate>Sat, 05 Dec 2026 08:00:00 GMT</pubDate></item>`).join('')}</channel></rss>`;
}

test('extracts RSS and Atom fields, including alternate links and XML entities', async () => {
  const rss = parseFeed(await readFile(join(fixtures, 'tech-1.xml'), 'utf8'));
  assert.equal(rss.publisher, 'Ars Technica');
  assert.equal(rss.entries[0].link, 'https://arstechnica.com/space/demo?a=1&b=2');
  assert.equal(rss.entries[0].date, 'Sat, 05 Dec 2026 09:12:00 GMT');
  assert.match(rss.entries[0].description, /<!\[CDATA\[/);
  assert.doesNotMatch(rss.entries[0].description, /Full article body/);
  const atom = parseFeed(await readFile(join(fixtures, 'tech-2.xml'), 'utf8'));
  assert.equal(atom.entries[0].link, 'https://www.theverge.com/demo?q=a&x=b');
  assert.equal(atom.entries[0].date, '2026-12-05T10:00:00+01:00');
  const standard = parseFeed(await readFile(join(fixtures, 'atom-rfc4287.xml'), 'utf8'));
  assert.equal(standard.entries[0].title, 'Atom-Powered Robots Run Amok');
  assert.equal(standard.entries[0].description, 'Some text.');
  assert.throws(() => parseFeed('<rss><channel>'), /incomplete/);
});

test('folds punctuation and accents to ASCII and truncates on a word boundary', () => {
  assert.equal(ascii('“Crème brûlée” — Straße… Æsir; Łódź.'), '"Creme brulee" - Strasse... AEsir; Lodz.');
  assert.equal(truncate('one two three four', 12), 'one two...');
  assert.equal(truncate('one two three four', 10), 'one two...');
  assert.equal(truncate('supercalifragilistic', 9), 'superc...');
});

test('de-duplicates similar headlines and prefers distinct source domains', () => {
  const story = (key, domain, day) => ({ key, domain, value: { h: key, t: `2026-12-0${day}T08:00:00Z` } });
  const a = story('new telescope launch delayed until next week', 'space.test', 8);
  const b = story('new telescope launch delayed until next week again', 'other.test', 7);
  const c = story('mission control proposes a new landing site', 'space.test', 6);
  const d = story('researchers map a distant star', 'science.test', 5);
  const e = story('developers release a new database', 'dev.test', 4);
  const f = story('chip designers plan to hire', 'chips.test', 3);
  const g = story('automaker expands its plant', 'car.test', 2);
  assert.deepEqual(selectStories([b, f, c, d, g, a, e]), [a, d, e, f, g].map(story => story.value));
  assert.deepEqual(selectStories([b, d, c, a]), [a, c, d].map(story => story.value));
  const bbc = story('US military executes Fort Hood attacker by firing squad', 'BBC', 5);
  const aj = story('US Army executes Nidal Hasan by firing squad at Fort Hood', 'Al Jazeera', 4);
  assert.deepEqual(selectStories([aj, d, bbc]), [d, bbc].map(story => story.value));
  assert.deepEqual(selectStories([d, e]), [d, e].map(story => story.value));
});

test('deduplicates rewritten headlines across outlets and keeps the newest version', () => {
  const pairs = [
    ['US launches audit of H-1B visa, PERM programmes to weed out fraud',
      'US Launches H-1B Visa Audit To Investigate If American Workers Are Sidelined'],
    ['H-1B Redditor with $1.5M must choose between relocating to Amsterdam or India',
      'Amsterdam or India? H-1B Redditor with $1.5M in savings says company in US...'],
    ['Volcanic eruption closes Icelandic roads', 'Researchers discover new coral species in Pacific'],
  ];
  for (const [index, [older, newer]] of pairs.entries()) {
    const first = { key: older, domain: 'first.test', value: { h: older, t: `${day}T08:00:00Z` } };
    const second = { key: newer, domain: 'second.test', value: { h: newer, t: `${day}T09:00:00Z` } };
    assert.deepEqual(selectStories([first, second]), index < 2 ? [second.value] : [second.value, first.value]);
  }
});

test('caps the serialized byte size by dropping the oldest stories round-robin', () => {
  const makeStories = () => Array.from({ length: 5 }, (_, i) => ({
    h: '"'.repeat(78), s: '\\'.repeat(220), src: '"'.repeat(14), t: `2026-12-05T0${5 - i}:00:00Z`,
  }));
  const news = Object.fromEntries(['tech', 'geo', 'eu', 'india'].map(key => [key, makeStories()]));
  const feed = { v: 1, gen: `${day}T10:00:00Z`, news, quote: { q: 'a', who: 'b', series: 'Naruto', d: day } };
  assert.ok(Buffer.byteLength(JSON.stringify(feed)) > 8000);
  const encoded = encodeFeed(feed);
  assert.ok(Buffer.byteLength(encoded) <= 8000);
  const reduced = JSON.parse(encoded).news;
  assert.deepEqual(Object.values(reduced).map(stories => stories.length), [2, 3, 3, 3]);
  for (const category of Object.keys(news)) {
    assert.deepEqual(reduced[category], news[category].slice(0, reduced[category].length));
  }
  assert.equal(news.tech.length, 5);

  const smaller = makeStories().map(story => ({ ...story, s: story.s.slice(0, 190) }));
  const uneven = { tech: smaller.slice(0, 2), geo: smaller, eu: smaller, india: smaller };
  const preserved = JSON.parse(encodeFeed({ ...feed, news: uneven })).news;
  const counts = Object.values(preserved).map(stories => stories.length);
  assert.equal(counts[0], 2);
  assert.ok(Math.min(...counts.slice(1)) >= 2 && Math.max(...counts.slice(1)) - Math.min(...counts.slice(1)) <= 1);
  for (const stories of Object.values(preserved)) assert.deepEqual(stories, smaller.slice(0, stories.length));
});

test('chooses a deterministic UTC quote, alternates series and advances each pool', async () => {
  const quotes = JSON.parse(await readFile(join(root, 'quotes.json'), 'utf8'));
  const pool = series => quotes.filter(quote => quote.series === series);
  for (const series of ['Naruto', 'One Piece']) assert.ok(pool(series).length >= 20);
  assert.ok(quotes.every(({ q, who }) => q.length <= 120 && q && who));
  const quote = date => quoteFor(quotes, new Date(date));
  assert.deepEqual(quote('1970-01-01T00:00:00Z'), quote('1970-01-01T23:59:59Z'));
  assert.equal(quote('1970-01-02').series, 'One Piece');
  assert.equal(quote('1970-01-03').q, pool('Naruto')[1].q);
  assert.equal(quote('1970-01-04').q, pool('One Piece')[1].q);
  assert.equal(quote('1970-02-10').q, pool('Naruto')[20 % pool('Naruto').length].q);
});

test('offline CLI produces compact schema v1 with extractive summaries', async t => {
  const out = join(await workspace(t), 'feed.json');
  const result = run(out);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const raw = await readFile(out, 'utf8');
  const feed = JSON.parse(raw);
  assert.ok(Buffer.byteLength(raw) < 8000);
  assert.match(raw, /^[\x20-\x7e]+$/);
  assert.deepEqual(Object.keys(feed), ['v', 'gen', 'news', 'quote', 'qn']);
  assert.equal(feed.v, 1);
  assert.equal(feed.gen, `${day}T00:00:00Z`);
  assert.equal(feed.quote.d, day);
  assert.equal(feed.qn.d, new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10));
  assert.deepEqual(Object.keys(feed.news), ['tech', 'geo', 'eu', 'india']);
  for (const stories of Object.values(feed.news)) {
    assert.ok(stories.length >= 2 && stories.length <= 5);
    for (const [i, story] of stories.entries()) {
      assert.deepEqual(Object.keys(story), ['h', 's', 'src', 't']);
      assert.ok(story.h.length <= 78 && story.s.length <= 220 && story.src.length <= 14);
      assert.doesNotMatch(story.src, /\.\.\./);
      assert.match(story.t, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
      assert.ok(i === 0 || stories[i - 1].t >= story.t);
    }
  }
  assert.deepEqual(feed.news.tech[0], {
    h: "Cafe's launch - Mars & beyond...", s: 'The reusable craft is ready - at last. Second sentence.',
    src: 'Ars', t: `${day}T09:12:00Z`,
  });
  assert.equal(feed.news.tech.find(story => story.src === 'The Verge').s, 'Makers test a new bus design.');
  assert.deepEqual(feed.news.tech.find(story => story.src === 'Space.com'),
    { h: 'Starship stacks for the next test flight', s: '', src: 'Space.com', t: `${day}T07:40:00Z` });
  assert.deepEqual(feed.news.india, [
    { h: 'Employers review H-1B filing dates', s: '', src: 'The Hindu', t: `${day}T08:55:00Z` },
    { h: 'Students check visa scheduling changes', s: '', src: 'International', t: `${day}T08:50:00Z` },
    { h: 'New report tracks Indian migration patterns', s: '', src: 'Example Post', t: `${day}T08:40:00Z` },
    { h: 'Changes to visa appointments take effect', s: 'Applicants can check appointment status online.',
      src: 'ET', t: `${day}T08:30:00Z` },
  ]);
  assert.ok(feed.news.eu.some(story => story.src === 'EU Comm.'));
  assert.ok(feed.news.geo.some(story => story.src === 'AlJazeera'));
  assert.doesNotMatch(raw, /Universities offer guidance on student visas/);
  assert.doesNotMatch(raw, /Full article body|Cafes launch/);
});

test('uses configured publisher labels and hard-cuts an overlong first word', async t => {
  const dir = await workspace(t);
  const out = join(dir, 'feed.json');
  const items = [
    ['Coastal survey released', 'Business Standard', 'BizStandard'],
    ['Airport adds a runway', 'The Times of India', 'TOI'],
    ['Astronomers track an asteroid', 'Hindustan Times', 'HT'],
    ['Garden opens for spring', 'NDTV', 'NDTV'],
    ['Orchestra announces a tour', 'Extraordinarynews Daily', 'Extraordinaryn'],
  ];
  await writeFile(join(dir, 'india-1.xml'), rss(items.map(([h, publisher]) => [`${h} - ${publisher}`, ''])));
  const result = run(out, dir);
  assert.equal(result.status, 0, result.stderr);
  const { news } = JSON.parse(await readFile(out, 'utf8'));
  assert.deepEqual(news.india.map(({ h, src }) => [h, src]), items.map(([h, , src]) => [h, src]));
});

test('filters configured sources by title or description and applies title-only skips', async t => {
  const dir = await workspace(t);
  const out = join(dir, 'feed.json');
  await Promise.all([
    writeFile(join(dir, 'eu-3.xml'), rss([
      ['MEPs meet on Monday', 'A debate on ai is scheduled.'],
      ['Rail timetable announced', 'Trains will arrive later.'],
    ])),
    writeFile(join(dir, 'eu-4.xml'), rss([
      ['Commission launches a call for proposals', 'Statement by the panel on artificial intelligence.'],
      ['Commission visits a local school', 'Volunteers welcomed the group.'],
      ['remarks by the Commissioner on digital policy', 'The text was published today.'],
      ['Speech about semiconductor funding', 'The audience included local officials.'],
      ['Statement by the president on Horizon', 'It was published online.'],
    ])),
    writeFile(join(dir, 'geo-1.xml'), rss([
      ['Officials meet in LEBANON', 'The meeting lasted two hours.'],
      ['Family follows a fraud trial', 'The jury heard testimony.'],
      ['Greek tax site hacked', 'Investigators are looking into the outage.'],
      ['Film award goes to a newcomer', 'The ceremony took place on Friday.'],
    ])),
    writeFile(join(dir, 'geo-2.xml'), rss([
      ['Officials announce a meeting', 'Talks will focus on TAIWAN.'],
      ['City opens a new stadium', 'Opening day is Saturday.'],
    ])),
    writeFile(join(dir, 'geo-3.xml'), rss([
      ['INFLATION slows in October', 'New figures arrived today.'],
      ['Festival draws crowds', 'The event lasted two days.'],
    ])),
  ]);
  const result = run(out, dir);
  assert.equal(result.status, 0, result.stderr);
  const { news } = JSON.parse(await readFile(out, 'utf8'));
  assert.deepEqual(news.eu.map(({ h }) => h), ['MEPs meet on Monday', 'Commission launches a call for proposals']);
  assert.deepEqual(news.geo.map(({ h }) => h), [
    'Officials meet in LEBANON', 'Officials announce a meeting', 'INFLATION slows in October',
  ]);
});

test('caps a busy source with max and drops stock-tip publishers with skip', async t => {
  const dir = await workspace(t);
  const out = join(dir, 'feed.json');
  const config = JSON.parse(await readFile(join(root, 'sources.json'), 'utf8'));
  assert.ok(config.categories.tech.filter(source => source.max === 1 && source.skip).length >= 2);
  await writeFile(join(dir, 'tech-4.xml'), rss([
    ['Three stocks to buy now - The Motley Fool', ''],
    ['Starship stacks for a test - Space.com', ''],
    ['Tesla opens a new charging site - Electrek', ''],
  ]));
  const result = run(out, dir);
  assert.equal(result.status, 0, result.stderr);
  const { news } = JSON.parse(await readFile(out, 'utf8'));
  assert.deepEqual(news.tech.map(({ h }) => h), ['Starship stacks for a test']);
});

test('leaves link-only and repeated summaries empty while keeping prose with links', async t => {
  const dir = await workspace(t);
  const out = join(dir, 'feed.json');
  const items = [
    ['Coastal survey released', '<ol><li><a href="one">Related update</a></li><li><a href="two">Maps</a></li></ol>', ''],
    ['Airport adds a runway', 'https://example.com/one | https://example.com/two', ''],
    ['Astronomers track an asteroid', 'ASTRONOMERS track an asteroid.', ''],
    ['Garden opens for spring', '', ''],
    ['Orchestra announces a tour', 'Tickets go on sale Friday via <a href="tickets">the box office</a>.',
      'Tickets go on sale Friday via the box office.'],
  ];
  await writeFile(join(dir, 'tech-1.xml'), rss(items));
  const result = run(out, dir);
  assert.equal(result.status, 0, result.stderr);
  const { news } = JSON.parse(await readFile(out, 'utf8'));
  assert.deepEqual(news.tech.map(({ h, s }) => [h, s]), items.map(([h, , s]) => [h, s]));
});

test('emits empty summaries for membership, subscription, and sign-in messages', async t => {
  const dir = await workspace(t);
  const out = join(dir, 'feed.json');
  const items = [
    ['Coastal survey released', 'Scientists shared new findings. MEMBERS ONLY'],
    ['Airport adds a runway', 'Subscribe for access.'],
    ['Astronomers track an asteroid', 'Please sign &lt;b&gt;in&lt;/b&gt; to read.'],
    ['Garden opens for spring', 'Behind a Paywall.'],
    ['Orchestra announces a tour', 'Available to club members.'],
  ];
  await writeFile(join(dir, 'tech-1.xml'), rss(items));
  const result = run(out, dir);
  assert.equal(result.status, 0, result.stderr);
  const { news } = JSON.parse(await readFile(out, 'utf8'));
  assert.deepEqual(news.tech.map(({ h, s, src }) => [h, s, src]), items.map(([h]) => [h, '', 'Ars']));
});

test('skips ad titles from feeds and cached categories', async t => {
  const dir = await workspace(t);
  const out = join(dir, 'feed.json');
  const cached = { h: 'Previous report', s: '', src: 'BBC', t: `${day}T08:00:00Z` };
  await writeFile(out, JSON.stringify({ v: 1, news: { geo: [cached, { ...cached, h: '[AD] Holiday deals' }] } }));
  await writeFile(join(dir, 'tech-1.xml'), rss([
    ['Promoted Content: Holiday deals', ''],
    ['SPONSORED: A new laptop', ''],
    ['An advertorial about phones', ''],
    ['[Ad] Try a new app', ''],
    ['Deals for CLUB MEMBERS', ''],
    ['City library opens', 'The project is sponsored by a local foundation.'],
  ]));
  const result = run(out, dir);
  assert.equal(result.status, 0, result.stderr);
  const { news } = JSON.parse(await readFile(out, 'utf8'));
  assert.deepEqual(news.tech.map(({ h }) => h), ['City library opens']);
  assert.deepEqual(news.geo, [cached]);
});

test('sets fetch headers and timeouts and paces GDELT attempts across categories', async t => {
  const dir = await workspace(t);
  const out = join(dir, 'feed.json');
  const config = JSON.parse(await readFile(join(root, 'sources.json'), 'utf8'));
  const defaultSources = Object.values(config.categories).flat();
  assert.ok(defaultSources.every(source => source.type === 'rss' && !Object.hasOwn(source, 'verify')));
  const rssCount = defaultSources.length;
  const techQuery = '(SpaceX OR Tesla) sourcelang:english';
  const geoQuery = 'Iran (conflict OR sanctions OR oil) sourcelang:english';
  config.categories.tech.push({ type: 'gdelt', query: techQuery, max: 10 });
  config.categories.geo.push({ type: 'gdelt', query: geoQuery, max: 10 });
  await Promise.all([
    copyFile(join(root, 'gen.mjs'), join(dir, 'gen.mjs')),
    copyFile(join(root, 'markets.mjs'), join(dir, 'markets.mjs')),
    writeFile(join(dir, 'markets.json'), '{"symbols":[]}'),
    copyFile(join(root, 'quotes.json'), join(dir, 'quotes.json')),
    writeFile(join(dir, 'sources.json'), JSON.stringify(config)),
  ]);
  const { main } = await import(pathToFileURL(join(dir, 'gen.mjs')).href);
  const signals = new Map();
  const events = [];
  const rssCalls = [];
  const errors = [];
  t.mock.method(console, 'error', (message) => errors.push(message));
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    const controller = new AbortController();
    signals.set(controller.signal, { ms, controller });
    return controller.signal;
  });
  t.mock.method(globalThis, 'setTimeout', (callback, ms) => {
    events.push(ms);
    queueMicrotask(callback);
  });
  let techAttempts = 0, geoAttempts = 0;
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    const parsed = new URL(url);
    const { ms, controller } = signals.get(signal);
    if (parsed.hostname !== 'api.gdeltproject.org') {
      rssCalls.push([url, ms]);
      if (parsed.hostname === 'sifted.eu') {
        throw new TypeError('fetch failed', { cause: new Error('connection closed') });
      }
      return new Response(rss([['Observatory releases an update', 'The report covers missile tracking.']]));
    }
    const query = parsed.searchParams.get('query');
    events.push([query, ms]);
    if (query.startsWith('(SpaceX')) {
      if (++techAttempts === 1) return new Response(null, { status: 429 });
      assert.equal(rssCalls.length, rssCount);
      return Response.json({ articles: [
        { title: 'The rocket launches from Florida', url: 'https://reuters.com/rocket', seendate: '20261205T090000Z' },
        { title: 'Sponsored: Book a space tour', url: 'https://example.com/tour', seendate: '20261205T100000Z' },
      ] });
    }
    if (++geoAttempts === 1) return {
      ok: true,
      async text() {
        controller.abort(new DOMException('Timed out', 'TimeoutError'));
        throw new DOMException('Body aborted', 'AbortError');
      },
    };
    throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND', message: 'host lookup failed' } });
  });

  await main(['--out', out, '--date', day]);
  assert.deepEqual(events, [
    [techQuery, 25000], 6000, [techQuery, 25000], 6000, [geoQuery, 25000], 6000, [geoQuery, 25000],
  ]);
  assert.deepEqual(errors, ['eu: https://sifted.eu/feed/: fetch failed (connection closed)',
    `geo: ${geoQuery}: fetch failed (ENOTFOUND)`]);
  assert.ok(rssCalls.every(([, ms]) => ms === 8000));
  assert.deepEqual(rssCalls.map(([url]) => url).filter(url => url.startsWith('https://news.google.com/')),
    [...['SpaceX+OR+Starship+OR+Tesla+OR+Musk', 'Nvidia+OR+OpenAI+OR+Anthropic+OR+Apple+OR+Microsoft+OR+Google+AI'].map(query =>
      `https://news.google.com/rss/search?q=${query}+when:2d&hl=en-US&gl=US&ceid=US:en`),
     ...['H-1B+India', 'Indian+students+visa', 'Indian+immigration'].map(query =>
      `https://news.google.com/rss/search?q=${query}+when:7d&hl=en-IN&gl=IN&ceid=IN:en`)]);
  for (const { arguments: [, { headers }] } of fetchMock.mock.calls) {
    assert.equal(headers['user-agent'], 'Mozilla/5.0 (compatible; smalltv-feed/0.1)');
  }
  const { news } = JSON.parse(await readFile(out, 'utf8'));
  assert.deepEqual(news.tech.find(({ src }) => src === 'Reuters'), {
    h: 'The rocket launches from Florida', s: '', src: 'Reuters', t: `${day}T09:00:00Z`,
  });
  assert.ok(news.tech.every(({ h }) => !h.startsWith('Sponsored')));
  assert.ok(news.geo.some(({ src }) => src === 'BBC'));
});

test('keeps the previous category when all of its sources fail', async t => {
  const dir = await workspace(t);
  const previous = { h: 'Previous report', s: 'Radio', src: 'Radio', t: '2026-12-04T08:00:00Z' };
  const out = join(dir, 'feed.json');
  await writeFile(out, JSON.stringify({ v: 1, news: { geo: [previous] } }));
  await copyFile(join(fixtures, 'tech-1.xml'), join(dir, 'tech-1.xml'));
  await writeFile(join(dir, 'geo-1.xml'), '<html>Unavailable</html>');
  const result = run(out, dir);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /geo: .*expected RSS or Atom/);
  const { news } = JSON.parse(await readFile(out, 'utf8'));
  assert.deepEqual(news.geo, [previous]);
  assert.equal(news.tech[1].s, '');
  assert.match(news.tech[1].h, /\.\.\.$/);
  assert.deepEqual(news.eu, []);
  assert.deepEqual((await readdir(dir)).sort(), ['feed.json', 'geo-1.xml', 'tech-1.xml']);
});

test('all sources failing leaves the previous file byte-for-byte intact', async t => {
  const dir = await workspace(t);
  const offline = join(dir, 'empty');
  const out = join(dir, 'feed.json');
  await mkdir(offline);
  const previous = ' { "v": 1, "news": {} }\n';
  await writeFile(out, previous);
  const result = run(out, offline);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no usable stories from any source/);
  assert.equal(await readFile(out, 'utf8'), previous);
  assert.deepEqual((await readdir(dir)).sort(), ['empty', 'feed.json']);
});
