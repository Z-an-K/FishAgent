import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSourcingCandidates,
  parse1688Offers,
  parsePddOffers,
  parseXianyuListings,
  type ExternalCommandRunner,
  PddShoppingMcpSource,
  XianyuCliDemandSource,
} from '../src/sourcing-external.js';
import { SourcingService } from '../src/sourcing.js';

test('parses xianyu-cli demand rows with demand metrics and yuan prices', () => {
  const rows = parseXianyuListings({ items: [{ id: 'item-1', title: '不锈钢操作台', price: 199, wants: 33, views: 412, collected: 12, sales: 4, url: 'https://www.goofish.com/item?id=item-1' }] }, '2026-12-22T00:00:00.000Z');
  assert.equal(rows[0]?.provider, 'xianyu');
  assert.equal(rows[0]?.itemId, 'item-1');
  assert.equal(rows[0]?.title, '不锈钢操作台');
  assert.equal(rows[0]?.priceMinor, 19900);
  assert.equal(rows[0]?.wantCount, 33);
  assert.equal(rows[0]?.browseCount, 412);
  assert.equal(rows[0]?.collectCount, 12);
  assert.equal(rows[0]?.soldCount, 4);
  assert.equal(rows[0]?.url, 'https://www.goofish.com/item?id=item-1');
  assert.equal(rows[0]?.observedAt, '2026-12-22T00:00:00.000Z');
  assert.equal(rows[0]?.source, 'xianyu-cli');
  assert.equal(typeof rows[0]?.sourcePayloadDigest, 'string');
});

test('normalizes 1688 SKU-oriented offer fields', () => {
  const rows = parse1688Offers({ items: [{ offerId: '1688-1', title: '不锈钢操作台 厂家直供', price_min: 89.5, shipping_fee: 12, moq: 1, stock: 100, offer_url: 'https://detail.1688.com/offer/1688-1.html' }] });
  assert.equal(rows[0]?.provider, '1688');
  assert.equal(rows[0]?.externalId, '1688-1');
  assert.equal(rows[0]?.priceMinor, 8950);
  assert.equal(rows[0]?.shippingMinor, 1200);
  assert.equal(rows[0]?.moq, 1);
  assert.equal(rows[0]?.stock, 100);
});

test('normalizes official PDD shopping MCP fields', () => {
  const rows = parsePddOffers({ items: [{ item_id: 'pdd-1', title: '不锈钢操作台', price: 109.9, sales: 12000, item_url: 'https://mobile.yangkeduo.com/goods2.html?goods_id=pdd-1' }] });
  assert.equal(rows[0]?.provider, 'pdd');
  assert.equal(rows[0]?.externalId, 'pdd-1');
  assert.equal(rows[0]?.priceMinor, 10990);
  assert.equal(rows[0]?.url, 'https://mobile.yangkeduo.com/goods2.html?goods_id=pdd-1');
});

test('PDD MCP adapter uses the stdio initialize and tools/call protocol', async () => {
  let input = '';
  const runner: ExternalCommandRunner = {
    async run(_command, _args, _timeoutMs, stdin) {
      input = stdin ?? '';
      return { stdout: [
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05' } }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: JSON.stringify({ items: [{ item_id: 'pdd-mcp-1', title: '玻璃置物架', price: 19.9 }] }) }] } }),
      ].join('\n'), stderr: '', exitCode: 0 };
    },
  };
  const rows = await new PddShoppingMcpSource({ command: 'shopping-mcp', args: [], timeoutMs: 1000 }, runner).search('玻璃', 3);
  assert.equal(rows[0]?.externalId, 'pdd-mcp-1');
  assert.match(input, /"method":"initialize"/u);
  assert.match(input, /"method":"tools\/call"/u);
  assert.match(input, /"name":"search_products"/u);
});

test('candidate ranking keeps evidence and marks missing data instead of inventing profit', () => {
  const demand = parseXianyuListings({ items: [{ id: 'item-1', title: '不锈钢操作台', price: 199, wants: 33 }] });
  const offers = parse1688Offers({ items: [{ offerId: '1688-1', title: '不锈钢操作台 厂家直供', price_min: 89.5, shipping_fee: 12 }] });
  const [candidate] = buildSourcingCandidates(demand, offers);
  assert.equal(candidate?.estimatedProfitMinor, 9750);
  assert.equal(candidate?.status, 'review');
  assert.equal(candidate?.riskFlags.includes('SUPPLIER_STOCK_UNKNOWN'), true);

  const unknown = buildSourcingCandidates(demand, parse1688Offers({ items: [{ offerId: '1688-2', title: '不锈钢操作台' }] }))[0];
  assert.equal(unknown?.status, 'insufficient_data');
  assert.equal(unknown?.estimatedProfitMinor, undefined);
});

test('xianyu CLI adapter passes bounded read-only arguments and parses JSON', async () => {
  const calls: Array<{ command: string; args: string[]; timeoutMs: number }> = [];
  const runner: ExternalCommandRunner = {
    async run(command, args, timeoutMs) {
      calls.push({ command, args, timeoutMs });
      return { stdout: JSON.stringify({ items: [{ id: 'item-2', title: '玻璃置物架', price: 49, wants: 7 }] }), stderr: '', exitCode: 0 };
    },
  };
  const rows = await new XianyuCliDemandSource({ command: 'xianyu', args: ['--profile', 'seller'], timeoutMs: 2_000 }, runner).search('玻璃', 5);
  assert.equal(rows[0]?.itemId, 'item-2');
  assert.deepEqual(calls, [{ command: 'xianyu', args: ['--profile', 'seller', 'search', '玻璃', '--limit', '5', '--format', 'json'], timeoutMs: 2_000 }]);
});

test('sourcing preview reports provider status and never fabricates unconfigured sources', async () => {
  const preview = await new SourcingService({
    xianyu: { command: undefined, args: [], timeoutMs: 1000 },
    supplier1688: { command: undefined, args: [], timeoutMs: 1000 },
    supplierPdd: { command: undefined, args: [], timeoutMs: 1000 },
  }).preview({ keyword: '玻璃置物架', limit: 5 });
  assert.equal(preview.demand.length, 0);
  assert.equal(preview.suppliers.length, 0);
  assert.equal(preview.sources.xianyu.status, 'not_configured');
  assert.equal(preview.sources['1688'].status, 'not_configured');
  assert.equal(preview.sources.pdd.status, 'not_configured');
});
