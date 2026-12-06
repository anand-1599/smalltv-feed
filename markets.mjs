// Market snapshot for the device: price, previous close and three small price series per symbol.
// The ESP8266 cannot hold a second TLS connection (Yahoo) in its fragmented heap, so this runs here and
// the device reads the result from feed.json (key "mk").
export const POINTS = 12;
const RANGES = { d: ['1d', '5m'], w: ['5d', '30m'], m: ['1mo', '1d'] };
const chartUrl = (symbol, [range, interval]) =>
  `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}`;

// Up to n evenly spaced samples of the non-null closes, oldest to newest, newest always kept.
export function pick(values, n = POINTS) {
  const v = (values ?? []).filter(x => Number.isFinite(x));
  if (v.length < 2) return [];
  if (v.length <= n) return v;
  return Array.from({ length: n }, (_, i) => v[Math.round(i * (v.length - 1) / (n - 1))]);
}

const num = (x, digits) => Number(x.toPrecision(digits));
// Same rule as the old on-device parser: only the ISO code is shown unless it is USD.
const currencyPrefix = code => !code ? '' : code === 'USD' ? '$' : `${code} `;
const plain = text => String(text ?? '').replace(/[^\x20-\x7E]/g, '').trim();

export function parseChart(body) {
  const result = JSON.parse(body)?.chart?.result?.[0];
  const meta = result?.meta;
  if (!Number.isFinite(meta?.regularMarketPrice)) throw new Error('no price in chart response');
  return { meta, closes: result.indicators?.quote?.[0]?.close ?? [] };
}

export async function loadMarkets(symbols, get, previous = [], delayMs = 250) {
  const out = [];
  for (const [index, { s, n }] of symbols.entries()) {
    if (index && delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
    const old = previous.find(entry => entry?.s === s);
    try {
      const day = parseChart(await get(chartUrl(s, RANGES.d)));
      const { meta } = day;
      const prev = [meta.chartPreviousClose, meta.previousClose].find(Number.isFinite);
      const entry = { s, n: plain(n || meta.shortName || meta.longName || s).slice(0, 19),
        u: currencyPrefix(meta.currency), p: num(meta.regularMarketPrice, 7) };
      if (Number.isFinite(prev) && prev !== 0) entry.o = num(prev, 7);
      for (const [key, range] of Object.entries(RANGES)) {
        let closes = key === 'd' ? day.closes : undefined;
        if (!closes) {
          try { closes = parseChart(await get(chartUrl(s, range))).closes; } catch (error) {
            console.error(`markets: ${s} ${range[0]}: ${error.message}`);
          }
        }
        const series = pick(closes).map(x => num(x, 6));
        if (series.length) entry[key] = series;
        else if (old?.[key]) entry[key] = old[key];
      }
      out.push(entry);
    } catch (error) {
      console.error(`markets: ${s}: ${error.message}`);
      if (old) out.push(old); // keep the last good values rather than dropping the symbol
    }
  }
  return out;
}
