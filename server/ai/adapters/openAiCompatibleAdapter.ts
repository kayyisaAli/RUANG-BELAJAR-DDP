import type {
  LiveProbeStatus,
  ProviderHealthStatus,
  ProviderId,
  ProviderLiveProbeResult,
  ProviderUsageSnapshot,
} from '../../../src/types/ai.ts';
import type {
  ClassifiedProviderError,
  LlmProviderAdapter,
  NormalizedLlmRequest,
  NormalizedLlmResponse,
  ProviderHealthCheckResult,
} from '../adapterTypes.ts';
import { redactErrorMessage } from '../pedagogy.ts';
import { getProviderDiscoveryEntry, isFreeTierEligibleModel } from '../providerRegistry.ts';
import { getProviderEnvVarStatuses, type QuotaIntelligenceEngine } from '../quotaEngine.ts';

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil((text || '').length / 3.8));
}

function getHeaderValue(
  headers: Headers | Record<string, string | null> | undefined,
  key: string
): string | null {
  if (!headers) return null;
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(key);
  }
  const map = headers as Record<string, string | null>;
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(map)) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}

function parseRateLimitHeaders(headers: Headers | Record<string, string | null> | undefined) {
  const remReqRaw =
    getHeaderValue(headers, 'x-ratelimit-remaining-requests') ||
    getHeaderValue(headers, 'x-ratelimit-remaining');
  const remTokRaw = getHeaderValue(headers, 'x-ratelimit-remaining-tokens');
  const resetReq =
    getHeaderValue(headers, 'x-ratelimit-reset-requests') ||
    getHeaderValue(headers, 'x-ratelimit-reset');
  const retryAfterRaw = getHeaderValue(headers, 'retry-after');

  const remainingRequests =
    remReqRaw !== null && Number.isFinite(Number(remReqRaw)) ? Number(remReqRaw) : null;
  const remainingTokens =
    remTokRaw !== null && Number.isFinite(Number(remTokRaw)) ? Number(remTokRaw) : null;
  const retryAfterSeconds =
    retryAfterRaw !== null && Number.isFinite(Number(retryAfterRaw))
      ? Math.max(1, Math.ceil(Number(retryAfterRaw)))
      : null;

  return {
    remainingRequests,
    remainingTokens,
    resetAt: resetReq || null,
    retryAfterSeconds,
  };
}

export interface OpenAiCompatibleConfig {
  providerId: Exclude<ProviderId, 'gemini'>;
  getCredentials: () => { apiKey: string; accountId?: string };
  fetchImpl?: typeof fetch;
}

export class OpenAiCompatibleAdapter implements LlmProviderAdapter {
  readonly providerId: Exclude<ProviderId, 'gemini'>;
  private readonly quotaEngine: QuotaIntelligenceEngine;
  private readonly getCredentials: () => { apiKey: string; accountId?: string };
  private readonly fetchImpl: typeof fetch;
  private cachedCloudflareAccountId: string | null = null;

  constructor(quotaEngine: QuotaIntelligenceEngine, config: OpenAiCompatibleConfig) {
    this.providerId = config.providerId;
    this.quotaEngine = quotaEngine;
    this.getCredentials = config.getCredentials;
    this.fetchImpl = config.fetchImpl || fetch;
  }

  isConfigured(): boolean {
    const discovery = getProviderDiscoveryEntry(this.providerId);
    if (!discovery.autoFallbackEligible) return false;
    const { apiKey } = this.getCredentials();
    if (!apiKey || apiKey.startsWith('MY_')) return false;
    return true;
  }

  private async resolveCloudflareAccountId(apiKey: string): Promise<string> {
    const { accountId } = this.getCredentials();
    if (accountId) return accountId;
    if (this.cachedCloudflareAccountId) return this.cachedCloudflareAccountId;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await this.fetchImpl(
        'https://api.cloudflare.com/client/v4/accounts?per_page=1',
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          signal: controller.signal,
        }
      );
      if (!res.ok) {
        const err = new Error(
          res.status === 401 || res.status === 403
            ? 'CLOUDFLARE_API_TOKEN tidak valid atau tidak memiliki izin membaca akun (tambahkan CLOUDFLARE_ACCOUNT_ID atau izin Account:Read).'
            : `Gagal menemukan CLOUDFLARE_ACCOUNT_ID otomatis (HTTP ${res.status}).`
        ) as Error & { status?: number };
        err.status = res.status;
        throw err;
      }
      const data = (await res.json()) as {
        success?: boolean;
        result?: Array<{ id?: string }>;
      };
      const discoveredId = (data.result?.[0]?.id || '').trim();
      if (!discoveredId) {
        const err = new Error(
          'CLOUDFLARE_ACCOUNT_ID tidak ditemukan pada token ini. Tambahkan CLOUDFLARE_ACCOUNT_ID di Settings > Secrets.'
        ) as Error & { status?: number };
        err.status = 403;
        throw err;
      }
      this.cachedCloudflareAccountId = discoveredId;
      return discoveredId;
    } finally {
      clearTimeout(timer);
    }
  }

  private async resolveEndpointUrl(apiKey: string): Promise<string> {
    const discovery = getProviderDiscoveryEntry(this.providerId);
    if (this.providerId === 'cloudflare') {
      const resolvedAccountId = await this.resolveCloudflareAccountId(apiKey);
      return discovery.endpointUrl.replace('{accountId}', encodeURIComponent(resolvedAccountId));
    }
    return discovery.endpointUrl;
  }

  private resolveModel(requestedModel?: string): string {
    const runtime = this.quotaEngine.getRuntimeStatus(this.providerId, this.isConfigured());
    const candidate = requestedModel || runtime.activeModel;
    if (!isFreeTierEligibleModel(this.providerId, candidate)) {
      throw new Error(
        `Model "${candidate}" pada ${this.providerId} diblokir karena bukan model Free-Tier yang terverifikasi.`
      );
    }
    return candidate;
  }

  private buildHeaders(apiKey: string): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    };
    if (this.providerId === 'openrouter') {
      headers['HTTP-Referer'] = process.env.APP_URL || 'https://ruangbareng.ui.ac.id';
      headers['X-Title'] = 'RuangBareng Fasilkom UI';
    }
    return headers;
  }

  private buildPayload(req: NormalizedLlmRequest, model: string, stream: boolean) {
    const messages = [
      { role: 'system', content: req.systemPrompt },
      ...req.messages.map((m) => ({
        role: m.role,
        content: m.content,
      })),
    ];

    return {
      model,
      messages,
      temperature: req.temperature ?? 0.35,
      ...(req.maxOutputTokens ? { max_tokens: req.maxOutputTokens } : {}),
      ...(req.responseFormatJson ? { response_format: { type: 'json_object' } } : {}),
      stream,
    };
  }

  private getCandidateFreeModels(requestedModel?: string): string[] {
    const primary = this.resolveModel(requestedModel);
    const allowlist = getProviderDiscoveryEntry(this.providerId).freeModelAllowlist;
    return [primary, ...allowlist.filter((m) => m !== primary)].filter((m) =>
      isFreeTierEligibleModel(this.providerId, m)
    );
  }

  async generateResponse(req: NormalizedLlmRequest): Promise<NormalizedLlmResponse> {
    if (!this.isConfigured()) {
      throw new Error(`Kredensial untuk ${this.providerId} belum dikonfigurasi.`);
    }

    const { apiKey } = this.getCredentials();
    const endpoint = await this.resolveEndpointUrl(apiKey);
    const modelsToTry = this.getCandidateFreeModels(req.model);

    let lastError: unknown;
    for (let idx = 0; idx < modelsToTry.length; idx += 1) {
      const model = modelsToTry[idx];
      const startMs = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), req.timeoutMs);
      const onParentAbort = () => controller.abort();
      req.signal?.addEventListener('abort', onParentAbort, { once: true });

      try {
        const response = await this.fetchImpl(endpoint, {
          method: 'POST',
          headers: this.buildHeaders(apiKey),
          body: JSON.stringify(this.buildPayload(req, model, false)),
          signal: controller.signal,
        });

        const rateHeaders = parseRateLimitHeaders(response.headers);

        if (!response.ok) {
          const errBody = await response.text().catch(() => '');
          const err = new Error(
            errBody || `HTTP ${response.status} dari ${this.providerId}`
          ) as Error & {
            status?: number;
            headers?: Headers;
          };
          err.status = response.status;
          err.headers = response.headers;
          throw err;
        }

        const data = (await response.json()) as {
          choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
        };

        const rawContent = data.choices?.[0]?.message?.content;
        const text = (
          Array.isArray(rawContent)
            ? rawContent.map((part) => part?.text || '').join('')
            : rawContent || ''
        ).trim();
        if (!text) {
          const emptyErr = new Error(
            `${this.providerId} mengembalikan respons kosong.`
          ) as Error & { emptyResponse?: boolean };
          emptyErr.emptyResponse = true;
          throw emptyErr;
        }

        const latencyMs = Date.now() - startMs;
        const promptTokensEstimate =
          data.usage?.prompt_tokens ??
          estimateTokens(req.systemPrompt + req.messages.map((m) => m.content).join('\n'));
        const completionTokensEstimate =
          data.usage?.completion_tokens ?? estimateTokens(text);

        return {
          providerId: this.providerId,
          model,
          text,
          latencyMs,
          promptTokensEstimate,
          completionTokensEstimate,
          totalTokensEstimate:
            data.usage?.total_tokens ?? promptTokensEstimate + completionTokensEstimate,
          rateLimitHeaders: rateHeaders,
        };
      } catch (err) {
        lastError = err;
        const classified = this.classifyError(err);
        const isEmptyResp = Boolean(
          typeof err === 'object' &&
            err !== null &&
            'emptyResponse' in err &&
            (err as { emptyResponse?: boolean }).emptyResponse
        );
        const canRetryAnotherModel =
          idx < modelsToTry.length - 1 &&
          !req.signal?.aborted &&
          (classified.category === 'MODEL_UNAVAILABLE' || isEmptyResp);
        if (!canRetryAnotherModel) {
          throw err;
        }
      } finally {
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onParentAbort);
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error(`Semua model gratis ${this.providerId} tidak tersedia.`);
  }

  async streamResponse(
    req: NormalizedLlmRequest,
    onChunk: (deltaText: string) => void
  ): Promise<NormalizedLlmResponse> {
    if (!this.isConfigured()) {
      throw new Error(`Kredensial untuk ${this.providerId} belum dikonfigurasi.`);
    }

    const model = this.resolveModel(req.model);
    const { apiKey } = this.getCredentials();
    const endpoint = await this.resolveEndpointUrl(apiKey);
    const startMs = Date.now();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), req.timeoutMs);
    const onParentAbort = () => controller.abort();
    req.signal?.addEventListener('abort', onParentAbort, { once: true });

    try {
      const response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: this.buildHeaders(apiKey),
        body: JSON.stringify(this.buildPayload(req, model, true)),
        signal: controller.signal,
      });

      const rateHeaders = parseRateLimitHeaders(response.headers);

      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        const err = new Error(
          errBody || `HTTP ${response.status} dari ${this.providerId}`
        ) as Error & {
          status?: number;
          headers?: Headers;
        };
        err.status = response.status;
        err.headers = response.headers;
        throw err;
      }

      if (!response.body) {
        throw new Error(`Stream body tidak tersedia dari ${this.providerId}.`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let aggregated = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') continue;
          try {
            const parsed = JSON.parse(payload) as {
              choices?: Array<{ delta?: { content?: string } }>;
            };
            const piece = parsed.choices?.[0]?.delta?.content || '';
            if (piece) {
              aggregated += piece;
              onChunk(piece);
            }
          } catch {
            // Ignore partial SSE comment/keepalive chunk
          }
        }
      }

      if (!aggregated.trim()) {
        throw new Error(`${this.providerId} stream selesai tanpa output.`);
      }

      const latencyMs = Date.now() - startMs;
      const promptTokensEstimate = estimateTokens(
        req.systemPrompt + req.messages.map((m) => m.content).join('\n')
      );
      const completionTokensEstimate = estimateTokens(aggregated);

      return {
        providerId: this.providerId,
        model,
        text: aggregated,
        latencyMs,
        promptTokensEstimate,
        completionTokensEstimate,
        totalTokensEstimate: promptTokensEstimate + completionTokensEstimate,
        rateLimitHeaders: rateHeaders,
      };
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onParentAbort);
    }
  }

  async checkHealth(): Promise<ProviderHealthCheckResult> {
    const startMs = Date.now();
    const configured = this.isConfigured();
    const status = this.getProviderStatus();
    if (!configured) {
      return {
        providerId: this.providerId,
        ok: false,
        status,
        latencyMs: 0,
        detail: `Environment variable (${getProviderDiscoveryEntry(this.providerId).requiredEnvVars.join(', ')}) belum diisi.`,
      };
    }
    return {
      providerId: this.providerId,
      ok: status === 'HEALTHY' || status === 'DEGRADED',
      status,
      latencyMs: Date.now() - startMs,
      detail: `Model aktif: ${this.quotaEngine.getRuntimeStatus(this.providerId, true).activeModel}`,
    };
  }

  async probeConnection(): Promise<ProviderLiveProbeResult> {
    const discovery = getProviderDiscoveryEntry(this.providerId);
    const envVars = getProviderEnvVarStatuses(this.providerId);
    const missingEnvVars = envVars.filter((e) => !e.optional && !e.present).map((e) => e.name);
    const checkedAt = new Date().toISOString();

    if (!this.isConfigured()) {
      const result: ProviderLiveProbeResult = {
        providerId: this.providerId,
        displayName: discovery.displayName,
        configured: false,
        ok: false,
        status: 'UNCONFIGURED',
        modelTested: null,
        latencyMs: 0,
        checkedAt,
        detail: `Secret belum tersedia (${missingEnvVars.join(', ')}). Dilewati otomatis.`,
        missingEnvVars,
        envVars,
      };
      this.quotaEngine.recordProbeResult(this.providerId, result);
      return result;
    }

    const activeModel = this.quotaEngine.getRuntimeStatus(this.providerId, true).activeModel;
    const startMs = Date.now();
    try {
      const res = await this.generateResponse({
        requestId: `probe-${this.providerId}-${Date.now()}`,
        systemPrompt: 'Respond concisely with OK.',
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        mode: 'ASK_ANYTHING',
        language: 'en',
        complexity: 'simple',
        maxOutputTokens: 256,
        temperature: 0,
        timeoutMs: 18_000,
      });
      this.quotaEngine.recordSuccess(this.providerId, {
        latencyMs: res.latencyMs,
        totalTokens: res.totalTokensEstimate,
        officialRemainingRequests: res.rateLimitHeaders?.remainingRequests ?? null,
        officialRemainingTokens: res.rateLimitHeaders?.remainingTokens ?? null,
        officialResetAt: res.rateLimitHeaders?.resetAt ?? null,
      });
      const result: ProviderLiveProbeResult = {
        providerId: this.providerId,
        displayName: discovery.displayName,
        configured: true,
        ok: true,
        status: 'VERIFIED_OK',
        modelTested: res.model,
        latencyMs: res.latencyMs,
        checkedAt: new Date().toISOString(),
        detail: `Koneksi API nyata berhasil menggunakan model ${res.model} (${res.latencyMs}ms).`,
        missingEnvVars: [],
        envVars,
      };
      this.quotaEngine.recordProbeResult(this.providerId, result);
      return result;
    } catch (err: unknown) {
      const classified = this.classifyError(err);
      this.quotaEngine.recordFailure(this.providerId, {
        category: classified.category,
        message: redactErrorMessage(classified.message),
        shouldApplyCooldown: classified.shouldApplyCooldown,
        cooldownSeconds: classified.cooldownSeconds,
        shouldTripCircuit: classified.shouldTripCircuit,
        isConfigError: classified.isConfigError,
      });
      const statusMap: Partial<Record<typeof classified.category, LiveProbeStatus>> = {
        AUTH_ERROR: 'AUTH_ERROR',
        RATE_LIMIT: 'RATE_LIMIT',
        QUOTA_EXHAUSTED: 'QUOTA_EXHAUSTED',
        PAYMENT_REQUIRED: 'PAYMENT_REQUIRED',
        MODEL_UNAVAILABLE: 'MODEL_UNAVAILABLE',
        TIMEOUT: 'TIMEOUT',
      };
      const result: ProviderLiveProbeResult = {
        providerId: this.providerId,
        displayName: discovery.displayName,
        configured: true,
        ok: false,
        status: statusMap[classified.category] || 'UPSTREAM_ERROR',
        modelTested: activeModel,
        latencyMs: Date.now() - startMs,
        checkedAt: new Date().toISOString(),
        detail: redactErrorMessage(classified.message),
        missingEnvVars: [],
        envVars,
      };
      this.quotaEngine.recordProbeResult(this.providerId, result);
      return result;
    }
  }

  classifyError(
    error: unknown,
    explicitHeaders?: Headers | Record<string, string | null>
  ): ClassifiedProviderError {
    const rawMsg =
      error instanceof Error ? error.message : String(error || `Unknown ${this.providerId} error`);
    const lower = rawMsg.toLowerCase();
    const errObj =
      typeof error === 'object' && error !== null
        ? (error as { status?: unknown; headers?: Headers | Record<string, string | null> })
        : {};
    const statusCandidate = Number(errObj.status);
    const rateInfo = parseRateLimitHeaders(explicitHeaders || errObj.headers);

    if (
      (error instanceof Error && error.name === 'AbortError') ||
      lower.includes('aborted') ||
      lower.includes('timeout') ||
      lower.includes('etimedout')
    ) {
      return {
        category: 'TIMEOUT',
        httpStatus: 504,
        retryable: true,
        shouldTripCircuit: false,
        shouldApplyCooldown: true,
        cooldownSeconds: 25,
        isConfigError: false,
        isContextTooLong: false,
        message: `Permintaan ke ${this.providerId} timeout.`,
      };
    }

    if (statusCandidate === 402 || lower.includes('payment required') || lower.includes('insufficient balance')) {
      return {
        category: 'PAYMENT_REQUIRED',
        httpStatus: 402,
        retryable: false,
        shouldTripCircuit: true,
        shouldApplyCooldown: true,
        cooldownSeconds: 3600,
        isConfigError: false,
        isContextTooLong: false,
        message: `${this.providerId} membutuhkan saldo berbayar (402) dan dinonaktifkan otomatis.`,
      };
    }

    if (
      statusCandidate === 401 ||
      statusCandidate === 403 ||
      lower.includes('invalid api key') ||
      lower.includes('unauthorized') ||
      lower.includes('authentication')
    ) {
      return {
        category: 'AUTH_ERROR',
        httpStatus: statusCandidate || 401,
        retryable: false,
        shouldTripCircuit: true,
        shouldApplyCooldown: true,
        cooldownSeconds: 300,
        isConfigError: true,
        isContextTooLong: false,
        message: `Kredensial ${this.providerId} ditolak (HTTP ${statusCandidate || 401}).`,
      };
    }

    if (
      statusCandidate === 429 ||
      lower.includes('rate limit') ||
      lower.includes('too many requests') ||
      lower.includes('quota')
    ) {
      const isDaily = lower.includes('daily') || lower.includes('per day') || lower.includes('rpd');
      return {
        category: isDaily ? 'QUOTA_EXHAUSTED' : 'RATE_LIMIT',
        httpStatus: 429,
        retryable: true,
        shouldTripCircuit: isDaily,
        shouldApplyCooldown: true,
        cooldownSeconds: rateInfo.retryAfterSeconds || (isDaily ? 900 : 60),
        isConfigError: false,
        isContextTooLong: false,
        message: `Batas kuota ${this.providerId} tercapai sementara (429).`,
      };
    }

    if (
      lower.includes('context_length_exceeded') ||
      lower.includes('maximum context length') ||
      lower.includes('prompt is too long') ||
      lower.includes('reduce the length')
    ) {
      return {
        category: 'CONTEXT_LENGTH',
        httpStatus: 400,
        retryable: true,
        shouldTripCircuit: false,
        shouldApplyCooldown: false,
        cooldownSeconds: 0,
        isConfigError: false,
        isContextTooLong: true,
        message: `Panjang konteks melebihi batas model ${this.providerId}.`,
      };
    }

    if (
      statusCandidate === 404 ||
      statusCandidate === 410 ||
      lower.includes('model_not_found') ||
      lower.includes('does not exist') ||
      lower.includes('model not found') ||
      lower.includes('no endpoints found') ||
      lower.includes('not available on') ||
      lower.includes('end of life') ||
      lower.includes('no longer available') ||
      lower.includes('decommissioned')
    ) {
      return {
        category: 'MODEL_UNAVAILABLE',
        httpStatus: statusCandidate === 410 ? 410 : 404,
        retryable: true,
        shouldTripCircuit: false,
        shouldApplyCooldown: true,
        cooldownSeconds: 60,
        isConfigError: false,
        isContextTooLong: false,
        message: `Model pada ${this.providerId} tidak tersedia atau sudah dihentikan (${statusCandidate === 410 ? 410 : 404}).`,
      };
    }

    if (statusCandidate === 400 || statusCandidate === 422) {
      return {
        category: 'INVALID_REQUEST',
        httpStatus: statusCandidate,
        retryable: false,
        shouldTripCircuit: false,
        shouldApplyCooldown: false,
        cooldownSeconds: 0,
        isConfigError: false,
        isContextTooLong: false,
        message: redactErrorMessage(rawMsg).slice(0, 220),
      };
    }

    if (statusCandidate >= 500 || lower.includes('econnreset') || lower.includes('bad gateway')) {
      return {
        category: 'UPSTREAM_5XX',
        httpStatus: statusCandidate || 503,
        retryable: true,
        shouldTripCircuit: false,
        shouldApplyCooldown: true,
        cooldownSeconds: 30,
        isConfigError: false,
        isContextTooLong: false,
        message: `Layanan upstream ${this.providerId} mengalami gangguan sementara (${statusCandidate || 503}).`,
      };
    }

    return {
      category: 'NETWORK_ERROR',
      httpStatus: Number.isFinite(statusCandidate) ? statusCandidate : 502,
      retryable: true,
      shouldTripCircuit: false,
      shouldApplyCooldown: true,
      cooldownSeconds: 25,
      isConfigError: false,
      isContextTooLong: false,
      message: rawMsg.slice(0, 220),
    };
  }

  getAvailableModels(): string[] {
    return [...getProviderDiscoveryEntry(this.providerId).freeModelAllowlist];
  }

  getUsage(): ProviderUsageSnapshot {
    return this.quotaEngine.getUsageSnapshot(this.providerId);
  }

  getRateLimits() {
    const entry = getProviderDiscoveryEntry(this.providerId);
    const usage = this.getUsage();
    return {
      ...entry.documentedCaps,
      officialRemainingRequests: usage.officialRemainingRequests,
      officialRemainingTokens: usage.officialRemainingTokens,
      officialResetAt: usage.officialResetAt,
    };
  }

  getProviderStatus(): ProviderHealthStatus {
    return this.quotaEngine.getRuntimeStatus(this.providerId, this.isConfigured()).health;
  }

  setCooldown(seconds: number, reason: string): void {
    this.quotaEngine.setCooldown(this.providerId, seconds, reason);
  }

  resetCooldown(): void {
    this.quotaEngine.resetCooldown(this.providerId, this.isConfigured());
  }
}

export function createDefaultExternalAdapters(
  quotaEngine: QuotaIntelligenceEngine
): OpenAiCompatibleAdapter[] {
  const configs: OpenAiCompatibleConfig[] = [
    {
      providerId: 'groq',
      getCredentials: () => ({ apiKey: (process.env.GROQ_API_KEY || '').trim() }),
    },
    {
      providerId: 'openrouter',
      getCredentials: () => ({ apiKey: (process.env.OPENROUTER_API_KEY || '').trim() }),
    },
    {
      providerId: 'cloudflare',
      getCredentials: () => ({
        apiKey: (process.env.CLOUDFLARE_API_TOKEN || '').trim(),
        accountId: (process.env.CLOUDFLARE_ACCOUNT_ID || '').trim(),
      }),
    },
    {
      providerId: 'nvidia',
      getCredentials: () => ({
        apiKey: (process.env.NVIDIA_NIM_API_KEY || process.env.NVIDIA_API_KEY || '').trim(),
      }),
    },
    {
      providerId: 'sambanova',
      getCredentials: () => ({ apiKey: (process.env.SAMBANOVA_API_KEY || '').trim() }),
    },
    {
      providerId: 'mistral',
      getCredentials: () => ({ apiKey: (process.env.MISTRAL_API_KEY || '').trim() }),
    },
    {
      providerId: 'cohere',
      getCredentials: () => ({ apiKey: (process.env.COHERE_API_KEY || '').trim() }),
    },
  ];

  return configs.map((cfg) => new OpenAiCompatibleAdapter(quotaEngine, cfg));
}
