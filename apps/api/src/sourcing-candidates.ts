import { ServiceError } from './services.js';
import type { Store, SourcingCandidateListResult, SourcingCandidateRecord, SourcingCandidateWorkflowStatus } from './domain.js';
import { SourcingService } from './sourcing.js';
import { ProductPublishService, type ProductPublishInput, type SourcingExternalPublishResult } from './product-publish.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_SUPPLIER_QUOTE_AGE_MS = 15 * 60 * 1_000;

export class SourcingCandidateService {
  constructor(private readonly store: Store, private readonly sourcing: SourcingService, private readonly publisher?: ProductPublishService, private readonly audit?: (input: { actorId: string; action: string; targetRef?: string; requestId: string; traceId: string; payload: unknown; accountId?: string }) => Promise<string>) {}

  async discover(input: { adminId: string; accountId: string; keyword: string; limit?: number; requestId?: string; traceId?: string }): Promise<{ preview: Awaited<ReturnType<SourcingService['preview']>>; candidates: SourcingCandidateRecord[] }> {
    this.requireUuid(input.accountId);
    await this.requireScope(input.adminId, input.accountId);
    const preview = await this.sourcing.preview({ keyword: input.keyword, limit: input.limit });
    const candidates = preview.candidates.map((candidate) => ({ ...candidate, sourceIdentity: candidate.demand.itemId + ':' + candidate.offer.provider + ':' + candidate.offer.externalId }));
    const saved = await this.store.upsertSourcingCandidates({ adminId: input.adminId, accountId: input.accountId, keyword: preview.keyword, candidates });
    await this.writeAudit({ adminId: input.adminId, accountId: input.accountId, action: 'sourcing.candidates.discovered', requestId: input.requestId ?? 'sourcing-discover', traceId: input.traceId ?? 'sourcing-discover', payload: { keyword: preview.keyword, candidateCount: saved.length } });
    return { preview, candidates: saved };
  }

  async list(input: { adminId: string; accountId: string; workflowStatus?: SourcingCandidateWorkflowStatus; page?: number; pageSize?: number }): Promise<SourcingCandidateListResult> {
    this.requireUuid(input.accountId);
    return this.store.listSourcingCandidates(input.adminId, input);
  }

  async get(adminId: string, candidateId: string): Promise<SourcingCandidateRecord> {
    this.requireUuid(candidateId);
    const candidate = await this.store.getSourcingCandidate(adminId, candidateId);
    if (!candidate) throw new ServiceError(404, 'NOT_FOUND', 'sourcing candidate not found');
    return candidate;
  }

  async reject(input: { adminId: string; candidateId: string; expectedVersion: number; requestId?: string; traceId?: string }): Promise<SourcingCandidateRecord> {
    this.requireUuid(input.candidateId);
    this.requireVersion(input.expectedVersion);
    const candidate = await this.store.rejectSourcingCandidate(input);
    if (!candidate) throw new ServiceError(404, 'NOT_FOUND', 'sourcing candidate not found');
    await this.writeAudit({ adminId: input.adminId, accountId: candidate.accountId, action: 'sourcing.candidate.rejected', targetRef: candidate.id, requestId: input.requestId ?? 'sourcing-review', traceId: input.traceId ?? 'sourcing-review', payload: { version: candidate.version } });
    return candidate;
  }

  async createDraft(input: { adminId: string; candidateId: string; expectedVersion: number; requestId?: string; traceId?: string }): Promise<{ candidate: SourcingCandidateRecord; product: Awaited<ReturnType<Store['getProduct']>> }> {
    this.requireUuid(input.candidateId);
    this.requireVersion(input.expectedVersion);
    const current = await this.get(input.adminId, input.candidateId);
    if (current.workflowStatus === 'discovered' && current.version !== input.expectedVersion) throw new ServiceError(409, 'SOURCING_CANDIDATE_VERSION_CONFLICT', '候选版本已变化，请重新加载');
    if (current.workflowStatus === 'discovered' && (current.estimatedProfitMinor === undefined || current.estimatedProfitMinor <= 0)) throw new ServiceError(409, 'SOURCING_CANDIDATE_PROFIT_GATE_FAILED', '候选利润未知或非正数，不能创建发布草稿');
    const result = await this.store.createProductDraftFromSourcingCandidate(input);
    if (!result) throw new ServiceError(404, 'NOT_FOUND', 'sourcing candidate not found');
    await this.writeAudit({ adminId: input.adminId, accountId: result.candidate.accountId, action: 'sourcing.candidate.draft_created', targetRef: result.candidate.id, requestId: input.requestId ?? 'sourcing-review', traceId: input.traceId ?? 'sourcing-review', payload: { productId: result.product.id, version: result.candidate.version } });
    return result;
  }

  async reconcile(input: { adminId: string; candidateId: string; expectedVersion: number; outcome: 'confirmed_published' | 'confirmed_not_published'; itemId?: string; requestId: string; traceId: string }): Promise<{ candidate: SourcingCandidateRecord; product: Awaited<ReturnType<Store['getProduct']>> }> {
    this.requireUuid(input.candidateId);
    this.requireVersion(input.expectedVersion);
    const result = await this.store.reconcileSourcingCandidatePublish(input);
    if (!result) throw new ServiceError(404, 'NOT_FOUND', 'sourcing candidate not found');
    await this.writeAudit({ adminId: input.adminId, accountId: result.candidate.accountId, action: 'sourcing.candidate.publish_reconciled', targetRef: result.candidate.id, requestId: input.requestId, traceId: input.traceId, payload: { outcome: input.outcome, itemId: input.outcome === 'confirmed_published' ? input.itemId : undefined } });
    return result;
  }

  async publish(input: { adminId: string; candidateId: string; expectedCandidateVersion: number; draftProductId: string; expectedProductVersion: number; publish: ProductPublishInput }): Promise<{ candidate: SourcingCandidateRecord; product: Awaited<ReturnType<Store['getProduct']>>; external: SourcingExternalPublishResult }> {
    this.requireUuid(input.candidateId);
    if (!this.publisher) throw new ServiceError(503, 'SOURCING_PUBLISH_UNAVAILABLE', 'product publisher is unavailable');
    this.requireVersion(input.expectedCandidateVersion); this.requireVersion(input.expectedProductVersion);
    const candidate = await this.get(input.adminId, input.candidateId);
    if (candidate.accountId !== input.publish.accountId || input.publish.adminId !== input.adminId) throw new ServiceError(403, 'FORBIDDEN', 'candidate and publish account scope differ');
    if (candidate.version !== input.expectedCandidateVersion) throw new ServiceError(409, 'SOURCING_CANDIDATE_VERSION_CONFLICT', '候选版本已变化，请重新加载');
    if (candidate.workflowStatus !== 'draft_created' || candidate.draftProductId !== input.draftProductId) throw new ServiceError(409, 'SOURCING_CANDIDATE_TRANSITION_INVALID', '候选当前状态不允许发布');
    if (candidate.estimatedProfitMinor === undefined || candidate.estimatedProfitMinor <= 0) throw new ServiceError(409, 'SOURCING_CANDIDATE_PROFIT_GATE_FAILED', '候选利润未知或非正数，不能通过选品流程发布');
    const supplierCostMinor = candidate.offer.priceMinor !== undefined && candidate.offer.shippingMinor !== undefined
      ? candidate.offer.priceMinor + candidate.offer.shippingMinor
      : undefined;
    if (supplierCostMinor === undefined || input.publish.priceMinor <= supplierCostMinor) throw new ServiceError(409, 'SOURCING_CANDIDATE_PROFIT_GATE_FAILED', '当前发布售价未高于已知供应商品价与运费，不能发布');
    this.requireFreshSupplierQuote(candidate);
    this.publisher.validateSourcingPublish(input.publish);
    const draft = await this.store.getProduct(input.adminId, input.draftProductId);
    if (!draft || draft.accountId !== candidate.accountId || draft.status !== 'draft' || draft.configVersion !== input.expectedProductVersion) throw new ServiceError(409, 'PRODUCT_VERSION_CONFLICT', '商品草稿版本已变化，请重新加载后发布');
    const previousPublish = draft.attributes.publish && typeof draft.attributes.publish === 'object' && !Array.isArray(draft.attributes.publish) ? draft.attributes.publish as Record<string, unknown> : {};
    const previousSourcing = draft.attributes.sourcing && typeof draft.attributes.sourcing === 'object' && !Array.isArray(draft.attributes.sourcing) ? draft.attributes.sourcing as Record<string, unknown> : {};
    const currentSourcing = { ...previousSourcing, candidateId: candidate.id, keyword: candidate.keyword, sourceIdentity: candidate.sourceIdentity, demand: candidate.demand, offer: candidate.offer, matchScore: candidate.matchScore, demandSignalScore: candidate.demandSignalScore, selectionReasons: candidate.selectionReasons, estimatedProfitMinor: candidate.estimatedProfitMinor, estimatedMargin: candidate.estimatedMargin, riskFlags: candidate.riskFlags };
    const savedDraft = await this.store.updateProduct({ adminId: input.adminId, productId: draft.id, expectedConfigVersion: draft.configVersion, patch: { title: input.publish.title.trim(), description: input.publish.description.trim(), categoryCode: input.publish.categoryCode, priceMinor: input.publish.priceMinor, attributes: { ...draft.attributes, sourcing: currentSourcing, publish: { ...previousPublish, originalPriceMinor: input.publish.originalPriceMinor, postageMode: input.publish.postageMode, postageMinor: input.publish.postageMinor, location: input.publish.location, pendingImageCount: input.publish.images.length, categoryCode: input.publish.categoryCode } } } });
    if (!savedDraft) throw new ServiceError(404, 'NOT_FOUND', '商品草稿不存在');
    const requestId = input.publish.requestId;
    const claimed = await this.store.claimSourcingCandidatePublish({ adminId: input.adminId, candidateId: input.candidateId, draftProductId: input.draftProductId, expectedCandidateVersion: input.expectedCandidateVersion, expectedProductVersion: savedDraft.configVersion, requestId });
    if (!claimed) throw new ServiceError(404, 'NOT_FOUND', 'candidate draft not found');
    let externalSucceeded = false;
    const renewLease = async () => {
      const renewed = await this.store.renewSourcingCandidatePublishLease({ adminId: input.adminId, candidateId: input.candidateId, requestId });
      if (!renewed) throw new ServiceError(409, 'SOURCING_PUBLISH_LEASE_LOST', '发布租约已丢失，请核验闲鱼结果后再继续');
    };
    const leaseHeartbeat = setInterval(() => { void renewLease().catch(() => undefined); }, 60_000);
    try {
      await renewLease();
      const external = await this.publisher.publishExternalForSourcing(input.publish, async () => {
        await renewLease();
        this.requireFreshSupplierQuote(candidate);
      });
      externalSucceeded = true;
      const completed = await this.store.completeSourcingCandidatePublish({ adminId: input.adminId, candidateId: input.candidateId, draftProductId: input.draftProductId, requestId, expectedProductVersion: savedDraft.configVersion + 1, itemId: external.itemId, title: external.title, description: external.description, categoryCode: external.category.catId, priceMinor: external.priceMinor, attributes: { ...savedDraft.attributes, ...external.attributes } });
      if (!completed) throw new ServiceError(409, 'SOURCING_PUBLISH_RECONCILIATION_REQUIRED', '闲鱼发布结果已返回，但本地关联未完成，请核验候选与商品');
      await this.publisher.auditSourcingPublished({ adminId: input.adminId, accountId: candidate.accountId, productId: completed.product.id, result: external, requestId, traceId: input.publish.traceId });
      return { ...completed, external };
    } catch (error) {
      const code = error instanceof ServiceError ? error.code : error instanceof Error ? error.message : 'SOURCING_PUBLISH_FAILED';
      const definitelyNotPublished = !externalSucceeded && ['VALIDATION_FAILED', 'ACCOUNT_REAUTH_REQUIRED', 'XIANYU_PUBLISH_FAILED', 'SOURCING_SUPPLIER_QUOTE_STALE', 'SOURCING_PUBLISH_LEASE_LOST'].includes(code);
      await this.store.finishSourcingCandidatePublish({ adminId: input.adminId, candidateId: input.candidateId, requestId, outcome: definitelyNotPublished ? 'retryable_failure' : 'unknown', failureCode: code });
      throw error;
    } finally { clearInterval(leaseHeartbeat); }
  }

  private async requireScope(adminId: string, accountId: string): Promise<void> {
    if (!(await this.store.hasAccountScope(adminId, accountId))) throw new ServiceError(403, 'FORBIDDEN', 'account scope required');
  }
  private async writeAudit(input: { adminId: string; accountId: string; action: string; targetRef?: string; requestId: string; traceId: string; payload: unknown }): Promise<void> {
    await this.audit?.({ actorId: input.adminId, accountId: input.accountId, action: input.action, targetRef: input.targetRef, requestId: input.requestId, traceId: input.traceId, payload: input.payload });
  }
  private requireUuid(value: string): void { if (!UUID_PATTERN.test(value)) throw new ServiceError(422, 'VALIDATION_FAILED', 'invalid UUID'); }
  private requireVersion(value: number): void { if (!Number.isSafeInteger(value) || value < 1) throw new ServiceError(422, 'VALIDATION_FAILED', 'expectedVersion must be a positive integer'); }
  private requireFreshSupplierQuote(candidate: SourcingCandidateRecord): void {
    const observedAt = Date.parse(candidate.offer.observedAt);
    if (!Number.isFinite(observedAt) || observedAt > Date.now() + 60_000 || Date.now() - observedAt > MAX_SUPPLIER_QUOTE_AGE_MS) throw new ServiceError(409, 'SOURCING_SUPPLIER_QUOTE_STALE', '供应报价已过期，请刷新比价结果后再发布');
  }
}
