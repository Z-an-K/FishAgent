import { useCallback, useEffect, useState } from 'react';
import { useAccountContext } from '../../../app/account-context';
import type { SourcingApi, SourcingCandidateVM } from '../api';
import type { ProductsApi } from '../../products/api';
import type { ProductVM } from '../../products/types';
import type { ProductPublishFormValues } from '../../products/product-publish';
import { yuanToMinor } from '../../products/product-publish';
import { ProductDrawer } from '../../products/components/ProductDrawer';
import { InputField } from '../../../shared/ui/InputField';
import './sourcing.css';

function money(value?: number): string { return value === undefined ? '—' : '¥' + (value / 100).toFixed(2); }
const MAX_SUPPLIER_QUOTE_AGE_MS = 15 * 60 * 1_000;
function supplierQuoteStale(candidate: SourcingCandidateVM): boolean {
  const observedAt = Date.parse(candidate.offer.observedAt);
  return !Number.isFinite(observedAt) || observedAt > Date.now() + 60_000 || Date.now() - observedAt > MAX_SUPPLIER_QUOTE_AGE_MS;
}
function publishLeaseExpired(candidate: SourcingCandidateVM): boolean {
  return candidate.activePublishLeaseExpiresAt === undefined || Date.parse(candidate.activePublishLeaseExpiresAt) <= Date.now();
}
function observedAtLabel(value: string | undefined): string {
  const time = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? '报价时间 ' + new Date(time).toLocaleString() : '报价时间未知';
}
function riskLabel(value: string): string {
  const labels: Record<string, string> = {
    PLATFORM_AND_AFTERSALES_COSTS_EXCLUDED: '未计平台费与售后成本',
    SUPPLIER_STOCK_UNKNOWN: '库存未知',
    SUPPLIER_OUT_OF_STOCK: '供应商缺货',
    SUPPLIER_MOQ_UNKNOWN: '起订量未知',
    LOW_SPEC_MATCH: '规格匹配偏低',
    SUPPLIER_PRICE_MISSING: '供应价缺失',
    SUPPLIER_SHIPPING_UNKNOWN: '运费未知',
    DEMAND_PRICE_MISSING: '闲鱼售价缺失',
    NON_POSITIVE_GROSS_SPREAD: '已知成本毛差非正数',
    GROSS_SPREAD_UNKNOWN: '已知成本毛差未知',
  };
  return labels[value] ?? value;
}
function selectionReason(value: string): string {
  const labels: Record<string, string> = {
    WANT_COUNT_SIGNAL: '我想要数较多',
    HIGH_TICKET: '高客单价',
    BULK_PURCHASE_INTENT: '批量采购意向',
    PRICE_GAP: '报价差较大',
  };
  return labels[value] ?? value;
}

export function SourcingPage({ api, productsApi }: { api: SourcingApi; productsApi: ProductsApi }) {
  const { currentAccountId, accountsLoading, accountsError } = useAccountContext();
  const [keyword, setKeyword] = useState('');
  const [items, setItems] = useState<SourcingCandidateVM[]>([]);
  const [phase, setPhase] = useState<'idle' | 'loading' | 'success' | 'empty' | 'error'>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const [active, setActive] = useState<{ candidate: SourcingCandidateVM; product: ProductVM } | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [reconcileCandidate, setReconcileCandidate] = useState<SourcingCandidateVM | null>(null);
  const [reconcileItemId, setReconcileItemId] = useState('');
  const load = useCallback(async () => { if (!currentAccountId) return; setPhase('loading'); setMessage(null); try { const result = await api.list(currentAccountId); setItems(result.items); setPhase(result.items.length ? 'success' : 'empty'); } catch (error) { setPhase('error'); setMessage(error instanceof Error ? error.message : '选品候选加载失败'); } }, [api, currentAccountId]);
  useEffect(() => { void load(); }, [load]);
  async function discover() { if (!currentAccountId || !keyword.trim()) return; setPhase('loading'); setMessage(null); try { const result = await api.discover(currentAccountId, keyword.trim(), 20); setItems(result.candidates); setPhase(result.candidates.length ? 'success' : 'empty'); } catch (error) { setPhase('error'); setMessage(error instanceof Error ? error.message : '需求发现失败'); } }
  async function refreshCandidate(candidate: SourcingCandidateVM) { if (!currentAccountId) return; setPhase('loading'); setMessage(null); try { const result = await api.discover(currentAccountId, candidate.keyword, 20); setItems(result.candidates); setPhase(result.candidates.length ? 'success' : 'empty'); if (!result.candidates.some((item) => item.id === candidate.id)) setMessage('本次未返回原供应商商品，请重新发现候选'); else setMessage('供应报价已刷新，请重新检查成本和草稿'); } catch (error) { setPhase('error'); setMessage(error instanceof Error ? error.message : '供应报价刷新失败'); } }
  async function action(candidate: SourcingCandidateVM, type: 'reject' | 'draft') { try { if (type === 'reject') { const updated = await api.reject(candidate.id, candidate.version); setItems((current) => current.map((item) => item.id === candidate.id ? updated : item)); setMessage('候选已拒绝'); } else { const result = await api.createDraft(candidate.id, candidate.version); const product = await productsApi.getDetail((result.product as ProductVM).id); setItems((current) => current.map((item) => item.id === candidate.id ? result.candidate : item)); setActive({ candidate: result.candidate, product }); } } catch (error) { setMessage(error instanceof Error ? error.message : '候选操作失败'); } }
  async function openDraft(candidate: SourcingCandidateVM) { if (!candidate.draftProductId) return; try { const product = await productsApi.getDetail(candidate.draftProductId); setActive({ candidate, product }); } catch (error) { setMessage(error instanceof Error ? error.message : '商品草稿加载失败'); } }
  async function reconcile(outcome: 'confirmed_published' | 'confirmed_not_published') { if (!reconcileCandidate) return; try { const result = await api.reconcile(reconcileCandidate.id, reconcileCandidate.version, outcome, reconcileItemId.trim() || undefined); setItems((current) => current.map((item) => item.id === result.candidate.id ? result.candidate : item)); setReconcileCandidate(null); setReconcileItemId(''); setMessage(outcome === 'confirmed_published' ? '已登记闲鱼商品并恢复后续商品/订单链路' : '已解锁草稿，可以重新检查后发布'); } catch (error) { setMessage(error instanceof Error ? error.message : '候选核验失败'); } }
  async function publish(candidate: SourcingCandidateVM, product: ProductVM, values: ProductPublishFormValues): Promise<boolean> {
    setPublishing(true);
    try {
      const result = await api.publish(candidate.id, { expectedCandidateVersion: candidate.version, draftProductId: product.id, expectedProductVersion: product.configVersion, accountId: values.accountId, title: values.title, description: values.description, categoryCode: values.categoryCode || undefined, priceMinor: yuanToMinor(values.priceYuan) ?? 0, originalPriceMinor: yuanToMinor(values.originalPriceYuan), postageMode: values.postageMode, postageMinor: yuanToMinor(values.postageYuan), location: values.location || undefined, specOverrides: values.specOverrides, attachments: values.attachments });
      setItems((current) => current.map((item) => item.id === candidate.id ? result.candidate : item)); setActive(null); setMessage('闲鱼发布成功，候选已关联商品 ' + result.itemId); return true;
    } catch (error) { const detail = error instanceof Error ? error.message : '发布请求失败'; setActive(null); await load(); setMessage(detail); return false; }
    finally { setPublishing(false); }
  }
  if (accountsLoading) return <section className="sourcing-page"><div className="sourcing-state">正在加载账号上下文…</div></section>;
  if (accountsError || !currentAccountId) return <section className="sourcing-page"><div className="sourcing-state sourcing-state-error">{accountsError ?? '请先选择一个闲鱼账号。'}</div></section>;
  return <section className="sourcing-page">
    <header className="sourcing-header"><div><p className="eyebrow">Demand sourcing / Review</p><h1>选品研究</h1><p>从闲鱼需求出发，对比 PDD 和 1688 报价。候选需要人工确认图片、文案、类目和物流后才能发布。</p></div><button className="btn ghost" type="button" onClick={() => void load()}>刷新</button></header>
    <div className="sourcing-search"><InputField aria-label="搜索需求关键词" value={keyword} onChange={(event) => setKeyword(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') void discover(); }} placeholder="例如：不锈钢操作台" /><button className="btn primary" type="button" onClick={() => void discover()} disabled={!keyword.trim() || phase === 'loading'}>{phase === 'loading' ? '查询中…' : '发现需求并比价'}</button></div>
    {message && <div className="sourcing-notice" role="status">{message}</div>}
    {phase === 'error' && <div className="sourcing-state sourcing-state-error" role="alert">{message ?? '选品请求失败'}</div>}
    {phase === 'empty' && <div className="sourcing-state">暂无候选。输入关键词后开始发现需求。</div>}
    {items.length > 0 && <div className="sourcing-table-wrap"><table className="sourcing-table"><thead><tr><th>闲鱼需求</th><th>供应报价</th><th>预估毛差</th><th>状态</th><th>操作</th></tr></thead><tbody>{items.map((candidate) => <tr key={candidate.id}><td><strong>{candidate.demand.title}</strong><small>想要 {candidate.demand.wantCount ?? '—'} · 售价 {money(candidate.demand.priceMinor)}</small><small>需求信号 {candidate.demandSignalScore === undefined ? '—' : candidate.demandSignalScore + '/100'}{candidate.selectionReasons?.length ? ' · ' + candidate.selectionReasons.map(selectionReason).join('、') : ''}</small></td><td><strong>{candidate.offer.provider.toUpperCase()} · {candidate.offer.title}</strong><small>商品 {money(candidate.offer.priceMinor)} · 运费 {money(candidate.offer.shippingMinor)}</small><small className={supplierQuoteStale(candidate) ? 'sourcing-risk' : undefined}>{supplierQuoteStale(candidate) ? '报价已过期，请刷新' : observedAtLabel(candidate.offer.observedAt)}</small></td><td>{candidate.estimatedProfitMinor === undefined ? <span className="sourcing-risk">数据不足</span> : <strong>{money(candidate.estimatedProfitMinor)}</strong>}<small>{candidate.riskFlags.length ? candidate.riskFlags.map(riskLabel).join('、') : '报价证据完整'}</small></td><td><span className={'sourcing-status sourcing-status-' + candidate.workflowStatus}>{candidate.workflowStatus === 'discovered' ? '待审核' : candidate.workflowStatus === 'rejected' ? '已拒绝' : candidate.workflowStatus === 'draft_created' ? '商品草稿' : candidate.workflowStatus === 'publishing' ? '发布中' : candidate.workflowStatus === 'publish_unknown' ? '发布待核验' : '已发布'}</span></td><td><div className="sourcing-actions">{candidate.workflowStatus === 'discovered' && <><button className="btn ghost btn-small" type="button" disabled={candidate.estimatedProfitMinor === undefined || candidate.estimatedProfitMinor <= 0 || supplierQuoteStale(candidate)} title={supplierQuoteStale(candidate) ? '报价已过期，请刷新比价结果' : candidate.estimatedProfitMinor === undefined || candidate.estimatedProfitMinor <= 0 ? '毛差未知或非正数，不能创建发布草稿' : undefined} onClick={() => void action(candidate, 'draft')}>编辑并发布</button><button className="btn ghost btn-small" type="button" onClick={() => void action(candidate, 'reject')}>拒绝</button><button className="btn ghost btn-small" type="button" disabled={phase === 'loading'} onClick={() => void refreshCandidate(candidate)}>刷新报价</button></>}{candidate.workflowStatus === 'draft_created' && <><button className="btn ghost btn-small" type="button" onClick={() => void openDraft(candidate)}>继续编辑</button><button className="btn ghost btn-small" type="button" disabled={phase === 'loading'} onClick={() => void refreshCandidate(candidate)}>刷新报价</button></>}{candidate.workflowStatus === 'publish_unknown' && <button className="btn warning btn-small" type="button" onClick={() => setReconcileCandidate(candidate)}>核验闲鱼结果</button>}{candidate.workflowStatus === 'publishing' && <button className="btn warning btn-small" type="button" disabled={!publishLeaseExpired(candidate)} title={publishLeaseExpired(candidate) ? '发布请求已超时，可人工核验闲鱼商品' : '等待发布租约到期后才能人工核验'} onClick={() => setReconcileCandidate(candidate)}>{publishLeaseExpired(candidate) ? '核验闲鱼结果' : '发布中'}</button>}</div></td></tr>)}</tbody></table></div>}
    {reconcileCandidate && <div className="sourcing-reconcile" role="dialog" aria-modal="true" aria-label="核验闲鱼发布结果"><div className="sourcing-reconcile-card"><h2>核验闲鱼发布结果</h2><p>先在当前闲鱼账号的商品列表确认结果。若已发布，请填写商品 ID。若确认未发布，草稿会恢复为可发布状态。</p><InputField aria-label="闲鱼商品 ID" value={reconcileItemId} onChange={(event) => setReconcileItemId(event.target.value)} placeholder="已发布时填写闲鱼商品 ID" /><div className="sourcing-actions"><button className="btn ghost" type="button" onClick={() => setReconcileCandidate(null)}>取消</button><button className="btn warning" type="button" disabled={!reconcileItemId.trim()} onClick={() => void reconcile('confirmed_published')}>已发布，关联商品</button><button className="btn primary" type="button" onClick={() => void reconcile('confirmed_not_published')}>确认未发布，解锁草稿</button></div></div></div>}
    {active && <ProductDrawer mode="edit" accountId={currentAccountId} product={active.product} error={null} saving={publishing} onClose={() => setActive(null)} onCreate={async () => false} onUpdate={async (productId, patch, configVersion) => { const updated = await productsApi.updateDraft(productId, patch, { configVersion }); setActive((value) => value ? { ...value, product: updated } : null); return true; }} onPublish={(values) => publish(active.candidate, active.product, values)} previewProduct={(values) => productsApi.previewProduct({ accountId: values.accountId, title: values.title, description: values.description, attachments: values.attachments })} optimizeDescription={async (input) => (await productsApi.optimizeDescription({ accountId: active.product.accountId, ...input })).description} />}
  </section>;
}
