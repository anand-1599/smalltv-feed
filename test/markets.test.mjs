import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadMarkets, parseChart, pick } from '../markets.mjs';

const chart = (price, closes, extra = {}) => JSON.stringify({ chart: { result: [{
  meta: { regularMarketPrice: price, chartPreviousClose: 100, currency: 'USD', shortName: 'Acme Corp', ...extra },
  indicators: { quote: [{ close: closes }] } }] } });

test('pick keeps the newest close, skips nulls and downsamples evenly', () => {
  assert.deepEqual(pick([1, null, 2, 3]), [1, 2, 3]);
  assert.deepEqual(pick([5]), []);
  const many = Array.from({ length: 100 }, (_, i) => i + 1);
  const picked = pick(many);
  assert.equal(picked.length, 12);
  assert.equal(picked[0], 1);
  assert.equal(picked.at(-1), 100);
});

test('parseChart rejects a response without a price', () => {
  assert.throws(() => parseChart('{"chart":{"result":null}}'), /no price/);
});

test('loadMarkets builds compact entries and keeps the previous entry when a symbol fails', async t => {
  t.mock.method(console, 'error', () => {});
  const calls = [];
  const get = async url => {
    calls.push(url);
    if (url.includes('/BAD?')) throw new Error('HTTP 429');
    if (url.includes('range=1mo')) throw new Error('HTTP 500'); // month series falls back to the previous one
    return chart(110.123456789, [100, 101, null, 105, 110.123456789]);
  };
  const previous = [{ s: 'BAD', n: 'BAD', p: 1 }, { s: 'ACME', p: 1, m: [1, 2, 3] }];
  const out = await loadMarkets([{ s: 'ACME' }, { s: 'BAD' }], get, previous, 0);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { s: 'ACME', n: 'Acme Corp', u: '$', p: 110.1235, o: 100,
    d: [100, 101, 105, 110.123], w: [100, 101, 105, 110.123], m: [1, 2, 3] });
  assert.deepEqual(out[1], previous[0]);
});
