import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

export type SourcingProvider = 'xianyu' | 'pdd' | '1688';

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
}

export interface SourcingCandidate {
  demand: DemandListing;
  offer: SupplierOffer;
  matchScore: number;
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
  run(command: string, args: string[], timeoutMs: number, input?: string): Promise<ExternalCommandResult>;
}

export class ExternalCommandError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'ExternalCommandError';
  }
}

export class SpawnExternalCommandRunner implements ExternalCommandRunner {
  async run(command: string, args: string[], timeoutMs: number, input?: string): Promise<ExternalCommandResult> {
    const normalizedCommand = command.trim();
    if (!normalizedCommand) throw new ExternalCommandError('COMMAND_NOT_CONFIGURED', 'external command is not configured');
    return new Promise((resolve, reject) => {
      const child = spawn(normalizedCommand, args, {
        shell: process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(normalizedCommand),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      const maxOutput = 2 * 1024 * 1024;
      const append = (target: 'stdout' | 'stderr', chunk: Buffer) => {
        if (target === 'stdout') stdout += chunk.toString('utf8');
        else stderr += chunk.toString('utf8');
        if (stdout.length > maxOutput || stderr.length > maxOutput) {
          child.kill();
          reject(new ExternalCommandError('OUTPUT_TOO_LARGE', 'external sourcing command output exceeded the limit'));
        }
      };
      child.stdout.on('data', chunk => append('stdout', Buffer.from(chunk)));
      child.stderr.on('data', chunk => append('stderr', Buffer.from(chunk)));
      if (input) child.stdin.write(input);
      child.stdin.end();
      const timer = setTimeout(() => {
        child.kill();
        reject(new ExternalCommandError('COMMAND_TIMEOUT', `external sourcing command timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      child.once('error', error => {
        clearTimeout(timer);
        reject(new ExternalCommandError('COMMAND_SPAWN_FAILED', error.message));
      });
      child.once('close', exitCode => {
        clearTimeout(timer);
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
  command?: string;
  args?: string[];
  timeoutMs: number;
}

export class XianyuCliDemandSource {
  constructor(private readonly config: ExternalSourceConfig, private readonly runner: ExternalCommandRunner = new SpawnExternalCommandRunner()) {}

  async search(keyword: string, limit: number): Promise<DemandListing[]> {
    const result = await this.runner.run(this.requireCommand(), [...(this.config.args ?? []), 'search', keyword, '--limit', String(limit), '--format', 'json'], this.config.timeoutMs);
    return parseXianyuListings(parseJsonOutput(result.stdout));
  }

  private requireCommand(): string {
    if (!this.config.command?.trim()) throw new ExternalCommandError('COMMAND_NOT_CONFIGURED', 'xianyu sourcing command is not configured');
    return this.config.command;
  }
}

export class Alibaba1688CliSupplierSource {
  constructor(private readonly config: ExternalSourceConfig, private readonly runner: ExternalCommandRunner = new SpawnExternalCommandRunner()) {}

  async search(keyword: string, limit: number): Promise<SupplierOffer[]> {
    const result = await this.runner.run(this.requireCommand(), [...(this.config.args ?? []), 'search', keyword, '--max', String(limit), '--json'], this.config.timeoutMs);
    return parse1688Offers(parseJsonOutput(result.stdout));
  }

  private requireCommand(): string {
    if (!this.config.command?.trim()) throw new ExternalCommandError('COMMAND_NOT_CONFIGURED', '1688 sourcing command is not configured');
    return this.config.command;
  }
}

export class PddShoppingMcpSource {
  constructor(private readonly config: ExternalSourceConfig, private readonly runner: ExternalCommandRunner = new SpawnExternalCommandRunner()) {}

  async search(keyword: string, limit: number): Promise<SupplierOffer[]> {
    const command = this.config.command?.trim();
    if (!command) throw new ExternalCommandError('COMMAND_NOT_CONFIGURED', 'PDD shopping MCP command is not configured');
    const input = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fishagent-sourcing', version: '0.1.0' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_products', arguments: { platform: 'pdd', keyword, limit } } }),
      '',
    ].join('\n');
    const result = await this.runner.run(command, this.config.args ?? [], this.config.timeoutMs, input);
    return parsePddOffers(parseMcpToolOutput(parseJsonOutput(result.stdout)));
  }
}

export function parseXianyuListings(payload: unknown, observedAt = new Date().toISOString()): DemandListing[] {
  const rows = arrayFrom(payload, 'items');
  return rows.flatMap(value => {
    const row = record(value);
    const itemId = stringValue(row.id, row.item_id, row.itemId, row.externalProductRef);
    const title = stringValue(row.title, row.name);
    if (!itemId || !title) return [];
    return [{
      provider: 'xianyu' as const,
      itemId,
      title,
      description: stringValue(row.description, row.desc),
      priceMinor: yuanToMinor(numberValue(row.price, row.price_yuan, row.current_price)),
      wantCount: integerValue(row.wants, row.wantCount, row.want_count),
      browseCount: integerValue(row.views, row.browseCount, row.browse_count),
      collectCount: integerValue(row.collected, row.collectCount, row.collect_count),
      soldCount: integerValue(row.soldCount, row.sold_count, row.sales),
      url: stringValue(row.url, row.detailUrl, row.item_url) ?? `https://www.goofish.com/item?id=${encodeURIComponent(itemId)}`,
      observedAt,
      source: 'xianyu-cli',
      sourcePayloadDigest: digest(row),
    }];
  });
}

export function parse1688Offers(payload: unknown, observedAt = new Date().toISOString()): SupplierOffer[] {
  return normalizeOffers(payload, '1688', '1688-cli', observedAt);
}

export function parsePddOffers(payload: unknown, observedAt = new Date().toISOString()): SupplierOffer[] {
  return normalizeOffers(payload, 'pdd', 'dsh-shopping-mcp', observedAt);
}

export function buildSourcingCandidates(demand: DemandListing[], offers: SupplierOffer[]): SourcingCandidate[] {
  return demand.flatMap(item => offers
    .map(offer => {
      const matchScore = tokenOverlap(item.title, offer.title);
      const shipping = offer.shippingMinor ?? 0;
      const estimatedProfitMinor = item.priceMinor !== undefined && offer.priceMinor !== undefined
        ? item.priceMinor - offer.priceMinor - shipping
        : undefined;
      const estimatedMargin = estimatedProfitMinor !== undefined && item.priceMinor && item.priceMinor > 0
        ? estimatedProfitMinor / item.priceMinor
        : undefined;
      const riskFlags: string[] = [];
      if (matchScore < 0.25) riskFlags.push('LOW_SPEC_MATCH');
      if (offer.priceMinor === undefined) riskFlags.push('SUPPLIER_PRICE_MISSING');
      if (item.priceMinor === undefined) riskFlags.push('DEMAND_PRICE_MISSING');
      if (offer.stock === undefined) riskFlags.push('SUPPLIER_STOCK_UNKNOWN');
      return { demand: item, offer, matchScore, estimatedProfitMinor, estimatedMargin, status: estimatedProfitMinor === undefined ? 'insufficient_data' as const : 'review' as const, riskFlags };
    })
    .filter(candidate => candidate.matchScore >= 0.25)
    .sort((a, b) => (b.estimatedProfitMinor ?? Number.NEGATIVE_INFINITY) - (a.estimatedProfitMinor ?? Number.NEGATIVE_INFINITY)));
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
  const messages = Array.isArray(payload) ? payload : [payload];
  const response = [...messages].reverse().map(record).find(message => record(message.result).content !== undefined);
  const result = response ? record(response.result) : record(payload);
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content.map(record).map(item => item.text).find((value): value is string => typeof value === 'string' && Boolean(value.trim()));
  if (!text) return payload;
  try { return JSON.parse(text); } catch { return payload; }
}

function normalizeOffers(payload: unknown, provider: 'pdd' | '1688', source: string, observedAt: string): SupplierOffer[] {
  const rows = arrayFrom(payload, 'items');
  return rows.flatMap(value => {
    const row = record(value);
    const externalId = stringValue(row.id, row.item_id, row.itemId, row.goods_id, row.offerId, row.offer_id);
    const title = stringValue(row.title, row.name);
    if (!externalId || !title) return [];
    const price = numberValue(row.price, row.price_min, row.min_price, row.current_price);
    const shipping = numberValue(row.shipping, row.shipping_fee, row.freight, row.delivery_fee);
    return [{ provider, externalId, title, priceMinor: yuanToMinor(price), shippingMinor: yuanToMinor(shipping), moq: integerValue(row.moq, row.min_order_quantity, row.minimum_order_quantity), stock: integerValue(row.stock, row.quantity, row.inventory), url: stringValue(row.url, row.item_url, row.detail_url, row.offer_url), observedAt, source, sourcePayloadDigest: digest(row) }];
  });
}

function arrayFrom(payload: unknown, key: string): unknown[] {
  if (Array.isArray(payload)) return payload.flatMap(value => arrayFrom(value, key));
  const row = record(payload);
  if (Array.isArray(row[key])) return row[key] as unknown[];
  for (const nested of Object.values(row)) {
    if (nested && typeof nested === 'object') {
      const result = arrayFrom(nested, key);
      if (result.length > 0) return result;
    }
  }
  return [];
}

function record(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function stringValue(...values: unknown[]): string | undefined { for (const value of values) if (typeof value === 'string' && value.trim()) return value.trim(); for (const value of values) if (typeof value === 'number' && Number.isFinite(value)) return String(value); return undefined; }
function numberValue(...values: unknown[]): number | undefined { for (const value of values) { const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value.replace(/[^0-9.-]/g, '')) : Number.NaN; if (Number.isFinite(n) && n >= 0) return n; } return undefined; }
function integerValue(...values: unknown[]): number | undefined { const value = numberValue(...values); return value === undefined ? undefined : Math.trunc(value); }
function yuanToMinor(value: number | undefined): number | undefined { return value === undefined ? undefined : Math.round(value * 100); }
function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function tokenOverlap(left: string, right: string): number {
  const a = new Set(tokenize(left));
  const b = new Set(tokenize(right));
  if (a.size === 0 || b.size === 0) return 0;
  let common = 0;
  for (const token of a) if (b.has(token)) common += 1;
  return common / Math.max(a.size, b.size);
}
function tokenize(value: string): string[] { return value.toLowerCase().replace(/[，。、“”‘’（）()【】\[\]：:、/\-]/gu, ' ').split(/\s+/u).filter(token => token.length >= 2); }
