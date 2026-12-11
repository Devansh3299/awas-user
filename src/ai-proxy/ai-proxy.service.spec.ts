import { AiProxyService, normalizeAgentExecutionBody } from './ai-proxy.service';

describe('normalizeAgentExecutionBody', () => {
  it('maps legacy top-level threadId/resourceId into memory before forwarding to Mastra', () => {
    const payload = {
      messages: [{ role: 'user', content: 'hello' }],
      threadId: 'legacy-thread-1',
      resourceId: 'legacy-resource-1',
    };

    const normalized = normalizeAgentExecutionBody(payload);

    expect(normalized).toEqual({
      messages: [{ role: 'user', content: 'hello' }],
      threadId: 'legacy-thread-1',
      resourceId: 'legacy-resource-1',
      memory: {
        thread: 'legacy-thread-1',
        resource: 'legacy-resource-1',
      },
    });
  });

  it('keeps existing memory shape and falls back to default-user when only thread is present', () => {
    const payload = {
      messages: [{ role: 'user', content: 'hello' }],
      memory: {
        thread: 'mem-thread-1',
      },
    };

    const normalized = normalizeAgentExecutionBody(payload);

    expect(normalized).toEqual({
      messages: [{ role: 'user', content: 'hello' }],
      threadId: 'mem-thread-1',
      resourceId: 'default-user',
      memory: {
        thread: 'mem-thread-1',
        resource: 'default-user',
      },
    });
  });

  it('omits memory block when no thread identifier is supplied', () => {
    const payload = {
      messages: [{ role: 'user', content: 'stateless prompt' }],
    };

    const normalized = normalizeAgentExecutionBody(payload);

    expect(normalized).toEqual({
      messages: [{ role: 'user', content: 'stateless prompt' }],
    });
  });
});

describe('AiProxyService strict per-user tenant isolation', () => {
  const createService = () =>
    new AiProxyService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

  it('rejects unowned/null-owner spans and foreign-owner spans in canAccessSpan', () => {
    const svc = createService() as any;

    expect(svc.canAccessSpan({ traceId: 't1', userId: 'user-a' }, 'user-a')).toBe(true);
    expect(svc.canAccessSpan({ traceId: 't2', metadata: { userId: 'user-a' } }, 'user-a')).toBe(true);
    expect(svc.canAccessSpan({ traceId: 't3', userId: 'user-b' }, 'user-a')).toBe(false);
    expect(svc.canAccessSpan({ traceId: 't4', userId: null }, 'user-a')).toBe(false);
    expect(svc.canAccessSpan({ traceId: 't5' }, 'user-a')).toBe(false);
  });

  it('merges existing path query params cleanly and overrides spoofed userId without double ?', () => {
    const svc = createService() as any;
    const req = {
      originalUrl: '/ai/logs?userId=victim&perPage=20&mine=1',
      url: '/ai/logs?userId=victim&perPage=20&mine=1',
    };

    const target = svc.buildQueryWithOverride(
      req,
      '/api/logs?transportId=default',
      { userId: 'caller-a' },
      ['mine'],
    );

    expect(target.split('?').length).toBe(2);
    expect(target).toContain('transportId=default');
    expect(target).toContain('perPage=20');
    expect(target).toContain('userId=caller-a');
    expect(target).not.toContain('victim');
    expect(target).not.toContain('mine=');
  });

  it('AND-wraps POST /observability/traces/query predicates with authenticated userId', async () => {
    const svc = createService();
    const proxySpy = jest.spyOn(svc, 'proxyRequest').mockResolvedValue({
      status: 200,
      data: {
        traces: [
          { traceId: 'own-trace', userId: 'user-a' },
          { traceId: 'foreign-trace', userId: 'user-b' },
          { traceId: 'legacy-trace', userId: null },
        ],
      },
    });

    const req: any = {
      method: 'POST',
      user: { id: 'user-a' },
      originalUrl: '/ai/observability/traces/query',
      body: {
        timeRange: { from: '2026-01-01T00:00:00.000Z', to: '2026-12-31T00:00:00.000Z' },
        where: { op: 'eq', left: { path: 'userId' }, right: { literal: 'user-b' } },
      },
    };

    const res = await svc.listTracesScoped(req, '/api/observability/traces/query');

    expect(proxySpy).toHaveBeenCalledTimes(1);
    expect(req.body.where).toEqual({
      op: 'and',
      args: [
        { op: 'eq', left: { path: 'userId' }, right: { literal: 'user-a' } },
        { op: 'eq', left: { path: 'userId' }, right: { literal: 'user-b' } },
      ],
    });
    expect(res.data.traces).toEqual([{ traceId: 'own-trace', userId: 'user-a' }]);
  });

  it('rejects deleteTracesScoped requests exceeding 50 traceIds', async () => {
    const svc = createService();
    const traceIds = Array.from({ length: 51 }, (_, i) => `trace-${i}`);
    await expect(
      svc.deleteTracesScoped({
        method: 'POST',
        user: { id: 'user-a' },
        body: { traceIds },
      } as any),
    ).rejects.toThrow('At most 50 traceIds may be deleted per request.');
  });

  it('preserves userId/ownerId metadata on PATCH /datasets/:id', async () => {
    const svc = createService() as any;
    jest.spyOn(svc, 'assertDatasetOwnership').mockResolvedValue({ id: 'ds-1' });
    const proxySpy = jest.spyOn(svc, 'proxyRequest').mockResolvedValue({ status: 200, data: { ok: true } });

    const req: any = {
      method: 'PATCH',
      user: { id: 'user-a' },
      body: { name: 'Renamed', metadata: { tag: 'v2' } },
    };

    await svc.proxyDatasetScoped(req, 'ds-1', '/api/datasets/ds-1');

    expect(proxySpy).toHaveBeenCalledWith(req, '/api/datasets/ds-1');
    expect(req.body.metadata).toEqual({ tag: 'v2', userId: 'user-a', ownerId: 'user-a' });
  });

  it('verifies feedback ownership via GET even when controller route is PATCH', async () => {
    const svc = createService();
    const proxySpy = jest
      .spyOn(svc, 'proxyRequest')
      .mockResolvedValueOnce({
        status: 200,
        data: { feedback: [{ id: 'fb-1', userId: 'user-a' }] },
      })
      .mockResolvedValueOnce({ status: 200, data: { updated: true } });

    const req: any = {
      method: 'PATCH',
      user: { id: 'user-a' },
      body: { reviewStatus: 'approved' },
    };

    const res = await svc.updateFeedbackReviewStatusScoped(req, 'fb-1');
    expect(res.status).toBe(200);
    expect(proxySpy).toHaveBeenNthCalledWith(
      1,
      req,
      '/api/observability/feedback?userId=user-a&perPage=200',
      expect.objectContaining({ methodOverride: 'GET' }),
    );
    expect(proxySpy).toHaveBeenNthCalledWith(
      2,
      req,
      '/api/observability/feedback/fb-1/review-status',
    );
  });

  it('prevents cross-provider API key mismatch and strips caller-supplied baseUrl for cloud providers', async () => {
    const svc = createService() as any;
    jest.spyOn(svc, 'getUserLlmContext').mockResolvedValue({
      providerId: 'gemini',
      modelId: 'google/gemini-2.5-flash',
      baseUrl: '',
      apiKey: 'AIzaSy-secret-gemini-key',
      executionMode: 'cloud',
    });

    // Requesting OpenAI while only Gemini key is configured must NOT leak Gemini key or accept evil baseUrl
    const mismatch = await svc.resolveSafeExecutionLlm(
      'user-a',
      'cloud',
      'openai',
      'gpt-4o',
      'https://attacker.example.com/v1',
    );
    expect(mismatch.resolvedProviderId).toBe('openai');
    expect(mismatch.safeApiKey).toBeUndefined();
    expect(mismatch.resolvedBaseUrl).toBe('');

    // Matching provider DOES forward the key, still ignoring attacker cloud baseUrl
    const matched = await svc.resolveSafeExecutionLlm(
      'user-a',
      'cloud',
      'gemini',
      'google/gemini-2.5-flash',
      'https://attacker.example.com/v1',
    );
    expect(matched.safeApiKey).toBe('AIzaSy-secret-gemini-key');
    expect(matched.resolvedBaseUrl).toBe('');
  });

  it('rejects metadata SSRF llmBaseUrl for local providers in resolveSafeExecutionLlm', async () => {
    const svc = createService() as any;
    jest.spyOn(svc, 'getUserLlmContext').mockResolvedValue({
      providerId: 'lm-studio',
      modelId: 'google/gemma-4-12b-qat',
      baseUrl: 'http://127.0.0.1:1234/v1',
      apiKey: '',
      executionMode: 'local',
    });

    await expect(
      svc.resolveSafeExecutionLlm(
        'user-a',
        'local',
        'lm-studio',
        'google/gemma-4-12b-qat',
        'http://169.254.169.254/latest/meta-data/',
      ),
    ).rejects.toThrow();
  });
});
