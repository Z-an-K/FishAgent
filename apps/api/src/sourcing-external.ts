import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { Client } from '@modelcontextprotocol/sdk/client';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio';

export type SourcingProvider = 'xianyu' | 'pdd' | '1688';
const MAX_EXTERNAL_OUTPUT_BYTES = 2 * 1024 * 1024;

export interface DemandListing {
  provider: 'xianyu';
  itemId: string;
  title: string;
  description?: string;
  priceMinor?: number;
  wantCount?: number;
  browseCount?: number;
  collectCount?: number;
  soldCount?: number;
  url?: string;
  observedAt: string;
  source: string;
  sourcePayloadDigest: string;
  evidenceDigest: string;
}

export interface SupplierOffer {
  provider: 'pdd' | '1688';
  externalId: string;
  title: string;
  priceMinor?: number;
  shippingMinor?: number;
  moq?: number;
  stock?: number;
  url?: string;
  observedAt: string;
  source: string;
  sourcePayloadDigest: string;
  evidenceDigest: string;
}

export interface SourcingCandidate {
  demand: DemandListing;
  offer: SupplierOffer;
  matchScore: number;
  demandSignalScore: number;
  selectionReasons: string[];
  estimatedProfitMinor?: number;
  estimatedMargin?: number;
  status: 'review' | 'insufficient_data';
  riskFlags: string[];
}

export interface SourcingPreview {
  keyword: string;
  generatedAt: string;
  demand: DemandListing[];
  suppliers: SupplierOffer[];
  candidates: SourcingCandidate[];
  sources: Record<SourcingProvider, { configured: boolean; status: 'ok' | 'not_configured' | 'failed'; message?: string }> ;
}

export interface ExternalCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface ExternalCommandRunner {
  run(command: string, args: string[], timeoutMs: number, options?: { cwd?: string; env?: Record<string, string> }): Promise<ExternalCommandResult>;
}

export class ExternalCommandError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'ExternalCommandError';
  }
}

export class SpawnExternalCommandRunner implements ExternalCommandRunner {
  async run(command: string, args: string[], timeoutMs: number, options: { cwd?: string; env?: Record<string, string> } = {}): Promise<ExternalCommandResult> {
    const normalizedCommand = command.trim();
    if (!normalizedCommand) throw new ExternalCommandError('COMMAND_NOT_CONFIGURED', 'external command is not configured');
    return new Promise((resolve, reject) => {
      const child = spawn(normalizedCommand, args, {
        shell: false,
        cwd: options.cwd,
        env: { ...safeCommandEnvironment(), ...options.env },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      let settled = false;
      let timer: ReturnType<typeof setTimeout>;
      const terminate = (error: ExternalCommandError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void (async () => {
          const closed = waitForChildClose(child);
          child.kill('SIGTERM');
          if (!await waitWithin(closed, 1000)) {
            const forceClosed = waitForChildClose(child);
            child.kill('SIGKILL');
            await waitWithin(forceClosed, 1000);
          }
          reject(error);
        })();
      };
      const append = (target: 'stdout' | 'stderr', chunk: Buffer) => {
        if (settled) return;
        if (target === 'stdout') {
          if (stdoutBytes + chunk.byteLength > MAX_EXTERNAL_OUTPUT_BYTES) {
            terminate(new ExternalCommandError('OUTPUT_TOO_LARGE', 'external sourcing command output exceeded the limit'));
            return;
          }
          stdoutBytes += chunk.byteLength;
          stdout += stdoutDecoder.write(chunk);
        } else {
          if (stderrBytes + chunk.byteLength > MAX_EXTERNAL_OUTPUT_BYTES) {
            terminate(new ExternalCommandError('OUTPUT_TOO_LARGE', 'external sourcing command output exceeded the limit'));
            return;
          }
          stderrBytes += chunk.byteLength;
          stderr += stderrDecoder.write(chunk);
        }
      };
      child.stdout.on('data', chunk => append('stdout', Buffer.from(chunk)));
      child.stderr.on('data', chunk => append('stderr', Buffer.from(chunk)));
      timer = setTimeout(() => terminate(new ExternalCommandError('COMMAND_TIMEOUT', `external sourcing command timed out after ${timeoutMs}ms`)), timeoutMs);
      child.once('error', error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new ExternalCommandError('COMMAND_SPAWN_FAILED', error.message));
      });
      child.once('close', exitCode => {
        if (settled) return;
        stdout += stdoutDecoder.end();
        stderr += stderrDecoder.end();
        settled = true;
        clearTimeout(timer);
        if (stdoutBytes > MAX_EXTERNAL_OUTPUT_BYTES || stderrBytes > MAX_EXTERNAL_OUTPUT_BYTES) {
          reject(new ExternalCommandError('OUTPUT_TOO_LARGE', 'external sourcing command output exceeded the limit'));
          return;
        }
        if (exitCode !== 0) {
          reject(new ExternalCommandError('COMMAND_FAILED', stderr.trim() || `external sourcing command exited with ${exitCode ?? 'unknown'}`));
          return;
        }
        resolve({ stdout, stderr, exitCode: exitCode ?? 0 });
      });
    });
  }
}

export interface ExternalSourceConfig {
  /** Absolute executable or PATH-resolved binary. Shell scripts are deliberately unsupported. */
  command?: string;
  args?: string[];
  timeoutMs: number;
  cwd?: string;
  env?: Record<string, string>;
}

export class XianyuCliDemandSource {
  constructor(private readonly config: ExternalSourceConfig, private readonly runner: ExternalCommandRunner = new SpawnExternalCommandRunner()) {}

  async search(keyword: string, limit: number): Promise<DemandListing[]> {
    const result = await this.runner.run(this.requireCommand(), [...(this.config.args ?? []), 'search', keyword, '--limit', String(limit), '--format', 'json'], this.config.timeoutMs, { cwd: this.config.cwd, env: this.config.env });
    return parseXianyuListings(parseJsonOutput(result.stdout), new Date().toISOString(), limit);
  }

  private requireCommand(): string {
    if (!this.config.command?.trim()) throw new ExternalCommandError('COMMAND_NOT_CONFIGURED', 'xianyu sourcing command is not configured');
    return this.config.command;
  }
}

export class Alibaba1688CliSupplierSource {
  constructor(private readonly config: ExternalSourceConfig, private readonly runner: ExternalCommandRunner = new SpawnExternalCommandRunner()) {}

  async search(keyword: string, limit: number): Promise<SupplierOffer[]> {
    const result = await this.runner.run(this.requireCommand(), [...(this.config.args ?? []), 'search', keyword, '--max', String(limit), '--json'], this.config.timeoutMs, { cwd: this.config.cwd, env: this.config.env });
    return parse1688Offers(parseJsonOutput(result.stdout), new Date().toISOString(), limit);
  }

  private requireCommand(): string {
    if (!this.config.command?.trim()) throw new ExternalCommandError('COMMAND_NOT_CONFIGURED', '1688 sourcing command is not configured');
    return this.config.command;
  }
}

export class PddShoppingMcpSource {
  private readonly cache = new Map<string, { expiresAt: number; offers: SupplierOffer[] }>();
  private readonly inFlight = new Map<string, Promise<SupplierOffer[]>>();
  private lastCallStartedAt: number | undefined;
  private rateGate: Promise<void> = Promise.resolve();

  constructor(
    private readonly config: ExternalSourceConfig,
    private readonly caller: PddMcpToolCaller = new SdkPddMcpToolCaller(),
    private readonly policy: PddShoppingMcpPolicy = {},
  ) {}

  async search(keyword: string, limit: number): Promise<SupplierOffer[]> {
    const command = this.config.command?.trim();
    if (!command) throw new ExternalCommandError('COMMAND_NOT_CONFIGURED', 'PDD shopping MCP command is not configured');
    const bounded = boundedLimit(limit);
    const normalizedKeyword = keyword.trim();
    const cacheKey = `${normalizedKeyword}\u0000${bounded}`;
    const now = this.now();
    this.pruneExpiredCache(now);
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, cached);
      return cloneOffers(cached.offers);
    }
    const running = this.inFlight.get(cacheKey);
    if (running) return cloneOffers(await running);

    const operation = this.fetch(command, normalizedKeyword, bounded, cacheKey);
    this.inFlight.set(cacheKey, operation);
    try {
      return cloneOffers(await operation);
    } finally {
      if (this.inFlight.get(cacheKey) === operation) this.inFlight.delete(cacheKey);
    }
  }

  private async fetch(command: string, keyword: string, limit: number, cacheKey: string): Promise<SupplierOffer[]> {
    await this.waitForRateGate();
    const result = await this.caller.call({
      command,
      args: this.config.args ?? [],
      timeoutMs: this.config.timeoutMs,
      toolName: 'search_products',
      toolArguments: { platform: 'pdd', keyword, page: 1, page_size: Math.max(10, limit) },
      ...(this.config.cwd ? { cwd: this.config.cwd } : {}),
      ...(this.config.env ? { env: this.config.env } : {}),
    });
    const payload = parseMcpToolOutput(result);
    if (record(payload).mode === 'mock') throw new ExternalCommandError('PROVIDER_MOCK_MODE', 'PDD shopping MCP is returning mock data');
    const offers = parsePddOffers(payload, new Date().toISOString(), limit);
    const cacheTtlMs = Math.max(0, this.policy.cacheTtlMs ?? 15 * 60 * 1_000);
    if (cacheTtlMs > 0) {
      this.pruneExpiredCache(this.now());
      this.evictCacheEntry();
      this.cache.set(cacheKey, { expiresAt: this.now() + cacheTtlMs, offers });
    }
    return offers;
  }

  private async waitForRateGate(): Promise<void> {
    let release!: () => void;
    const turn = new Promise<void>(resolve => { release = resolve; });
    const previous = this.rateGate;
    this.rateGate = previous.then(() => turn);
    await previous;
    try {
      const minIntervalMs = Math.max(0, this.policy.minIntervalMs ?? 3_000);
      const waitMs = this.lastCallStartedAt === undefined ? 0 : this.lastCallStartedAt + minIntervalMs - this.now();
      if (waitMs > 0) await this.sleep(waitMs);
      this.lastCallStartedAt = this.now();
    } finally {
      release();
    }
  }

  private now(): number {
    return this.policy.now?.() ?? Date.now();
  }

  private sleep(ms: number): Promise<void> {
    return this.policy.sleep?.(ms) ?? new Promise(resolve => setTimeout(resolve, ms));
  }

  private pruneExpiredCache(now: number): void {
    for (const [key, value] of this.cache) {
      if (value.expiresAt <= now) this.cache.delete(key);
    }
  }

  private evictCacheEntry(): void {
    const maxEntries = Math.max(1, Math.trunc(this.policy.maxCacheEntries ?? 256));
    while (this.cache.size >= maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (typeof oldest !== 'string') break;
      this.cache.delete(oldest);
    }
  }
}

function cloneOffers(offers: SupplierOffer[]): SupplierOffer[] {
  return offers.map(offer => ({ ...offer }));
}

export interface PddShoppingMcpPolicy {
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  minIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface PddMcpToolCall {
  command: string;
  args: string[];
  timeoutMs: number;
  toolName: string;
  toolArguments: Record<string, unknown>;
  cwd?: string;
  env?: Record<string, string>;
}

export interface PddMcpToolCaller {
  call(input: PddMcpToolCall): Promise<unknown>;
}

export class SdkPddMcpToolCaller implements PddMcpToolCaller {
  async call(input: PddMcpToolCall): Promise<unknown> {
    const transport = new StdioClientTransport({ command: input.command, args: input.args, cwd: input.cwd, env: { ...safeCommandEnvironment(), ...input.env }, stderr: 'ignore', maxBufferSize: MAX_EXTERNAL_OUTPUT_BYTES });
    const client = new Client({ name: 'fishagent-sourcing', version: '0.1.0' }, { capabilities: {} });
    const operation = async () => {
      await client.connect(transport, { timeout: input.timeoutMs, maxTotalTimeout: input.timeoutMs });
      return client.callTool({ name: input.toolName, arguments: input.toolArguments }, undefined, { timeout: input.timeoutMs, maxTotalTimeout: input.timeoutMs });
    };
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation(),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new ExternalCommandError('COMMAND_TIMEOUT', `PDD MCP call timed out after ${input.timeoutMs}ms`)), input.timeoutMs * 2);
        }),
      ]);
    } catch (error) {
      if (error instanceof ExternalCommandError) throw error;
      throw new ExternalCommandError('MCP_TOOL_FAILED', error instanceof Error ? error.message : 'PDD shopping MCP tool call failed');
    } finally {
      if (timeout) clearTimeout(timeout);
      await client.close().catch(() => undefined);
    }
  }
}

export function parseXianyuListings(payload: unknown, observedAt = new Date().toISOString(), limit = 50): DemandListing[] {
  const rows = findArray(payload, 'items');
  if (!rows) throw new ExternalCommandError('INVALID_RESULT_SHAPE', 'xianyu-cli response did not contain an items array');
  const listings = rows.slice(0, boundedLimit(limit)).flatMap(value => {
    const row = record(value);
    const itemId = stringValue(row.id, row.item_id, row.itemId, row.externalProductRef);
    const title = stringValue(row.title, row.name);
    if (!itemId || !title) return [];
    const evidence = { provider: 'xianyu' as const, itemId, title, description: stringValue(row.description, row.desc), priceMinor: yuanToMinor(numberValue(row.price, row.price_yuan, row.current_price)), wantCount: integerValue(row.wants, row.wantCount, row.want_count), browseCount: integerValue(row.views, row.browseCount, row.browse_count), collectCount: integerValue(row.collected, row.collectCount, row.collect_count), soldCount: integerValue(row.soldCount, row.sold_count, row.sales), url: stringValue(row.url, row.detailUrl, row.item_url) ?? `https://www.goofish.com/item?id=${encodeURIComponent(itemId)}`, observedAt, source: 'xianyu-cli' };
    return [{
      provider: 'xianyu' as const,
      itemId,
      title,
      description: evidence.description,
      priceMinor: evidence.priceMinor,
      wantCount: evidence.wantCount,
      browseCount: evidence.browseCount,
      collectCount: evidence.collectCount,
      soldCount: evidence.soldCount,
      url: evidence.url,
      observedAt,
      source: 'xianyu-cli',
      sourcePayloadDigest: digest(row),
      evidenceDigest: digest(evidence),
    }];
  });
  if (rows.length > 0 && listings.length === 0) throw new ExternalCommandError('INVALID_RESULT_SHAPE', 'xianyu-cli items did not contain recognizable listing fields');
  return listings;
}

export function parse1688Offers(payload: unknown, observedAt = new Date().toISOString(), limit = 50): SupplierOffer[] {
  return normalizeOffers(payload, '1688', '1688-cli', observedAt, limit);
}

export function parsePddOffers(payload: unknown, observedAt = new Date().toISOString(), limit = 50): SupplierOffer[] {
  return normalizeOffers(payload, 'pdd', 'dsh-shopping-mcp', observedAt, limit);
}

export function buildSourcingCandidates(demand: DemandListing[], offers: SupplierOffer[]): SourcingCandidate[] {
  return demand.flatMap(item => offers
    .map(offer => {
      const matchScore = tokenOverlap(item.title, offer.title);
      const estimatedProfitMinor = item.priceMinor !== undefined && offer.priceMinor !== undefined && offer.shippingMinor !== undefined
        ? item.priceMinor - offer.priceMinor - offer.shippingMinor
        : undefined;
      const estimatedMargin = estimatedProfitMinor !== undefined && item.priceMinor && item.priceMinor > 0
        ? estimatedProfitMinor / item.priceMinor
        : undefined;
      const riskFlags: string[] = [];
      const selectionReasons: string[] = [];
      const demandSignalScore = scoreDemandSignals(item);
      if ((item.wantCount ?? 0) >= 3) selectionReasons.push('WANT_COUNT_SIGNAL');
      if ((item.priceMinor ?? 0) >= 100_000) selectionReasons.push('HIGH_TICKET');
      if (hasBulkPurchaseIntent(item)) selectionReasons.push('BULK_PURCHASE_INTENT');
      if ((estimatedMargin ?? 0) >= 0.25) selectionReasons.push('PRICE_GAP');
      if (matchScore < 0.25) riskFlags.push('LOW_SPEC_MATCH');
      if (offer.priceMinor === undefined) riskFlags.push('SUPPLIER_PRICE_MISSING');
      if (offer.shippingMinor === undefined) riskFlags.push('SUPPLIER_SHIPPING_UNKNOWN');
      if (item.priceMinor === undefined) riskFlags.push('DEMAND_PRICE_MISSING');
      if (estimatedProfitMinor !== undefined && estimatedProfitMinor <= 0) riskFlags.push('NON_POSITIVE_GROSS_SPREAD');
      if (estimatedProfitMinor === undefined) riskFlags.push('GROSS_SPREAD_UNKNOWN');
      riskFlags.push('PLATFORM_AND_AFTERSALES_COSTS_EXCLUDED');
      if (offer.stock === undefined) riskFlags.push('SUPPLIER_STOCK_UNKNOWN');
      if (offer.stock === 0) riskFlags.push('SUPPLIER_OUT_OF_STOCK');
      if (offer.moq === undefined) riskFlags.push('SUPPLIER_MOQ_UNKNOWN');
      return { demand: item, offer, matchScore, demandSignalScore, selectionReasons, estimatedProfitMinor, estimatedMargin, status: estimatedProfitMinor === undefined ? 'insufficient_data' as const : 'review' as const, riskFlags };
    })
    .filter(candidate => candidate.matchScore >= 0.25))
    .sort((a, b) => b.demandSignalScore - a.demandSignalScore || b.matchScore - a.matchScore || (b.estimatedProfitMinor ?? Number.NEGATIVE_INFINITY) - (a.estimatedProfitMinor ?? Number.NEGATIVE_INFINITY));
}

function scoreDemandSignals(item: DemandListing): number {
  const wantScore = Math.min(50, Math.log1p(Math.max(0, item.wantCount ?? 0)) * 12);
  const collectScore = Math.min(15, Math.log1p(Math.max(0, item.collectCount ?? 0)) * 4);
  const soldScore = Math.min(10, Math.log1p(Math.max(0, item.soldCount ?? 0)) * 3);
  const ticketScore = Math.min(15, Math.log1p(Math.max(0, item.priceMinor ?? 0) / 10_000) * 4);
  const buyingIntentScore = hasBulkPurchaseIntent(item) ? 10 : 0;
  return Math.round(wantScore + collectScore + soldScore + ticketScore + buyingIntentScore);
}

function hasBulkPurchaseIntent(item: DemandListing): boolean {
  return /(?:批发|采购|一批|商用|餐饮|工程|工厂|厂家)/u.test(item.title + ' ' + (item.description ?? ''));
}

function parseJsonOutput(value: string): unknown {
  const trimmed = value.trim();
  if (!trimmed) throw new ExternalCommandError('EMPTY_OUTPUT', 'external sourcing command returned empty output');
  try { return JSON.parse(trimmed); } catch {
    const lines = trimmed.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
    const parsed = lines.map(line => { try { return JSON.parse(line); } catch { return undefined; } }).filter(value => value !== undefined);
    if (parsed.length > 0) return parsed;
    throw new ExternalCommandError('INVALID_JSON_OUTPUT', 'external sourcing command returned invalid JSON');
  }
}

function parseMcpToolOutput(payload: unknown): unknown {
  const result = record(payload);
  if (result.isError === true) throw new ExternalCommandError('MCP_TOOL_FAILED', 'PDD shopping MCP tool call returned an error');
  if (result.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content.map(record).map(item => item.text).find((value): value is string => typeof value === 'string' && Boolean(value.trim()));
  if (!text) return payload;
  try { return JSON.parse(text); } catch { return payload; }
}

function normalizeOffers(payload: unknown, provider: 'pdd' | '1688', source: string, observedAt: string, limit: number): SupplierOffer[] {
  const items = findArray(payload, 'items');
  const offerRows = findArray(payload, 'offers');
  const rows = items && items.length > 0 ? items : offerRows ?? items;
  if (!rows) throw new ExternalCommandError('INVALID_RESULT_SHAPE', `${provider} response did not contain an items or offers array`);
  const normalizedOffers = rows.slice(0, boundedLimit(limit)).flatMap(value => {
    const row = record(value);
    const externalId = stringValue(row.id, row.item_id, row.itemId, row.goods_id, row.offerId, row.offer_id);
    const title = stringValue(row.title, row.name);
    if (!externalId || !title) return [];
    const price = numberValue(row.price, row.price_min, row.min_price, row.current_price, record(row.price).min);
    const shipping = numberValue(row.shipping, row.shipping_fee, row.freight, row.delivery_fee);
    const evidence = { provider, externalId, title, priceMinor: yuanToMinor(price), shippingMinor: yuanToMinor(shipping), moq: integerValue(row.moq, row.min_order_quantity, row.minimum_order_quantity), stock: integerValue(row.stock, row.quantity, row.inventory), url: stringValue(row.url, row.item_url, row.detail_url, row.offer_url), observedAt, source };
    return [{ ...evidence, sourcePayloadDigest: digest(row), evidenceDigest: digest(evidence) }];
  });
  if (rows.length > 0 && normalizedOffers.length === 0) throw new ExternalCommandError('INVALID_RESULT_SHAPE', `${provider} rows did not contain recognizable offer fields`);
  return normalizedOffers;
}

function findArray(payload: unknown, key: string): unknown[] | undefined {
  if (Array.isArray(payload)) {
    for (const value of payload) {
      const result = findArray(value, key);
      if (result) return result;
    }
    return undefined;
  }
  const row = record(payload);
  if (Array.isArray(row[key])) return row[key] as unknown[];
  for (const nested of Object.values(row)) {
    if (nested && typeof nested === 'object') {
      const result = findArray(nested, key);
      if (result) return result;
    }
  }
  return undefined;
}

function boundedLimit(value: number): number { return Number.isInteger(value) ? Math.min(50, Math.max(1, value)) : 50; }

function record(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function stringValue(...values: unknown[]): string | undefined { for (const value of values) if (typeof value === 'string' && value.trim()) return value.trim(); for (const value of values) if (typeof value === 'number' && Number.isFinite(value)) return String(value); return undefined; }
function numberValue(...values: unknown[]): number | undefined { for (const value of values) { if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value; if (typeof value !== 'string' || !value.trim()) continue; const normalized = value.replace(/[^0-9.-]/g, ''); if (!/\d/u.test(normalized)) continue; const n = Number(normalized); if (Number.isFinite(n) && n >= 0) return n; } return undefined; }
function integerValue(...values: unknown[]): number | undefined { const value = numberValue(...values); return value === undefined ? undefined : Math.trunc(value); }
function yuanToMinor(value: number | undefined): number | undefined { return value === undefined ? undefined : Math.round(value * 100); }
function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }

function safeCommandEnvironment(): Record<string, string> {
  const names = process.platform === 'win32'
    ? ['APPDATA', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'PATH', 'PATHEXT', 'PROGRAMFILES', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'TMP', 'USERPROFILE', 'WINDIR']
    : ['HOME', 'LANG', 'LC_ALL', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'TMPDIR', 'USER'];
  return Object.fromEntries(names.flatMap(name => {
    const value = process.env[name];
    return value === undefined ? [] : [[name, value]];
  }));
}

function waitForChildClose(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => child.once('close', () => resolve()));
}

async function waitWithin(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<false>(resolve => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const closed = promise.then(() => true as const);
  const result = await Promise.race([closed, timedOut]);
  if (timer) clearTimeout(timer);
  return result;
}
function tokenOverlap(left: string, right: string): number {
  const a = new Set(tokenize(left));
  const b = new Set(tokenize(right));
  if (a.size === 0 || b.size === 0) return 0;
  let common = 0;
  for (const token of a) if (b.has(token)) common += 1;
  return common / Math.max(a.size, b.size);
}
function tokenize(value: string): string[] {
  const segments = value.toLowerCase().replace(/[，。、“”‘’（）()【】\[\]：:、/\-]/gu, ' ').split(/\s+/u).filter(Boolean);
  return segments.flatMap(segment => {
    if (!/[\u3400-\u9fff]/u.test(segment)) return segment.length >= 2 ? [segment] : [];
    const characters = Array.from(segment);
    if (characters.length === 1) return characters;
    return characters.slice(0, -1).map((character, index) => `${character}${characters[index + 1]}`);
  });
}
