import type { ProductPublishRequest, ProductPublishResultVM } from '../products/api';

export interface SourcingCandidateVM {
  id: string; accountId: string; keyword: string;
  workflowStatus: 'discovered' | 'rejected' | 'draft_created' | 'publishing' | 'publish_unknown' | 'published';
  version: number;
  activePublishLeaseExpiresAt?: string;
  demand: { title: string; priceMinor?: number; wantCount?: number; url?: string };
  offer: { provider: 'pdd' | '1688'; title: string; priceMinor?: number; shippingMinor?: number; observedAt: string; url?: string };
  matchScore: number; demandSignalScore?: number; selectionReasons?: string[]; estimatedProfitMinor?: number; estimatedMargin?: number; riskFlags: string[];
  draftProductId?: string; publishedProductId?: string; publishedItemId?: string; lastSeenAt: string;
}
interface Envelope<T> { success: boolean; data: T; error?: { code?: string }; message?: string; }
interface CandidateList { items: SourcingCandidateVM[]; page: number; pageSize: number; total: number; totalPages: number; }
export interface SourcingApi {
  list(accountId: string, status?: string): Promise<CandidateList>;
  discover(accountId: string, keyword: string, limit?: number): Promise<{ candidates: SourcingCandidateVM[] }>;
  reject(candidateId: string, version: number): Promise<SourcingCandidateVM>;
  createDraft(candidateId: string, version: number): Promise<{ candidate: SourcingCandidateVM; product: unknown }>;
  publish(candidateId: string, input: ProductPublishRequest & { expectedCandidateVersion: number; draftProductId: string; expectedProductVersion: number }): Promise<{ candidate: SourcingCandidateVM; product: unknown; itemId: string; itemUrl: string; replay: ProductPublishResultVM['replay'] }> ;
  reconcile(candidateId: string, version: number, outcome: 'confirmed_published' | 'confirmed_not_published', itemId?: string): Promise<{ candidate: SourcingCandidateVM; product: unknown }>;
}
export function createSourcingApi(transport: { get<T>(path: string): Promise<T>; post<T>(path: string, body?: unknown, init?: RequestInit): Promise<T> }): SourcingApi {
  const unwrap = <T,>(payload: T | Envelope<T>): T => (payload && typeof payload === 'object' && 'success' in (payload as object) ? (payload as Envelope<T>).data : payload as T);
  const key = (name: string) => 'sourcing-' + name + '-' + Date.now() + '-' + Math.random().toString(16).slice(2);
  return {
    async list(accountId, status) { const query = new URLSearchParams({ accountId, page: '1', pageSize: '50', ...(status ? { status } : {}) }); return unwrap(await transport.get<CandidateList | Envelope<CandidateList>>('/api/v1/sourcing/candidates?' + query)); },
    async discover(accountId, keyword, limit) { return unwrap(await transport.post<{ candidates: SourcingCandidateVM[] } | Envelope<{ candidates: SourcingCandidateVM[] }>>('/api/v1/sourcing/candidates/discover', { accountId, keyword, limit }, { headers: { 'Idempotency-Key': key('discover') } })); },
    async reject(candidateId, version) { return unwrap(await transport.post<SourcingCandidateVM | Envelope<SourcingCandidateVM>>('/api/v1/sourcing/candidates/' + encodeURIComponent(candidateId) + '/reject', {}, { headers: { 'Idempotency-Key': key('reject'), 'If-Match-Version': String(version) } })); },
    async createDraft(candidateId, version) { return unwrap(await transport.post<{ candidate: SourcingCandidateVM; product: unknown } | Envelope<{ candidate: SourcingCandidateVM; product: unknown }>>('/api/v1/sourcing/candidates/' + encodeURIComponent(candidateId) + '/draft', {}, { headers: { 'Idempotency-Key': key('draft'), 'If-Match-Version': String(version) } })); },
    async publish(candidateId, input) {
      const form = new FormData();
      form.set('accountId', input.accountId); form.set('draftProductId', input.draftProductId); form.set('expectedCandidateVersion', String(input.expectedCandidateVersion));
      form.set('title', input.title); form.set('description', input.description); form.set('categoryCode', input.categoryCode ?? ''); form.set('priceMinor', String(input.priceMinor));
      form.set('originalPriceMinor', input.originalPriceMinor === undefined ? '' : String(input.originalPriceMinor)); form.set('postageMode', input.postageMode); form.set('postageMinor', input.postageMinor === undefined ? '' : String(input.postageMinor));
      if (typeof input.location === 'string') form.set('location', JSON.stringify({ poiName: input.location })); else if (input.location) form.set('location', JSON.stringify(input.location));
      form.set('specOverrides', input.specOverrides?.length ? JSON.stringify(input.specOverrides) : '');
      for (const attachment of input.attachments) if (attachment.file) form.append('images', attachment.file, attachment.file.name);
      return unwrap(await transport.post<{ candidate: SourcingCandidateVM; product: unknown; itemId: string; itemUrl: string; replay: ProductPublishResultVM['replay'] } | Envelope<{ candidate: SourcingCandidateVM; product: unknown; itemId: string; itemUrl: string; replay: ProductPublishResultVM['replay'] }>>('/api/v1/sourcing/candidates/' + encodeURIComponent(candidateId) + '/publish', form, { headers: { 'Idempotency-Key': key('publish'), 'If-Match-Version': String(input.expectedProductVersion) } }));
    },
    async reconcile(candidateId, version, outcome, itemId) { return unwrap(await transport.post<{ candidate: SourcingCandidateVM; product: unknown } | Envelope<{ candidate: SourcingCandidateVM; product: unknown }>>('/api/v1/sourcing/candidates/' + encodeURIComponent(candidateId) + '/reconcile', { outcome, itemId }, { headers: { 'Idempotency-Key': key('reconcile'), 'If-Match-Version': String(version) } })); },
  };
}
