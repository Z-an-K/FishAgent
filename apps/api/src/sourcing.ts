import {
  Alibaba1688CliSupplierSource,
  buildSourcingCandidates,
  ExternalCommandError,
  PddShoppingMcpSource,
  type ExternalSourceConfig,
  type SourcingPreview,
  XianyuCliDemandSource,
} from './sourcing-external.js';

export const MAX_SOURCING_KEYWORD_LENGTH = 200;

export interface SourcingRuntimeConfig {
  xianyu: ExternalSourceConfig;
  supplier1688: ExternalSourceConfig;
  supplierPdd: ExternalSourceConfig;
}

export class SourcingService {
  private readonly xianyuSource: XianyuCliDemandSource;
  private readonly supplier1688Source: Alibaba1688CliSupplierSource;
  private readonly supplierPddSource: PddShoppingMcpSource;

  constructor(private readonly config: SourcingRuntimeConfig) {
    this.xianyuSource = new XianyuCliDemandSource(config.xianyu);
    this.supplier1688Source = new Alibaba1688CliSupplierSource(config.supplier1688);
    this.supplierPddSource = new PddShoppingMcpSource(config.supplierPdd);
  }

  async preview(input: { keyword: string; limit?: number }): Promise<SourcingPreview> {
    const keyword = input.keyword.trim();
    if (!keyword) throw new Error('SOURCING_KEYWORD_REQUIRED');
    if (keyword.length > MAX_SOURCING_KEYWORD_LENGTH) throw new Error('SOURCING_KEYWORD_TOO_LONG');
    const limit = Math.min(50, Math.max(1, Math.trunc(input.limit ?? 20)));
    const generatedAt = new Date().toISOString();
    const sources: SourcingPreview['sources'] = {
      xianyu: { configured: Boolean(this.config.xianyu.command?.trim()), status: 'not_configured' },
      pdd: { configured: Boolean(this.config.supplierPdd.command?.trim()), status: 'not_configured' },
      '1688': { configured: Boolean(this.config.supplier1688.command?.trim()), status: 'not_configured' },
    };
    const demand = await this.readDemand(keyword, limit, sources);
    const suppliers = await this.readSuppliers(keyword, limit, sources);
    return { keyword, generatedAt, demand, suppliers, candidates: buildSourcingCandidates(demand, suppliers), sources };
  }

  private async readDemand(keyword: string, limit: number, sources: SourcingPreview['sources']) {
    if (!this.config.xianyu.command?.trim()) return [];
    try {
      const rows = await this.xianyuSource.search(keyword, limit);
      sources.xianyu.status = 'ok';
      return rows;
    } catch (error) {
      sources.xianyu.status = 'failed';
      sources.xianyu.message = safeSourceError(error);
      return [];
    }
  }

  private async readSuppliers(keyword: string, limit: number, sources: SourcingPreview['sources']) {
    const tasks = [
      this.readSupplier('1688', sources, () => this.supplier1688Source.search(keyword, limit)),
      this.readSupplier('pdd', sources, () => this.supplierPddSource.search(keyword, limit)),
    ];
    const results = await Promise.all(tasks);
    return results.flat();
  }

  private async readSupplier(provider: '1688' | 'pdd', sources: SourcingPreview['sources'], read: () => Promise<Awaited<ReturnType<Alibaba1688CliSupplierSource['search']>>>) {
    if (provider === '1688' && !this.config.supplier1688.command?.trim()) return [];
    if (provider === 'pdd' && !this.config.supplierPdd.command?.trim()) return [];
    try {
      const rows = await read();
      sources[provider].status = 'ok';
      return rows;
    } catch (error) {
      sources[provider].status = error instanceof ExternalCommandError && error.code === 'PROVIDER_MOCK_MODE' ? 'not_configured' : 'failed';
      sources[provider].message = safeSourceError(error);
      return [];
    }
  }
}

function safeSourceError(error: unknown): string {
  if (error instanceof ExternalCommandError) return error.code;
  return error instanceof Error ? error.message : 'SOURCING_PROVIDER_FAILED';
}
