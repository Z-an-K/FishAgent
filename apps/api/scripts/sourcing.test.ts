import assert from 'node:assert/strict';
import test from 'node:test';
import { request } from 'node:http';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import {
  buildSourcingCandidates,
  parse1688Offers,
  parsePddOffers,
  parseXianyuListings,
  type ExternalCommandRunner,
  SpawnExternalCommandRunner,
  type PddMcpToolCaller,
  PddShoppingMcpSource,
  SdkPddMcpToolCaller,
  XianyuCliDemandSource,
} from '../src/sourcing-external.js';
import { SourcingService } from '../src/sourcing.js';
import { SourcingCandidateService } from '../src/sourcing-candidates.js';
import { ServiceError } from '../src/services.js';
import { PostgresStore } from '../src/store-postgres.js';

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

test('normalizes the 1688 CLI search envelope with offers and nested price', () => {
  const rows = parse1688Offers({ offers: [{ offerId: '1688-search-1', title: '玻璃置物架', price: { min: 12.5 }, url: 'https://detail.1688.com/offer/1688-search-1.html' }] });
  assert.equal(rows[0]?.externalId, '1688-search-1');
  assert.equal(rows[0]?.priceMinor, 1250);
  assert.equal(rows[0]?.url, 'https://detail.1688.com/offer/1688-search-1.html');
});

test('normalizes nested supplier result arrays without accepting an unrelated empty top-level array', () => {
  const nested = parse1688Offers({ data: { offers: [{ offerId: '1688-nested', title: '玻璃置物架', price_min: 12.5 }] } });
  assert.equal(nested[0]?.externalId, '1688-nested');
  assert.deepEqual(parse1688Offers({ items: [] }), []);
  const fallback = parse1688Offers({ items: [], data: { offers: [{ offerId: '1688-fallback', title: '玻璃置物架', price_min: 12.5 }] } });
  assert.equal(fallback[0]?.externalId, '1688-fallback');
});

test('normalizes official PDD shopping MCP fields', () => {
  const rows = parsePddOffers({ items: [{ item_id: 'pdd-1', title: '不锈钢操作台', price: 109.9, sales: 12000, item_url: 'https://mobile.yangkeduo.com/goods2.html?goods_id=pdd-1' }] });
  assert.equal(rows[0]?.provider, 'pdd');
  assert.equal(rows[0]?.externalId, 'pdd-1');
  assert.equal(rows[0]?.priceMinor, 10990);
  assert.equal(rows[0]?.url, 'https://mobile.yangkeduo.com/goods2.html?goods_id=pdd-1');
});

test('PDD MCP adapter calls the selected read-only tool with normalized arguments', async () => {
  let call: Parameters<PddMcpToolCaller['call']>[0] | undefined;
  const caller: PddMcpToolCaller = {
    async call(input) {
      call = input;
      return { content: [{ type: 'text', text: JSON.stringify({ mode: 'live', items: [{ item_id: 'pdd-mcp-1', title: '玻璃置物架', price: 19.9 }] }) }] };
    },
  };
  const rows = await new PddShoppingMcpSource({ command: 'shopping-mcp', args: [], timeoutMs: 1000 }, caller).search('玻璃', 3);
  assert.equal(rows[0]?.externalId, 'pdd-mcp-1');
  assert.deepEqual(call, { command: 'shopping-mcp', args: [], timeoutMs: 1000, toolName: 'search_products', toolArguments: { platform: 'pdd', keyword: '玻璃', page: 1, page_size: 10 } });
});

test('PDD MCP adapter caches repeated queries and deduplicates concurrent calls', async () => {
  let calls = 0;
  let resolveCall: (() => void) | undefined;
  const caller: PddMcpToolCaller = {
    async call() {
      calls += 1;
      await new Promise<void>(resolve => { resolveCall = resolve; });
      return { content: [{ type: 'text', text: JSON.stringify({ mode: 'live', items: [{ item_id: 'pdd-cache-1', title: '玻璃置物架', price: 19.9 }] }) }] };
    },
  };
  const source = new PddShoppingMcpSource({ command: 'shopping-mcp', args: [], timeoutMs: 1000 }, caller, { cacheTtlMs: 60_000, minIntervalMs: 0 });
  const first = source.search('玻璃', 3);
  const second = source.search('玻璃', 3);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  resolveCall?.();
  const [firstRows, secondRows] = await Promise.all([first, second]);
  assert.equal(firstRows[0]?.externalId, 'pdd-cache-1');
  assert.equal(secondRows[0]?.externalId, 'pdd-cache-1');
  firstRows[0]!.title = 'caller mutation';
  const cached = await source.search('玻璃', 3);
  assert.equal(calls, 1);
  assert.equal(cached[0]?.title, '玻璃置物架');
});

test('PDD MCP adapter spaces distinct requests according to the provider interval', async () => {
  let now = 1_000;
  const waits: number[] = [];
  const caller: PddMcpToolCaller = { async call() { return { content: [{ type: 'text', text: JSON.stringify({ mode: 'live', items: [{ item_id: `pdd-${now}`, title: '玻璃置物架', price: 19.9 }] }) }] }; } };
  const source = new PddShoppingMcpSource({ command: 'shopping-mcp', args: [], timeoutMs: 1000 }, caller, { cacheTtlMs: 0, minIntervalMs: 3_000, now: () => now, sleep: async ms => { waits.push(ms); now += ms; } });
  await source.search('玻璃', 3);
  await source.search('置物架', 3);
  assert.deepEqual(waits, [3_000]);
});

test('PDD MCP adapter bounds and prunes its query cache', async () => {
  let calls = 0;
  let now = 1_000;
  const caller: PddMcpToolCaller = { async call() { calls += 1; return { content: [{ type: 'text', text: JSON.stringify({ mode: 'live', items: [{ item_id: `pdd-cache-${calls}`, title: '玻璃置物架', price: 19.9 }] }) }] }; } };
  const source = new PddShoppingMcpSource({ command: 'shopping-mcp', args: [], timeoutMs: 1000 }, caller, { cacheTtlMs: 100, maxCacheEntries: 2, minIntervalMs: 0, now: () => now });
  await source.search('a', 3);
  now += 1;
  await source.search('b', 3);
  now += 1;
  await source.search('c', 3);
  now += 1;
  await source.search('a', 3);
  assert.equal(calls, 4);
  now += 200;
  await source.search('b', 3);
  assert.equal(calls, 5);
});

test('PDD MCP tool errors remain provider failures instead of empty successful searches', async () => {
  const caller: PddMcpToolCaller = { async call() { return { isError: true, content: [{ type: 'text', text: 'permission denied' }] }; } };
  await assert.rejects(() => new PddShoppingMcpSource({ command: 'shopping-mcp', args: [], timeoutMs: 1000 }, caller).search('玻璃', 3), /PDD shopping MCP tool call returned an error/u);
});

test('PDD mock mode and unstructured CLI errors cannot become live supplier quotes', async () => {
  const mockCaller: PddMcpToolCaller = { async call() { return { content: [{ type: 'text', text: JSON.stringify({ mode: 'mock', items: [{ item_id: 'fake', title: '测试商品', price: 0 }] }) }] }; } };
  await assert.rejects(() => new PddShoppingMcpSource({ command: 'shopping-mcp', args: [], timeoutMs: 1000 }, mockCaller).search('玻璃', 3), /returning mock data/u);
  assert.throws(() => parseXianyuListings({ error: 'login required' }), /items array/u);
  assert.throws(() => parse1688Offers({ error: 'unexpected response' }), /items or offers array/u);
});

test('official MCP SDK completes sequential initialize and tools/call over stdio', async () => {
  const server = String.raw`let buffer = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', chunk => { buffer += chunk; let index; while ((index = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, index); buffer = buffer.slice(index + 1); if (!line) continue; const message = JSON.parse(line); if (message.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1.0.0' } } }) + '\n'); else if (message.method === 'tools/call') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify({ items: [{ item_id: 'pdd-stdio-1', title: '玻璃置物架', price: 19.9 }] }) }] } }) + '\n'); } });`;
  const rows = await new PddShoppingMcpSource({ command: process.execPath, args: ['-e', server], timeoutMs: 3000 }, new SdkPddMcpToolCaller()).search('玻璃', 3);
  assert.equal(rows[0]?.externalId, 'pdd-stdio-1');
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

  const unpricedFreight = parse1688Offers({ items: [{ offerId: '1688-freight', title: '不锈钢操作台', price_min: 89.5, shipping_fee: '面议' }] });
  const freightReview = buildSourcingCandidates(demand, unpricedFreight)[0];
  assert.equal(freightReview?.estimatedProfitMinor, undefined);
  assert.equal(freightReview?.riskFlags.includes('SUPPLIER_SHIPPING_UNKNOWN'), true);
  assert.equal(candidate?.selectionReasons.includes('WANT_COUNT_SIGNAL'), true);
  assert.equal(candidate?.riskFlags.includes('PLATFORM_AND_AFTERSALES_COSTS_EXCLUDED'), true);
});

test('candidate rank prioritizes Xianyu demand signals and exposes selection cues', () => {
  const demand = parseXianyuListings({ items: [
    { id: 'low-demand', title: '不锈钢操作台', price: 399, wants: 0 },
    { id: 'high-demand', title: '不锈钢操作台', description: '商用批发采购，餐饮后厨采购', price: 199, wants: 50, collected: 12, sales: 4 },
  ] });
  const offers = parse1688Offers({ items: [{ offerId: 'matching-offer', title: '不锈钢操作台 厂家直供', price_min: 89.5, shipping_fee: 12 }] });
  const candidates = buildSourcingCandidates(demand, offers);
  assert.equal(candidates[0]?.demand.itemId, 'high-demand');
  assert.ok((candidates[0]?.demandSignalScore ?? 0) > (candidates[1]?.demandSignalScore ?? 0));
  assert.ok(candidates[0]?.selectionReasons.includes('WANT_COUNT_SIGNAL'));
  assert.ok(candidates[0]?.selectionReasons.includes('BULK_PURCHASE_INTENT'));
});

test('Chinese title matching tolerates segmentation whitespace without authorizing writes', () => {
  const demand = parseXianyuListings({ items: [{ id: 'item-cn', title: '不锈钢操作台', price: 199 }] });
  const offer = parse1688Offers({ items: [{ offerId: 'offer-cn', title: '不锈钢 操作台 厂家直供', price_min: 89.5, shipping_fee: 12 }] });
  const candidate = buildSourcingCandidates(demand, offer)[0];
  assert.ok(candidate);
  assert.ok(candidate.matchScore >= 0.25);
  assert.equal(candidate.status, 'review');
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

test('external command runner preserves argument boundaries and filters application secrets', async () => {
  const previousSecret = process.env.FISHAGENT_SOURCING_TEST_SECRET;
  process.env.FISHAGENT_SOURCING_TEST_SECRET = 'must-not-inherit';
  try {
    const argument = '玻璃架;write-a-file';
    const result = await new SpawnExternalCommandRunner().run(process.execPath, ['-e', 'process.stdout.write(JSON.stringify({ args: process.argv.slice(1), secret: process.env.FISHAGENT_SOURCING_TEST_SECRET ?? null }))', argument], 5_000);
    const output = JSON.parse(result.stdout) as { args: string[]; secret: string | null };
    assert.deepEqual(output.args, [argument]);
    assert.equal(output.secret, null);
  } finally {
    if (previousSecret === undefined) delete process.env.FISHAGENT_SOURCING_TEST_SECRET;
    else process.env.FISHAGENT_SOURCING_TEST_SECRET = previousSecret;
  }
});

test('PDD environment configuration accepts only the documented credential namespace', () => {
  const config = loadConfig({ SUPPLIER_PDD_MCP_ENV: JSON.stringify({ PDD_CLIENT_ID: 'client', PDD_CLIENT_SECRET: 'secret', PDD_PID: 'pid', PATH: 'unsafe', NODE_OPTIONS: '--inspect' }) });
  assert.deepEqual(config.sourcing?.supplierPdd.env, { PDD_CLIENT_ID: 'client', PDD_CLIENT_SECRET: 'secret', PDD_PID: 'pid' });
});

test('external command runner preserves UTF-8 characters split across stdout chunks', async () => {
  const script = `const value = Buffer.from(JSON.stringify({ title: '玻璃置物架' })); process.stdout.write(value.subarray(0, 11)); setTimeout(() => process.stdout.write(value.subarray(11)), 10);`;
  const result = await new SpawnExternalCommandRunner().run(process.execPath, ['-e', script], 5_000);
  assert.deepEqual(JSON.parse(result.stdout), { title: '玻璃置物架' });
});

test('external command runner enforces output limits in bytes', async () => {
  await assert.rejects(
    () => new SpawnExternalCommandRunner().run(process.execPath, ['-e', `process.stdout.write(Buffer.alloc((2 * 1024 * 1024) + 1, 0))`], 5_000),
    (error: unknown) => error instanceof Error && error.message.includes('output exceeded the limit'),
  );
});

test('external command runner escalates and waits for timed-out children to close', async () => {
  await assert.rejects(
    () => new SpawnExternalCommandRunner().run(process.execPath, ['-e', `process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);`], 100),
    (error: unknown) => error instanceof Error && error.message.includes('timed out'),
  );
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

test('sourcing candidates persist account-scoped snapshots and enforce review CAS', async () => {
  const runtime = createApp(loadConfig({ HOST: '127.0.0.1', PORT: '0', DATABASE_URL: '', REDIS_URL: '', ALLOW_IN_MEMORY: 'true', COOKIE_SECURE: 'false', XIANYU_QR_MODE: 'stub', AGENT_RUNTIME: 'in-process' }));
  await runtime.listen();
  try {
    const bootstrap = await requestJson('http://127.0.0.1:' + (runtime.server.address() as { port: number }).port + '/api/v1/auth/bootstrap', { method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': 'candidate-bootstrap' }, body: JSON.stringify({ email: 'candidate@example.com', password: 'password-123', displayName: 'Candidate' }) });
    const adminId = String(bootstrap.body.data.profile.id);
    const account = await runtime.accounts.create({ adminId, platform: 'xianyu', sellerRef: 'candidate-seller', requestId: 'candidate-account', traceId: 'candidate-account' });
    const candidateService = new SourcingCandidateService(runtime.store, new SourcingService({ xianyu: { command: undefined, args: [], timeoutMs: 1000 }, supplier1688: { command: undefined, args: [], timeoutMs: 1000 }, supplierPdd: { command: undefined, args: [], timeoutMs: 1000 } }));
    const demand = parseXianyuListings({ items: [{ id: 'demand-1', title: '玻璃置物架', price: 199 }] })[0]!;
    const offer = parse1688Offers({ items: [{ offerId: 'offer-1', title: '玻璃置物架 厂家直供', price_min: 89.5, shipping_fee: 12 }] })[0]!;
    const [saved] = await runtime.store.upsertSourcingCandidates({ adminId, accountId: account.id, keyword: '玻璃置物架', candidates: [{ demand, offer, matchScore: 0.8, demandSignalScore: 73, selectionReasons: ['WANT_COUNT_SIGNAL'], estimatedProfitMinor: 9750, estimatedMargin: 0.49, riskFlags: [], sourceIdentity: 'demand-1:1688:offer-1' }] });
    assert.ok(saved);
    const listed = await candidateService.list({ adminId, accountId: account.id });
    assert.equal(listed.total, 1);
    assert.equal(listed.items[0]?.demandSignalScore, 73);
    assert.deepEqual(listed.items[0]?.selectionReasons, ['WANT_COUNT_SIGNAL']);
    await assert.rejects(() => candidateService.reject({ adminId, candidateId: saved!.id, expectedVersion: 99 }), /VERSION_CONFLICT/u);
    const rejected = await candidateService.reject({ adminId, candidateId: saved!.id, expectedVersion: saved!.version });
    assert.equal(rejected.workflowStatus, 'rejected');
    await assert.rejects(() => runtime.store.listSourcingCandidates(adminId, { accountId: '00000000-0000-4000-8000-000000000000' }), /ACCOUNT_SCOPE_FORBIDDEN/u);
  } finally {
    await runtime.close();
  }
});

test('candidate draft gate rejects unknown and non-positive gross spread', async () => {
  const runtime = createApp(loadConfig({ HOST: '127.0.0.1', PORT: '0', DATABASE_URL: '', REDIS_URL: '', ALLOW_IN_MEMORY: 'true', COOKIE_SECURE: 'false', XIANYU_QR_MODE: 'stub', AGENT_RUNTIME: 'in-process' }));
  await runtime.listen();
  try {
    const response = await requestJson('http://127.0.0.1:' + (runtime.server.address() as { port: number }).port + '/api/v1/auth/bootstrap', { method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': 'candidate-profit-bootstrap' }, body: JSON.stringify({ email: 'candidate-profit@example.com', password: 'password-123', displayName: 'Candidate Profit' }) });
    const adminId = String(response.body.data.profile.id);
    const account = await runtime.accounts.create({ adminId, platform: 'xianyu', sellerRef: 'candidate-profit-seller', requestId: 'candidate-profit-account', traceId: 'candidate-profit-account' });
    const demand = parseXianyuListings({ items: [{ id: 'unknown-profit', title: '玻璃置物架', price: 99 }] })[0]!;
    const offer = parse1688Offers({ items: [{ offerId: 'unknown-offer', title: '玻璃置物架' }] })[0]!;
    const candidates = await runtime.store.upsertSourcingCandidates({ adminId, accountId: account.id, keyword: '玻璃置物架', candidates: [
      { demand, offer, matchScore: 1, estimatedProfitMinor: undefined, riskFlags: ['GROSS_SPREAD_UNKNOWN'], sourceIdentity: 'unknown-profit:1688:unknown-offer' },
      { demand: { ...demand, itemId: 'negative-profit' }, offer: { ...offer, externalId: 'negative-offer' }, matchScore: 1, estimatedProfitMinor: -500, riskFlags: ['NON_POSITIVE_GROSS_SPREAD'], sourceIdentity: 'negative-profit:1688:negative-offer' },
    ] });
    const candidateService = new SourcingCandidateService(runtime.store, new SourcingService({ xianyu: { command: undefined, args: [], timeoutMs: 1000 }, supplier1688: { command: undefined, args: [], timeoutMs: 1000 }, supplierPdd: { command: undefined, args: [], timeoutMs: 1000 } }));
    for (const candidate of candidates) {
      await assert.rejects(() => candidateService.createDraft({ adminId, candidateId: candidate.id, expectedVersion: candidate.version }), (error: unknown) => error instanceof ServiceError && error.code === 'SOURCING_CANDIDATE_PROFIT_GATE_FAILED');
    }
    await assert.rejects(() => candidateService.reject({ adminId, candidateId: 'invalid-id', expectedVersion: 1 }), (error: unknown) => error instanceof ServiceError && error.code === 'VALIDATION_FAILED');
  } finally {
    await runtime.close();
  }
});

test('PostgreSQL candidate rejection retains active account-scope predicate', async () => {
  const store = new PostgresStore('postgres://fishagent:test@127.0.0.1:1/fishagent');
  const queries: string[] = [];
  const pool = store.pool as unknown as { query: (query: string, parameters?: unknown[]) => Promise<{ rows: unknown[] }> };
  pool.query = async query => { queries.push(query); return { rows: [] }; };
  try {
    const result = await store.rejectSourcingCandidate({ adminId: '00000000-0000-4000-8000-000000000001', candidateId: '00000000-0000-4000-8000-000000000002', expectedVersion: 1 });
    assert.equal(result, undefined);
    assert.match(queries[0] ?? '', /exists\s*\(\s*select 1 from auth\.account_scopes/iu);
    assert.match(queries[0] ?? '', /s\.status='active'/u);
  } finally {
    await store.close();
  }
});

test('candidate publishing reuses the draft product and blocks uncertain external retries', async () => {
  const runtime = createApp(loadConfig({ HOST: '127.0.0.1', PORT: '0', DATABASE_URL: '', REDIS_URL: '', ALLOW_IN_MEMORY: 'true', COOKIE_SECURE: 'false', XIANYU_QR_MODE: 'stub', AGENT_RUNTIME: 'in-process' }));
  await runtime.listen();
  try {
    const response = await requestJson('http://127.0.0.1:' + (runtime.server.address() as { port: number }).port + '/api/v1/auth/bootstrap', { method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': 'candidate-publish-bootstrap' }, body: JSON.stringify({ email: 'candidate-publish@example.com', password: 'password-123', displayName: 'Candidate Publish' }) });
    const adminId = String(response.body.data.profile.id);
    const account = await runtime.accounts.create({ adminId, platform: 'xianyu', sellerRef: 'candidate-publish-seller', requestId: 'candidate-publish-account', traceId: 'candidate-publish-account' });
    const demand = parseXianyuListings({ items: [{ id: 'publish-demand', title: '玻璃置物架', price: 199 }] })[0]!;
    const offer = parse1688Offers({ items: [{ offerId: 'publish-offer', title: '玻璃置物架', price_min: 89.5, shipping_fee: 12 }] })[0]!;
    const [candidate] = await runtime.store.upsertSourcingCandidates({ adminId, accountId: account.id, keyword: '玻璃置物架', candidates: [{ demand, offer, matchScore: 1, estimatedProfitMinor: 9750, estimatedMargin: 0.49, riskFlags: [], sourceIdentity: 'publish-demand:1688:publish-offer' }] });
    const draft = await runtime.store.createProductDraftFromSourcingCandidate({ adminId, candidateId: candidate!.id, expectedVersion: candidate!.version });
    assert.ok(draft);
    let calls = 0;
    const publisher = {
      validateSourcingPublish() {},
      async publishExternalForSourcing() { calls += 1; throw new Error('socket closed after publish request'); },
      async auditSourcingPublished() { assert.fail('unknown publish must not be audited as success'); },
    } as unknown as import('../src/product-publish.js').ProductPublishService;
    const service = new SourcingCandidateService(runtime.store, new SourcingService({ xianyu: { command: undefined, args: [], timeoutMs: 1000 }, supplier1688: { command: undefined, args: [], timeoutMs: 1000 }, supplierPdd: { command: undefined, args: [], timeoutMs: 1000 } }), publisher);
    const publishInput = { adminId, accountId: account.id, title: '玻璃置物架', description: '运营确认过的商品描述', priceMinor: 19900, postageMode: 'free' as const, images: [{ filename: 'confirmed.png', contentType: 'image/png', data: Buffer.from('confirmed operator image') }], requestId: 'candidate-publish-uncertain', traceId: 'candidate-publish-uncertain' };
    await assert.rejects(() => service.publish({ adminId, candidateId: draft!.candidate.id, expectedCandidateVersion: draft!.candidate.version, draftProductId: draft!.product.id, expectedProductVersion: draft!.product.configVersion, publish: publishInput }), /socket closed/u);
    const unknown = await runtime.store.getSourcingCandidate(adminId, candidate!.id);
    const lockedProduct = await runtime.store.getProduct(adminId, draft!.product.id);
    assert.equal(unknown?.workflowStatus, 'publish_unknown');
    assert.equal(lockedProduct?.status, 'publishing');
    await assert.rejects(() => service.publish({ adminId, candidateId: draft!.candidate.id, expectedCandidateVersion: unknown!.version, draftProductId: draft!.product.id, expectedProductVersion: lockedProduct!.configVersion, publish: { ...publishInput, requestId: 'candidate-publish-blind-retry' } }), (error: unknown) => error instanceof ServiceError && error.code === 'SOURCING_CANDIDATE_TRANSITION_INVALID');
    assert.equal(calls, 1);
    const reconciled = await service.reconcile({ adminId, candidateId: candidate!.id, expectedVersion: unknown!.version, outcome: 'confirmed_not_published', requestId: 'candidate-reconcile', traceId: 'candidate-reconcile' });
    assert.equal(reconciled.candidate.workflowStatus, 'draft_created');
    assert.equal(reconciled.product.status, 'draft');
  } finally {
    await runtime.close();
  }
});

test('candidate publishing blocks a manually lowered price below known supplier costs', async () => {
  const runtime = createApp(loadConfig({ HOST: '127.0.0.1', PORT: '0', DATABASE_URL: '', REDIS_URL: '', ALLOW_IN_MEMORY: 'true', COOKIE_SECURE: 'false', XIANYU_QR_MODE: 'stub', AGENT_RUNTIME: 'in-process' }));
  await runtime.listen();
  try {
    const response = await requestJson('http://127.0.0.1:' + (runtime.server.address() as { port: number }).port + '/api/v1/auth/bootstrap', { method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': 'candidate-lowered-price-bootstrap' }, body: JSON.stringify({ email: 'candidate-lowered-price@example.com', password: 'password-123', displayName: 'Candidate Price Gate' }) });
    const adminId = String(response.body.data.profile.id);
    const account = await runtime.accounts.create({ adminId, platform: 'xianyu', sellerRef: 'candidate-lowered-price-seller', requestId: 'candidate-lowered-price-account', traceId: 'candidate-lowered-price-account' });
    const demand = parseXianyuListings({ items: [{ id: 'lowered-price-demand', title: '玻璃置物架', price: 199 }] })[0]!;
    const offer = parse1688Offers({ items: [{ offerId: 'lowered-price-offer', title: '玻璃置物架', price_min: 89.5, shipping_fee: 12 }] })[0]!;
    const [candidate] = await runtime.store.upsertSourcingCandidates({ adminId, accountId: account.id, keyword: '玻璃置物架', candidates: [{ demand, offer, matchScore: 1, estimatedProfitMinor: 9750, estimatedMargin: 0.49, riskFlags: [], sourceIdentity: 'lowered-price-demand:1688:lowered-price-offer' }] });
    const draft = await runtime.store.createProductDraftFromSourcingCandidate({ adminId, candidateId: candidate!.id, expectedVersion: candidate!.version });
    assert.ok(draft);
    let publishCalls = 0;
    const publisher = {
      validateSourcingPublish() {},
      async publishExternalForSourcing() { publishCalls += 1; throw new Error('publisher should not be called below known supplier cost'); },
    } as unknown as import('../src/product-publish.js').ProductPublishService;
    const service = new SourcingCandidateService(runtime.store, new SourcingService({ xianyu: { command: undefined, args: [], timeoutMs: 1000 }, supplier1688: { command: undefined, args: [], timeoutMs: 1000 }, supplierPdd: { command: undefined, args: [], timeoutMs: 1000 } }), publisher);
    await assert.rejects(() => service.publish({ adminId, candidateId: draft!.candidate.id, expectedCandidateVersion: draft!.candidate.version, draftProductId: draft!.product.id, expectedProductVersion: draft!.product.configVersion, publish: { adminId, accountId: account.id, title: '玻璃置物架', description: '测试', priceMinor: 9000, postageMode: 'free', images: [{ filename: 'operator.png', contentType: 'image/png', data: Buffer.from('operator image') }], requestId: 'candidate-lowered-price-request', traceId: 'candidate-lowered-price-request' } }), (error: unknown) => error instanceof ServiceError && error.code === 'SOURCING_CANDIDATE_PROFIT_GATE_FAILED');
    assert.equal(publishCalls, 0);
    assert.equal((await runtime.store.getProduct(adminId, draft!.product.id))?.status, 'draft');
  } finally {
    await runtime.close();
  }
});

test('stale supplier quote blocks publish and rediscovery refreshes an existing draft snapshot', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-22T00:00:00.000Z') });
  const runtime = createApp(loadConfig({ HOST: '127.0.0.1', PORT: '0', DATABASE_URL: '', REDIS_URL: '', ALLOW_IN_MEMORY: 'true', COOKIE_SECURE: 'false', XIANYU_QR_MODE: 'stub', AGENT_RUNTIME: 'in-process' }));
  await runtime.listen();
  try {
    const response = await requestJson('http://127.0.0.1:' + (runtime.server.address() as { port: number }).port + '/api/v1/auth/bootstrap', { method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': 'candidate-stale-quote-bootstrap' }, body: JSON.stringify({ email: 'candidate-stale-quote@example.com', password: 'password-123', displayName: 'Candidate Stale Quote' }) });
    const adminId = String(response.body.data.profile.id);
    const account = await runtime.accounts.create({ adminId, platform: 'xianyu', sellerRef: 'candidate-stale-quote-seller', requestId: 'candidate-stale-quote-account', traceId: 'candidate-stale-quote-account' });
    const demand = parseXianyuListings({ items: [{ id: 'stale-quote-demand', title: '玻璃置物架', price: 199 }] })[0]!;
    const offer = { ...parse1688Offers({ items: [{ offerId: 'stale-quote-offer', title: '玻璃置物架', price_min: 89.5, shipping_fee: 12 }] })[0]!, observedAt: new Date(Date.now() - 16 * 60 * 1_000).toISOString() };
    const [candidate] = await runtime.store.upsertSourcingCandidates({ adminId, accountId: account.id, keyword: '玻璃置物架', candidates: [{ demand, offer, matchScore: 1, estimatedProfitMinor: 9750, estimatedMargin: 0.49, riskFlags: [], sourceIdentity: 'stale-quote-demand:1688:stale-quote-offer' }] });
    const draft = await runtime.store.createProductDraftFromSourcingCandidate({ adminId, candidateId: candidate!.id, expectedVersion: candidate!.version });
    assert.ok(draft);
    let publishCalls = 0;
    const publisher = { validateSourcingPublish() {}, async publishExternalForSourcing() { publishCalls += 1; throw new Error('stale quote must not publish'); } } as unknown as import('../src/product-publish.js').ProductPublishService;
    const service = new SourcingCandidateService(runtime.store, new SourcingService({ xianyu: { command: undefined, args: [], timeoutMs: 1000 }, supplier1688: { command: undefined, args: [], timeoutMs: 1000 }, supplierPdd: { command: undefined, args: [], timeoutMs: 1000 } }), publisher);
    await assert.rejects(() => service.publish({ adminId, candidateId: draft!.candidate.id, expectedCandidateVersion: draft!.candidate.version, draftProductId: draft!.product.id, expectedProductVersion: draft!.product.configVersion, publish: { adminId, accountId: account.id, title: '玻璃置物架', description: '测试', priceMinor: 19900, postageMode: 'free', images: [{ filename: 'operator.png', contentType: 'image/png', data: Buffer.from('operator image') }], requestId: 'candidate-stale-quote-request', traceId: 'candidate-stale-quote-request' } }), (error: unknown) => error instanceof ServiceError && error.code === 'SOURCING_SUPPLIER_QUOTE_STALE');
    assert.equal(publishCalls, 0);
    const freshOffer = { ...offer, priceMinor: 9000, observedAt: new Date().toISOString() };
    const [refreshed] = await runtime.store.upsertSourcingCandidates({ adminId, accountId: account.id, keyword: '玻璃置物架', candidates: [{ demand, offer: freshOffer, matchScore: 1, estimatedProfitMinor: 10000, estimatedMargin: 0.5, riskFlags: [], sourceIdentity: 'stale-quote-demand:1688:stale-quote-offer' }] });
    assert.equal(refreshed?.workflowStatus, 'draft_created');
    assert.equal(refreshed?.draftProductId, draft!.product.id);
    assert.equal(refreshed?.offer.priceMinor, 9000);
    assert.ok(refreshed!.version > draft!.candidate.version);
    let finalPublishCalls = 0;
    const slowPreparationPublisher = {
      validateSourcingPublish() {},
      async publishExternalForSourcing(_input: unknown, ensureSourcingClaimActive?: () => Promise<void>) {
        context.mock.timers.setTime(Date.now() + 16 * 60 * 1_000);
        await ensureSourcingClaimActive?.();
        finalPublishCalls += 1;
        throw new Error('expired quote must not reach final external publish');
      },
    } as unknown as import('../src/product-publish.js').ProductPublishService;
    const freshService = new SourcingCandidateService(runtime.store, new SourcingService({ xianyu: { command: undefined, args: [], timeoutMs: 1000 }, supplier1688: { command: undefined, args: [], timeoutMs: 1000 }, supplierPdd: { command: undefined, args: [], timeoutMs: 1000 } }), slowPreparationPublisher);
    await assert.rejects(() => freshService.publish({ adminId, candidateId: refreshed!.id, expectedCandidateVersion: refreshed!.version, draftProductId: draft!.product.id, expectedProductVersion: draft!.product.configVersion, publish: { adminId, accountId: account.id, title: '玻璃置物架', description: '测试', priceMinor: 19900, postageMode: 'free', images: [{ filename: 'operator.png', contentType: 'image/png', data: Buffer.from('operator image') }], requestId: 'candidate-stale-after-prep-request', traceId: 'candidate-stale-after-prep-request' } }), (error: unknown) => error instanceof ServiceError && error.code === 'SOURCING_SUPPLIER_QUOTE_STALE');
    assert.equal(finalPublishCalls, 0);
  } finally {
    await runtime.close();
    context.mock.timers.reset();
  }
});

test('stale publishing lease can be reconciled after a process interruption', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-22T00:00:00.000Z') });
  const runtime = createApp(loadConfig({ HOST: '127.0.0.1', PORT: '0', DATABASE_URL: '', REDIS_URL: '', ALLOW_IN_MEMORY: 'true', COOKIE_SECURE: 'false', XIANYU_QR_MODE: 'stub', AGENT_RUNTIME: 'in-process' }));
  await runtime.listen();
  try {
    const response = await requestJson('http://127.0.0.1:' + (runtime.server.address() as { port: number }).port + '/api/v1/auth/bootstrap', { method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': 'candidate-crash-recovery-bootstrap' }, body: JSON.stringify({ email: 'candidate-crash-recovery@example.com', password: 'password-123', displayName: 'Candidate Recovery' }) });
    const adminId = String(response.body.data.profile.id);
    const account = await runtime.accounts.create({ adminId, platform: 'xianyu', sellerRef: 'candidate-crash-recovery-seller', requestId: 'candidate-crash-recovery-account', traceId: 'candidate-crash-recovery-account' });
    const demand = parseXianyuListings({ items: [{ id: 'crash-recovery-demand', title: '玻璃置物架', price: 199 }] })[0]!;
    const offer = parse1688Offers({ items: [{ offerId: 'crash-recovery-offer', title: '玻璃置物架', price_min: 89.5, shipping_fee: 12 }] })[0]!;
    const [candidate] = await runtime.store.upsertSourcingCandidates({ adminId, accountId: account.id, keyword: '玻璃置物架', candidates: [{ demand, offer, matchScore: 1, estimatedProfitMinor: 9750, estimatedMargin: 0.49, riskFlags: [], sourceIdentity: 'crash-recovery-demand:1688:crash-recovery-offer' }] });
    const draft = await runtime.store.createProductDraftFromSourcingCandidate({ adminId, candidateId: candidate!.id, expectedVersion: candidate!.version });
    assert.ok(draft);
    const claimed = await runtime.store.claimSourcingCandidatePublish({ adminId, candidateId: candidate!.id, draftProductId: draft!.product.id, expectedCandidateVersion: draft!.candidate.version, expectedProductVersion: draft!.product.configVersion, requestId: 'crash-recovery-request' });
    assert.equal(claimed?.workflowStatus, 'publishing');
    assert.ok(claimed?.activePublishLeaseExpiresAt);
    await assert.rejects(() => runtime.store.reconcileSourcingCandidatePublish({ adminId, candidateId: candidate!.id, expectedVersion: claimed!.version, outcome: 'confirmed_not_published' }), /TRANSITION_INVALID/u);
    context.mock.timers.setTime(Date.parse(claimed!.activePublishLeaseExpiresAt!) - 60_000);
    assert.equal(await runtime.store.renewSourcingCandidatePublishLease({ adminId, candidateId: candidate!.id, requestId: 'crash-recovery-request' }), true);
    const renewedCandidate = await runtime.store.getSourcingCandidate(adminId, candidate!.id);
    assert.ok(renewedCandidate?.activePublishLeaseExpiresAt);
    assert.equal(renewedCandidate?.version, claimed?.version);
    context.mock.timers.setTime(Date.parse(claimed!.activePublishLeaseExpiresAt!) + 1);
    await assert.rejects(() => runtime.store.reconcileSourcingCandidatePublish({ adminId, candidateId: candidate!.id, expectedVersion: claimed!.version, outcome: 'confirmed_not_published' }), /TRANSITION_INVALID/u);
    context.mock.timers.setTime(Date.parse(renewedCandidate!.activePublishLeaseExpiresAt!) + 1);
    const reconciled = await runtime.store.reconcileSourcingCandidatePublish({ adminId, candidateId: candidate!.id, expectedVersion: claimed!.version, outcome: 'confirmed_not_published' });
    assert.equal(reconciled?.candidate.workflowStatus, 'draft_created');
    assert.equal(reconciled?.candidate.activePublishLeaseExpiresAt, undefined);
    assert.equal(reconciled?.product.status, 'draft');
  } finally {
    await runtime.close();
    context.mock.timers.reset();
  }
});

test('candidate publish completion links the existing draft for auto-reply and later order matching', async () => {
  const runtime = createApp(loadConfig({ HOST: '127.0.0.1', PORT: '0', DATABASE_URL: '', REDIS_URL: '', ALLOW_IN_MEMORY: 'true', COOKIE_SECURE: 'false', XIANYU_QR_MODE: 'stub', AGENT_RUNTIME: 'in-process' }));
  await runtime.listen();
  try {
    const response = await requestJson('http://127.0.0.1:' + (runtime.server.address() as { port: number }).port + '/api/v1/auth/bootstrap', { method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': 'candidate-publish-success-bootstrap' }, body: JSON.stringify({ email: 'candidate-success@example.com', password: 'password-123', displayName: 'Candidate Success' }) });
    const adminId = String(response.body.data.profile.id);
    const account = await runtime.accounts.create({ adminId, platform: 'xianyu', sellerRef: 'candidate-success-seller', requestId: 'candidate-success-account', traceId: 'candidate-success-account' });
    const demand = parseXianyuListings({ items: [{ id: 'success-demand', title: '木制置物架', price: 199 }] })[0]!;
    const offer = parse1688Offers({ items: [{ offerId: 'success-offer', title: '木制置物架', price_min: 89, shipping_fee: 12 }] })[0]!;
    const [candidate] = await runtime.store.upsertSourcingCandidates({ adminId, accountId: account.id, keyword: '木制置物架', candidates: [{ demand, offer, matchScore: 1, estimatedProfitMinor: 9800, estimatedMargin: 0.49, riskFlags: [], sourceIdentity: 'success-demand:1688:success-offer' }] });
    const draft = await runtime.store.createProductDraftFromSourcingCandidate({ adminId, candidateId: candidate!.id, expectedVersion: candidate!.version });
    assert.ok(draft);
    const publisher = {
      validateSourcingPublish() {},
      async publishExternalForSourcing(_input: unknown, ensureSourcingClaimActive?: () => Promise<void>) { await ensureSourcingClaimActive?.(); return { itemId: 'goofish-success-1', itemUrl: 'https://www.goofish.com/item?id=goofish-success-1', category: { catId: '50023914', catName: '家居', channelCatId: '202036301' }, postageMode: 'free' as const, priceMinor: 19900, title: '木制置物架', description: '已人工核验', imageUrls: ['https://img.example/confirmed.png'], attributes: { publish: { postageMode: 'free', imageUrls: ['https://img.example/confirmed.png'] } }, replay: { source: 'reference-project' as const, steps: [{ api: 'publish', status: 'succeeded' as const }] } }; },
      async auditSourcingPublished() {},
    } as unknown as import('../src/product-publish.js').ProductPublishService;
    const service = new SourcingCandidateService(runtime.store, new SourcingService({ xianyu: { command: undefined, args: [], timeoutMs: 1000 }, supplier1688: { command: undefined, args: [], timeoutMs: 1000 }, supplierPdd: { command: undefined, args: [], timeoutMs: 1000 } }), publisher);
    const completed = await service.publish({ adminId, candidateId: draft!.candidate.id, expectedCandidateVersion: draft!.candidate.version, draftProductId: draft!.product.id, expectedProductVersion: draft!.product.configVersion, publish: { adminId, accountId: account.id, title: '木制置物架', description: '已人工核验', priceMinor: 19900, postageMode: 'free', images: [{ filename: 'confirmed.png', contentType: 'image/png', data: Buffer.from('operator image') }], requestId: 'candidate-publish-success', traceId: 'candidate-publish-success' } });
    assert.equal(completed.candidate.workflowStatus, 'published');
    assert.equal(completed.candidate.activePublishLeaseExpiresAt, undefined);
    assert.equal(completed.product.id, draft!.product.id);
    assert.equal(completed.product.externalProductRef, 'goofish-success-1');
    assert.equal(completed.product.autoReplyEnabled, true);
    assert.equal((await runtime.store.findProductAutoReplyEnabled(adminId, account.id, 'goofish-success-1')).enabled, true);
    assert.equal((await runtime.store.listProducts(adminId, { accountId: account.id, status: 'published', page: 1, pageSize: 50 })).total, 1);
  } finally {
    await runtime.close();
  }
});

test('sourcing preview route requires a session and validates parameters', async () => {
  const runtime = createApp(loadConfig({ HOST: '127.0.0.1', PORT: '0', DATABASE_URL: '', REDIS_URL: '', ALLOW_IN_MEMORY: 'true', COOKIE_SECURE: 'false', XIANYU_QR_MODE: 'stub', AGENT_RUNTIME: 'in-process' }));
  await runtime.listen();
  try {
    const address = runtime.server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const unauthenticated = await requestJson(`${baseUrl}/api/v1/sourcing/preview?keyword=玻璃`);
    assert.equal(unauthenticated.status, 401);

    const bootstrap = await requestJson(`${baseUrl}/api/v1/auth/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': 'sourcing-test-bootstrap' }, body: JSON.stringify({ email: 'sourcing@example.com', password: 'password-123', displayName: 'Sourcing' }) });
    assert.equal(bootstrap.status, 200);
    const cookie = (bootstrap.headers['set-cookie'] ?? []).map(value => value.split(';', 1)[0]).join('; ');
    const preview = await requestJson(`${baseUrl}/api/v1/sourcing/preview?keyword=玻璃置物架&limit=5`, { headers: { cookie } });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.data.sources.xianyu.status, 'not_configured');
    assert.equal(preview.body.data.sources['1688'].status, 'not_configured');
    assert.equal(preview.body.data.sources.pdd.status, 'not_configured');
    assert.deepEqual(preview.body.data.candidates, []);

    const invalid = await requestJson(`${baseUrl}/api/v1/sourcing/preview?keyword=玻璃&limit=1000`, { headers: { cookie } });
    assert.equal(invalid.status, 422);
    const longKeyword = await requestJson(`${baseUrl}/api/v1/sourcing/preview?keyword=${'长'.repeat(201)}`, { headers: { cookie } });
    assert.equal(longKeyword.status, 422);

    const adminId = String(bootstrap.body.data.profile.id);
    const invite = await runtime.invites.create({ adminId, requestKey: 'sourcing-user-invite', days: 7 });
    const user = await runtime.auth.register({ code: invite.code, email: 'sourcing-user@example.com', password: 'password-123', displayName: 'Sourcing User' });
    const userCookie = `session_id=${user.session.id}; csrf_token=${user.csrfToken}`;
    const forbidden = await requestJson(`${baseUrl}/api/v1/sourcing/preview?keyword=玻璃`, { headers: { cookie: userCookie } });
    assert.equal(forbidden.status, 403);
  } finally {
    await runtime.close();
  }
});

async function requestJson(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: any }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = request({ hostname: target.hostname, port: Number(target.port), path: `${target.pathname}${target.search}`, method: options.method ?? 'GET', headers: options.headers }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); resolve({ status: response.statusCode ?? 0, headers: response.headers as Record<string, string | string[] | undefined>, body: text ? JSON.parse(text) : undefined }); });
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}
