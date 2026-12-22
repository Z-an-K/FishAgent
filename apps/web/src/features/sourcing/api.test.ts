import { describe, expect, it } from 'vitest';
import { createSourcingApi } from './api';

describe('sourcing candidate API adapter', () => {
  it('preserves account scope when listing and discovering candidates', async () => {
    const calls: string[] = [];
    const api = createSourcingApi({
      async get<T>(path: string) { calls.push(path); return { success: true, data: { items: [], page: 1, pageSize: 50, total: 0, totalPages: 1 } } as T; },
      async post<T>(path: string, body?: unknown) { calls.push(path + ':' + JSON.stringify(body)); return { success: true, data: { candidates: [] } } as T; },
    });
    await api.list('account-1');
    await api.discover('account-1', '置物架');
    expect(calls[0]).toContain('accountId=account-1');
    expect(calls[1]).toContain('/api/v1/sourcing/candidates/discover');
    expect(calls[1]).toContain('置物架');
  });

  it('keeps external publishing behind the candidate review API and sends confirmed image files', async () => {
    let request: { path: string; body: unknown; init?: RequestInit } | undefined;
    const file = new File(['confirmed'], 'confirmed.png', { type: 'image/png' });
    const api = createSourcingApi({
      async get<T>() { return {} as T; },
      async post<T>(path: string, body?: unknown, init?: RequestInit) { request = { path, body, init }; return { success: true, data: { itemId: 'item-1', itemUrl: 'https://example.invalid/item-1', candidate: {}, product: {}, replay: { source: 'reference-project', steps: [] } } } as T; },
    });
    await api.publish('candidate-1', { accountId: 'account-1', expectedCandidateVersion: 3, draftProductId: 'product-1', expectedProductVersion: 4, title: '木架', description: '已核实', priceMinor: 19900, postageMode: 'free', attachments: [{ id: 'image-1', url: 'blob:image-1', name: file.name, mimeType: file.type, size: file.size, file }] });
    expect(request?.path).toBe('/api/v1/sourcing/candidates/candidate-1/publish');
    expect(request?.init?.headers).toMatchObject({ 'If-Match-Version': '4' });
    expect(request?.body).toBeInstanceOf(FormData);
    expect((request?.body as FormData).get('expectedCandidateVersion')).toBe('3');
    expect((request?.body as FormData).getAll('images')).toHaveLength(1);
  });
});
