import { loadMarkets } from './markets.mjs';
import { open, readFile, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const categories = ['tech', 'geo', 'eu', 'india'];
const maxFeedBytes = 8000; // the device accepts 8192
const summaryMax = 220; // two short sentences, shown auto-scrolling on the device
const adTitle = /promoted content|sponsored|advertorial|\[ad\]|club members/i;
const gdelt = 'https://api.gdeltproject.org/api/v2/doc/doc';
const gdeltDelay = () => new Promise(resolve => setTimeout(resolve, 6000));
const googleNews = 'news.google.com';
const publishers = new Map(Object.entries({
  'arstechnica.com': 'Ars', 'theverge.com': 'The Verge', 'techcrunch.com': 'TechCrunch',
  'hnrss.org': 'Hacker News', 'bbc.co.uk': 'BBC', 'bbc.com': 'BBC', 'bbci.co.uk': 'BBC',
  'aljazeera.com': 'Al Jazeera', 'eu-startups.com': 'EU-Startups', 'sifted.eu': 'Sifted',
  'euractiv.com': 'Euractiv', 'europa.eu': 'European Commission', 'thehindu.com': 'The Hindu',
  'economictimes.indiatimes.com': 'Economic Times', 'reuters.com': 'Reuters', 'apnews.com': 'AP',
}));
const entities = new Map(Object.entries({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', ndash: '–', mdash: '—', hellip: '…',
  copy: '(c)', reg: '(R)', trade: '(TM)', eacute: 'é', Eacute: 'É', aacute: 'á',
  agrave: 'à', ouml: 'ö', uuml: 'ü', ntilde: 'ñ', ccedil: 'ç',
}));
const sentences = new Intl.Segmenter('en', { granularity: 'sentence' });

function decode(text) {
  return text.replace(/&(#x[\da-f]+|#\d+|[a-z][a-z\d]*);/gi, (whole, entity) => {
    if (entity[0] !== '#') return entities.get(entity) ?? whole;
    const hex = entity[1].toLowerCase() === 'x';
    const code = parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

export function ascii(text) {
  return text.replace(/[‘’‚‛]/g, "'").replace(/[“”„‟]/g, '"')
    .replace(/[‐‑‒–—―−]/g, '-').replace(/…/g, '...')
    .replace(/ß/g, 'ss').replace(/æ/g, 'ae').replace(/Æ/g, 'AE')
    .replace(/œ/g, 'oe').replace(/Œ/g, 'OE').replace(/ø/g, 'o').replace(/Ø/g, 'O')
    .replace(/ł/g, 'l').replace(/Ł/g, 'L').replace(/ı/g, 'i')
    .normalize('NFKD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ')
    .replace(/[^\x20-\x7e]/g, '').trim();
}

function xmlText(text) {
  return text.replace(/<!\[CDATA\[([^]*?)\]\]>|([^<]+)|</g,
    (_, cdata, other) => cdata ?? decode(other ?? '<'));
}

function stripHtml(html) {
  return ascii(decode(html.replace(/<!--[^]*?-->/g, '')
    .replace(/<(script|style)\b[^>]*>[^]*?<\/\1\s*>/gi, '')
    .replace(/<\/?(?:p|div|li|br|h[1-6])\b[^>]*>/gi, ' ')
    .replace(/<\/?[a-z][\w:-]*(?:\s+(?:"[^"]*"|'[^']*'|[^'">])*)?\s*\/?>/gi, '')));
}

const plain = text => stripHtml(xmlText(text));

export function truncate(text, limit) {
  if (text.length <= limit) return text;
  const prefix = text.slice(0, limit - 3);
  // An overlong first word has no boundary to cut at.
  return (text[limit - 3] === ' ' ? prefix : prefix.slice(0, prefix.lastIndexOf(' ') + 1) || prefix)
    .trimEnd() + '...';
}

function attribute(tag, name) {
  const match = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
  return match ? decode(match[1] ?? match[2]) : '';
}

export function parseFeed(xml) {
  const stack = [];
  const entries = [];
  let root, publisher = '', item;
  // The token pattern keeps comments, CDATA and quoted attributes opaque to the tag parser.
  const tags = /<!--[^]*?-->|<!\[CDATA\[[^]*?\]\]>|<\?[^]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([\w:.-]+)(?:"[^"]*"|'[^']*'|[^'">])*?>/g;
  for (const match of xml.matchAll(tags)) {
    const [tag, closing, qualified] = match;
    if (!qualified) continue;
    const name = qualified.split(':').at(-1).toLowerCase();
    let node;
    if (closing) {
      node = stack.pop();
      if (node?.name !== name) throw new Error('mismatched feed tags');
    } else {
      if (!stack.length) {
        if (root || !['rss', 'feed'].includes(name)) throw new Error('expected RSS or Atom');
        root = name;
      }
      node = { name, tag, start: match.index + tag.length };
      if (!tag.endsWith('/>')) {
        stack.push(node);
        if ((name === 'item' && stack.at(-2)?.name === 'channel' && stack.length === 3) ||
            (name === 'entry' && root === 'feed' && stack.length === 2)) item = {};
        continue;
      }
    }
    const value = xml.slice(node.start, match.index);
    const parent = stack.at(-1)?.name;
    if (item && ['item', 'entry'].includes(parent) && stack.length === (root === 'rss' ? 3 : 2)) {
      if (name === 'link') {
        const rel = attribute(node.tag, 'rel');
        if (!rel || rel === 'alternate') item.link ||= attribute(node.tag, 'href') || xmlText(value).trim();
      } else if (['title', 'pubdate', 'updated', 'published', 'description', 'summary', 'source'].includes(name)) {
        item[name] ??= value;
        if (name === 'source') item.sourceUrl = attribute(node.tag, 'url');
      }
    } else if (item && ['item', 'entry'].includes(name) && stack.length === (root === 'rss' ? 2 : 1)) {
      entries.push(item);
      item = undefined;
    } else if (name === 'title' && ((parent === 'channel' && stack.length === 2) ||
               (parent === 'feed' && stack.length === 1))) publisher = plain(value);
  }
  if (!root || stack.length) throw new Error('incomplete RSS or Atom feed');
  return { publisher, entries: entries.map(entry => ({
    title: entry.title ?? '', link: entry.link ?? '', date: entry.pubdate || entry.updated || entry.published || '',
    description: entry.description ?? entry.summary ?? '', source: entry.source ?? '', sourceUrl: entry.sourceUrl,
  })) };
}

const iso = date => date.toISOString().replace(/\.\d{3}Z$/, 'Z');
const titleKey = text => text.toLowerCase().replace(/'/g, '').replace(/&/g, ' and ')
  .replace(/[^a-z0-9]+/g, ' ').trim();
const stopwords = new Set('a an and are at by for from if in is of on or out the to with'.split(' '));
const tokens = text => new Set((text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
  .filter(word => !stopwords.has(word)));

function similar(a, b) {
  if (a === b) return true;
  const first = tokens(a);
  const second = tokens(b);
  const shared = [...first].filter(word => second.has(word)).length;
  return shared / Math.min(first.size, second.size) >= 0.6;
}

function host(url, base) {
  try {
    const parsed = new URL(url, base);
    return /^https?:$/.test(parsed.protocol) ? parsed.hostname.replace(/^(?:www\d*|m)\./, '') : '';
  } catch {
    return '';
  }
}

function publisherFor(domain) {
  for (const [site, name] of publishers) {
    if (domain === site || domain.endsWith(`.${site}`)) return name;
  }
  return '';
}

function shortSource(name, srcNames) {
  const label = (srcNames.get(name) ?? name).replace(/ *\.{3,} */g, ' ').trim();
  const prefix = label.slice(0, 14);
  if (label.length <= 14 || label[14] === ' ') return prefix;
  return (prefix.slice(0, prefix.lastIndexOf(' ') + 1) || prefix).trimEnd();
}

function story(entry, url, publisher, isGdelt, match, skip, srcNames) {
  const feedHost = host(url);
  const link = entry.sourceUrl || entry.link;
  const domain = (link && host(link, url)) || (entry.domain && host(`https://${entry.domain}`)) || feedHost;
  const source = plain(entry.source || '');
  const title = plain(entry.title);
  const date = new Date(plain(entry.date).replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/,
    '$1-$2-$3T$4:$5:$6Z'));
  if (!title || adTitle.test(title) || !Number.isFinite(date.getTime()) || skip?.test(title)) return;
  const html = xmlText(entry.description);
  const description = stripHtml(html);
  if (match && !match.test(`${title} ${description}`)) return;
  const google = feedHost === googleNews;
  const suffix = !google ? -1 : source && title.endsWith(` - ${source}`)
    ? title.length - source.length - 3 : title.lastIndexOf(' - ');
  const hasPublisher = suffix > 0;
  const headline = hasPublisher ? title.slice(0, suffix) : title;
  const name = shortSource((hasPublisher ? title.slice(suffix + 3) : '') ||
    publisherFor(isGdelt || google ? domain : feedHost) || source || publisher || domain, srcNames);
  const parts = google || /members only|subscribe|sign in|paywall|club members/i.test(description)
    ? [] : [...sentences.segment(description)].slice(0, 2).map(part => part.segment.trim());
  const first = parts[1] && parts[0].length + 1 + parts[1].length <= summaryMax ? `${parts[0]} ${parts[1]}` : parts[0];
  const key = titleKey(headline);
  const summary = first && titleKey(first) !== key && titleKey(description) !== key &&
      /[a-z0-9]/i.test(stripHtml(html.replace(/<a\b[^>]*>[^]*?<\/a\s*>/gi, ''))
        .replace(/https?:\/\/[^\s|]+/gi, '')) &&
      !(feedHost === 'hnrss.org' && /^Article URL:/i.test(first))
    ? first : '';
  return { key: headline, domain: feedHost === 'hnrss.org' ? name : publisherFor(domain) || domain,
    value: { h: truncate(headline, 78), s: truncate(summary, summaryMax), src: name, t: iso(date) } };
}

export function selectStories(stories) {
  const newest = (a, b) => b.value.t.localeCompare(a.value.t);
  const unique = [], selected = [], deferred = [];
  const domains = new Set();
  for (const story of stories.sort(newest)) {
    if (unique.some(other => similar(story.key, other.key))) continue;
    unique.push(story);
    if (domains.has(story.domain)) {
      deferred.push(story);
      continue;
    }
    selected.push(story);
    domains.add(story.domain);
    if (selected.length === 5) break;
  }
  selected.push(...deferred.slice(0, 5 - selected.length));
  return selected.sort(newest).map(story => story.value);
}

export function quoteFor(quotes, date) {
  const day = Math.floor(date.getTime() / 86_400_000);
  const series = day % 2 === 0 ? 'Naruto' : 'One Piece';
  const pool = quotes.filter(quote => quote.series === series);
  const index = Math.floor(day / 2) % pool.length;
  const { q, who } = pool[(index + pool.length) % pool.length];
  return { q: truncate(ascii(q), 120), who: ascii(who), series, d: iso(date).slice(0, 10) };
}

export function encodeFeed(feed) {
  const news = Object.fromEntries(categories.map(category => [category, [...feed.news[category]]]));
  let json = JSON.stringify({ ...feed, news });
  if (Buffer.byteLength(json) <= maxFeedBytes) return json;
  for (const minimum of [2, 0]) {
    while (categories.some(category => news[category].length > minimum)) {
      for (const category of categories) {
        if (news[category].length <= minimum) continue;
        news[category].pop();
        json = JSON.stringify({ ...feed, news });
        if (Buffer.byteLength(json) <= maxFeedBytes) return json;
      }
    }
  }
  throw new Error(`feed exceeds ${maxFeedBytes} bytes without stories`);
}

async function fetchBody(url, timeout) {
  const signal = AbortSignal.timeout(timeout);
  try {
    const response = await fetch(url, { signal,
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; smalltv-feed/0.1)' } });
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    return await response.text();
  } catch (error) {
    throw signal.aborted ? signal.reason : error;
  }
}

async function loadSource(source, category, index, offline, srcNames) {
  const isGdelt = source.type === 'gdelt';
  if (!isGdelt && source.type !== 'rss') throw new Error(`unknown source type ${source.type}`);
  let url = isGdelt ? `${gdelt}?${new URLSearchParams({ query: source.query, mode: 'ArtList',
    format: 'json', maxrecords: source.max ?? 10, sort: 'DateDesc' })}` : source.url;
  if (host(url) === googleNews) url = url.replace(/([?&]ceid=[^&#]*?)%3a/i, '$1:');
  const match = source.match === undefined ? undefined : new RegExp(source.match, 'i');
  const skip = source.skip === undefined ? undefined : new RegExp(source.skip, 'i');
  let body;
  if (offline) {
    body = await readFile(join(offline, `${category}-${index + 1}.${isGdelt ? 'json' : 'xml'}`), 'utf8');
  } else {
    try {
      body = await fetchBody(url, isGdelt ? 25000 : 8000);
    } catch (error) {
      if (!isGdelt || (error.status !== 429 && error.name !== 'TimeoutError')) throw error;
      await gdeltDelay();
      body = await fetchBody(url, 25000);
    }
  }
  if (!isGdelt) {
    const { entries, publisher } = parseFeed(body);
    const stories = entries.map(entry => story(entry, url, publisher, false, match, skip, srcNames)).filter(Boolean);
    // `max` keeps one busy source (e.g. a Google News search) from crowding out the others.
    return source.max ? stories.sort((a, b) => b.value.t.localeCompare(a.value.t)).slice(0, source.max) : stories;
  }
  const { articles } = JSON.parse(body);
  if (!Array.isArray(articles)) throw new Error('GDELT response has no articles array');
  return articles.filter(article => typeof article?.title === 'string').map(article => story({
    title: article.title, link: article.url || '', date: article.seendate || '',
    description: typeof article.description === 'string' ? article.description : '', domain: article.domain,
  }, url, '', true, match, skip, srcNames)).filter(Boolean);
}

function previousStories(entries, srcNames) {
  if (!Array.isArray(entries)) return [];
  return entries.filter(entry => entry && ['h', 's', 'src', 't'].every(key => typeof entry[key] === 'string') &&
    !adTitle.test(ascii(entry.h)) && Number.isFinite(Date.parse(entry.t))).map(({ h, s, src, t }) => ({
    h: truncate(ascii(h), 78), s: truncate(ascii(s), summaryMax), src: shortSource(ascii(src), srcNames), t: iso(new Date(t)),
  })).sort((a, b) => b.t.localeCompare(a.t)).slice(0, 5);
}

export async function main(args) {
  const options = { out: 'feed.json' };
  for (let i = 0; i < args.length; i += 2) {
    if (!['--out', '--date', '--offline'].includes(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) {
      throw new Error('usage: node gen.mjs [--out feed.json] [--date YYYY-MM-DD] [--offline fixturesDir]');
    }
    options[args[i].slice(2)] = args[i + 1];
  }
  const date = options.date ? new Date(`${options.date}T00:00:00Z`) : new Date();
  if (options.date && (!/^\d{4}-\d{2}-\d{2}$/.test(options.date) ||
      !Number.isFinite(date.getTime()) || iso(date).slice(0, 10) !== options.date)) {
    throw new Error('--date must be a valid YYYY-MM-DD');
  }
  const [config, quotes] = await Promise.all(['sources.json', 'quotes.json'].map(async file =>
    JSON.parse(await readFile(new URL(file, import.meta.url), 'utf8'))));
  const srcNames = new Map(Object.entries(config.srcNames ?? {}));
  let gdeltQueue;
  const results = await Promise.all(categories.map(async category => {
    const sources = config.categories[category] ?? [];
    const stories = await Promise.all(sources.map((source, index) => {
      const load = async () => {
        try {
          return await loadSource(source, category, index, options.offline, srcNames);
        } catch (error) {
          const cause = error.cause?.code || error.cause?.message;
          console.error(`${category}: ${source.url ?? source.query}: ${error.message}${cause ? ` (${cause})` : ''}`);
          return [];
        }
      };
      if (options.offline || source.type !== 'gdelt') return load();
      gdeltQueue = gdeltQueue ? gdeltQueue.then(gdeltDelay).then(load) : load();
      return gdeltQueue;
    }));
    return selectStories(stories.flat());
  }));
  if (!results.some(stories => stories.length)) throw new Error('no usable stories from any source');

  let previous;
  if (results.some(stories => !stories.length)) {
    try {
      previous = JSON.parse(await readFile(options.out, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') console.error(`previous feed: ${error.message}`);
    }
  }
  const news = Object.fromEntries(categories.map((category, index) => [category, results[index].length
    ? results[index] : previousStories(previous?.v === 1 ? previous.news?.[category] : undefined, srcNames)]));
  // Market snapshot. Offline runs read markets.json from the fixtures folder instead of Yahoo.
  let mk = [];
  try {
    const symbols = JSON.parse(await readFile(new URL('markets.json', import.meta.url), 'utf8')).symbols ?? [];
    if (options.offline) {
      mk = JSON.parse(await readFile(join(options.offline, 'markets.json'), 'utf8').catch(() => '[]'));
    } else {
      if (!previous) previous = await readFile(options.out, 'utf8').then(JSON.parse, () => undefined);
      const get = async url => (await fetchBody(url, 15000));
      mk = await loadMarkets(symbols, get, Array.isArray(previous?.mk) ? previous.mk : []);
    }
  } catch (error) {
    console.error(`markets: ${error.message}`);
  }
  const json = encodeFeed({ v: 1, gen: iso(date), news, ...(mk.length ? { mk } : {}), quote: quoteFor(quotes, date), qn: quoteFor(quotes, new Date(date.getTime() + 86_400_000)) });  // qn: tomorrow's quote, so the device can roll over at UTC midnight even when the schedule runs late
  const temp = join(dirname(options.out), `.${basename(options.out)}.${crypto.randomUUID()}.tmp`);
  const file = await open(temp, 'wx');
  try {
    try {
      await file.writeFile(json);
    } finally {
      await file.close();
    }
    await rename(temp, options.out);
  } finally {
    await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
