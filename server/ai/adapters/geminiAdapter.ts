import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import type {
  LiveProbeStatus,
  ProviderHealthStatus,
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

function parseRetryDelaySeconds(message: string): number | null {
  const retryMatch = message.match(/retry\s+in\s+(?:(\d+)h)?(?:(\d+)m)?([\d.]+)s/i);
  if (retryMatch) {
    const h = Number(retryMatch[1] || 0);
    const m = Number(retryMatch[2] || 0);
    const s = Number(retryMatch[3] || 0);
    const total = Math.ceil(h * 3600 + m * 60 + s);
    if (Number.isFinite(total) && total > 0) {
      return Math.min(total, 1800); // Cap local cooldown window at 30 minutes for re-probe
    }
  }
  return null;
}

export class GeminiProviderAdapter implements LlmProviderAdapter {
  readonly providerId = 'gemini' as const;
  private readonly quotaEngine: QuotaIntelligenceEngine;
  private readonly getApiKey: () => string;

  constructor(
    quotaEngine: QuotaIntelligenceEngine,
    getApiKey: () => string = () =>
      (process.env.GEMINI_API_KEY || process.env.API_KEY || '').trim()
  ) {
    this.quotaEngine = quotaEngine;
    this.getApiKey = getApiKey;
  }

  isConfigured(): boolean {
    const key = this.getApiKey();
    return Boolean(key && key !== 'MY_GEMINI_API_KEY');
  }

  private createClient(): GoogleGenAI {
    return new GoogleGenAI({
      apiKey: this.getApiKey(),
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }

  private resolveModel(requestedModel?: string): string {
    const runtime = this.quotaEngine.getRuntimeStatus('gemini', this.isConfigured());
    const candidate = requestedModel || runtime.activeModel || 'gemini-4-hydrogen';
    if (!isFreeTierEligibleModel('gemini', candidate)) {
      throw new Error(
        `Model Gemini "${candidate}" tidak diizinkan oleh kebijakan Free-Tier-Only (paid models blocked).`
      );
    }
    return candidate;
  }

  private buildContents(req: NormalizedLlmRequest) {
    const attachments = req.inlineAttachments?.length
      ? req.inlineAttachments
      : req.inlineAttachment
      ? [req.inlineAttachment]
      : [];

    if (attachments.length === 0) {
      return req.messages.map((m) => ({
        role: m.role === 'assistant' ? ('model' as const) : ('user' as const),
        parts: [{ text: m.content }],
      }));
    }

    let lastUserIndex = -1;
    for (let i = req.messages.length - 1; i >= 0; i -= 1) {
      if (req.messages[i].role === 'user') {
        lastUserIndex = i;
        break;
      }
    }

    return req.messages.map((m, idx) => {
      const parts: Array<
        { text: string } | { inlineData: { data: string; mimeType: string } }
      > = [];

      if (idx === lastUserIndex) {
        for (const att of attachments) {
          parts.push({
            inlineData: {
              data: att.base64Data,
              mimeType: att.mimeType,
            },
          });
        }
      }
      parts.push({ text: m.content });

      return {
        role: m.role === 'assistant' ? ('model' as const) : ('user' as const),
        parts,
      };
    });
  }

  private getCandidateFreeModels(requestedModel?: string): string[] {
    const primary = this.resolveModel(requestedModel);
    const allowlist = getProviderDiscoveryEntry('gemini').freeModelAllowlist;
    const ordered = [primary, ...allowlist.filter((m) => m !== primary)];
    return ordered.filter((m) => isFreeTierEligibleModel('gemini', m));
  }

  private isModelFallbackCandidate(error: unknown): boolean {
    const classified = this.classifyError(error);
    return (
      classified.category === 'UPSTREAM_5XX' ||
      classified.category === 'RATE_LIMIT' ||
      classified.category === 'QUOTA_EXHAUSTED' ||
      classified.category === 'TIMEOUT' ||
      classified.httpStatus === 404
    );
  }

  async generateResponse(req: NormalizedLlmRequest): Promise<NormalizedLlmResponse> {
    if (!this.isConfigured()) {
      throw new Error('GEMINI_API_KEY belum dikonfigurasi.');
    }

    const candidates = this.getCandidateFreeModels(req.model);
    const ai = this.createClient();
    const contents = this.buildContents(req);

    const thinkingLevel =
      req.complexity === 'reasoning' || req.complexity === 'math' || req.complexity === 'coding'
        ? ThinkingLevel.MEDIUM
        : ThinkingLevel.LOW;

    let lastError: unknown;
    for (let i = 0; i < candidates.length; i++) {
      const model = candidates[i];
      const startMs = Date.now();
      const controller = new AbortController();
      const perAttemptMs =
        i === 0 && candidates.length > 1
          ? Math.min(req.timeoutMs, 14_000)
          : req.timeoutMs;
      const timer = setTimeout(() => controller.abort(), perAttemptMs);
      const onParentAbort = () => controller.abort();
      req.signal?.addEventListener('abort', onParentAbort, { once: true });

      try {
        const response = await ai.models.generateContent({
          model,
          contents,
          config: {
            systemInstruction: req.systemPrompt,
            temperature: req.temperature ?? 0.35,
            ...(req.maxOutputTokens ? { maxOutputTokens: req.maxOutputTokens } : {}),
            ...(req.responseFormatJson ? { responseMimeType: 'application/json' } : {}),
            ...(model.includes('gemini-4') ? { thinkingConfig: { thinkingLevel } } : {}),
            abortSignal: controller.signal,
          },
        });

        const text = (response.text || '').trim();
        if (!text) {
          throw new Error('Gemini mengembalikan respons kosong.');
        }

        const latencyMs = Date.now() - startMs;
        const promptTokensEstimate = estimateTokens(
          req.systemPrompt + req.messages.map((m) => m.content).join('\n')
        );
        const completionTokensEstimate = estimateTokens(text);

        return {
          providerId: 'gemini',
          model,
          text,
          latencyMs,
          promptTokensEstimate,
          completionTokensEstimate,
          totalTokensEstimate: promptTokensEstimate + completionTokensEstimate,
        };
      } catch (err) {
        lastError = err;
        const hasNext = i < candidates.length - 1;
        if (!hasNext || req.signal?.aborted || !this.isModelFallbackCandidate(err)) {
          throw err;
        }
      } finally {
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onParentAbort);
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error('Semua model gratis Gemini sedang sibuk sementara.');
  }

  async streamResponse(
    req: NormalizedLlmRequest,
    onChunk: (deltaText: string) => void
  ): Promise<NormalizedLlmResponse> {
    if (!this.isConfigured()) {
      throw new Error('GEMINI_API_KEY belum dikonfigurasi.');
    }

    const candidates = this.getCandidateFreeModels(req.model);
    const ai = this.createClient();
    const contents = this.buildContents(req);

    let lastError: unknown;
    for (let i = 0; i < candidates.length; i++) {
      const model = candidates[i];
      const startMs = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), req.timeoutMs);
      const onParentAbort = () => controller.abort();
      req.signal?.addEventListener('abort', onParentAbort, { once: true });

      let aggregated = '';
      try {
        const stream = await ai.models.generateContentStream({
          model,
          contents,
          config: {
            systemInstruction: req.systemPrompt,
            temperature: req.temperature ?? 0.35,
            ...(req.maxOutputTokens ? { maxOutputTokens: req.maxOutputTokens } : {}),
            abortSignal: controller.signal,
          },
        });

        for await (const chunk of stream) {
          const piece = chunk.text || '';
          if (piece) {
            aggregated += piece;
            onChunk(piece);
          }
        }

        if (!aggregated.trim()) {
          throw new Error('Gemini stream berakhir tanpa teks.');
        }

        const latencyMs = Date.now() - startMs;
        const promptTokensEstimate = estimateTokens(
          req.systemPrompt + req.messages.map((m) => m.content).join('\n')
        );
        const completionTokensEstimate = estimateTokens(aggregated);

        return {
          providerId: 'gemini',
          model,
          text: aggregated,
          latencyMs,
          promptTokensEstimate,
          completionTokensEstimate,
          totalTokensEstimate: promptTokensEstimate + completionTokensEstimate,
        };
      } catch (err) {
        lastError = err;
        const hasNext = i < candidates.length - 1;
        if (
          aggregated.length > 0 ||
          !hasNext ||
          req.signal?.aborted ||
          !this.isModelFallbackCandidate(err)
        ) {
          throw err;
        }
      } finally {
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onParentAbort);
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error('Semua stream model gratis Gemini sedang sibuk sementara.');
  }

  async checkHealth(): Promise<ProviderHealthCheckResult> {
    const startMs = Date.now();
    if (!this.isConfigured()) {
      return {
        providerId: 'gemini',
        ok: false,
        status: 'UNAVAILABLE',
        latencyMs: 0,
        detail: 'GEMINI_API_KEY belum diatur di environment server.',
      };
    }
    const status = this.getProviderStatus();
    return {
      providerId: 'gemini',
      ok: status === 'HEALTHY' || status === 'DEGRADED',
      status,
      latencyMs: Date.now() - startMs,
      detail: `Model aktif: ${this.quotaEngine.getRuntimeStatus('gemini', true).activeModel}`,
    };
  }

  async probeConnection(): Promise<ProviderLiveProbeResult> {
    const discovery = getProviderDiscoveryEntry('gemini');
    const envVars = getProviderEnvVarStatuses('gemini');
    const missingEnvVars = envVars.filter((e) => !e.optional && !e.present).map((e) => e.name);
    const checkedAt = new Date().toISOString();

    if (!this.isConfigured()) {
      const result: ProviderLiveProbeResult = {
        providerId: 'gemini',
        displayName: discovery.displayName,
        configured: false,
        ok: false,
        status: 'UNCONFIGURED',
        modelTested: null,
        latencyMs: 0,
        checkedAt,
        detail: `Secret belum tersedia (${missingEnvVars.join(', ') || 'GEMINI_API_KEY'}). Dilewati otomatis.`,
        missingEnvVars,
        envVars,
      };
      this.quotaEngine.recordProbeResult('gemini', result);
      return result;
    }

    const activeModel = this.quotaEngine.getRuntimeStatus('gemini', true).activeModel;
    const startMs = Date.now();
    try {
      const res = await this.generateResponse({
        requestId: `probe-gemini-${Date.now()}`,
        systemPrompt: 'Respond briefly with OK.',
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        mode: 'ASK_ANYTHING',
        language: 'en',
        complexity: 'simple',
        maxOutputTokens: 12,
        temperature: 0,
        timeoutMs: 12_000,
      });
      this.quotaEngine.recordSuccess('gemini', {
        latencyMs: res.latencyMs,
        totalTokens: res.totalTokensEstimate,
      });
      const result: ProviderLiveProbeResult = {
        providerId: 'gemini',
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
      this.quotaEngine.recordProbeResult('gemini', result);
      return result;
    } catch (err: unknown) {
      const classified = this.classifyError(err);
      this.quotaEngine.recordFailure('gemini', {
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
        MODEL_UNAVAILABLE: 'MODEL_UNAVAILABLE',
        TIMEOUT: 'TIMEOUT',
      };
      const result: ProviderLiveProbeResult = {
        providerId: 'gemini',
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
      this.quotaEngine.recordProbeResult('gemini', result);
      return result;
    }
  }

  classifyError(error: unknown): ClassifiedProviderError {
    const rawMsg = error instanceof Error ? error.message : String(error || 'Unknown Gemini error');
    const lower = rawMsg.toLowerCase();
    const statusCandidate =
      typeof error === 'object' && error !== null && 'status' in error
        ? Number((error as { status?: unknown }).status)
        : NaN;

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
        cooldownSeconds: 20,
        isConfigError: false,
        isContextTooLong: false,
        message: 'Permintaan ke Gemini melewati batas waktu (timeout).',
      };
    }

    if (
      statusCandidate === 401 ||
      statusCandidate === 403 ||
      lower.includes('api_key_invalid') ||
      lower.includes('permission_denied') ||
      lower.includes('api key not valid')
    ) {
      return {
        category: 'AUTH_ERROR',
        httpStatus: statusCandidate || 403,
        retryable: false,
        shouldTripCircuit: true,
        shouldApplyCooldown: true,
        cooldownSeconds: 300,
        isConfigError: true,
        isContextTooLong: false,
        message: 'Kredensial GEMINI_API_KEY ditolak atau tidak valid.',
      };
    }

    if (rawMsg.includes('"limit":0') || rawMsg.includes('limit: 0')) {
      return {
        category: 'QUOTA_EXHAUSTED',
        httpStatus: 429,
        retryable: false,
        shouldTripCircuit: true,
        shouldApplyCooldown: true,
        cooldownSeconds: 600,
        isConfigError: false,
        isContextTooLong: false,
        message: 'Kuota gratis model Gemini ini bernilai 0 atau habis.',
      };
    }

    if (
      statusCandidate === 429 ||
      lower.includes('resource_exhausted') ||
      lower.includes('"code":429') ||
      lower.includes('rate limit')
    ) {
      const parsedDelay = parseRetryDelaySeconds(rawMsg);
      return {
        category: 'RATE_LIMIT',
        httpStatus: 429,
        retryable: true,
        shouldTripCircuit: false,
        shouldApplyCooldown: true,
        cooldownSeconds: parsedDelay || 60,
        isConfigError: false,
        isContextTooLong: false,
        message: 'Batas permintaan gratis Gemini (429) tercapai sementara.',
      };
    }

    if (
      lower.includes('token count exceeds') ||
      lower.includes('context length') ||
      lower.includes('too many tokens')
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
        message: 'Panjang percakapan melebihi batas konteks Gemini.',
      };
    }

    if (
      statusCandidate === 404 ||
      lower.includes('not_found') ||
      lower.includes('model not found') ||
      lower.includes('is not found for api version')
    ) {
      return {
        category: 'MODEL_UNAVAILABLE',
        httpStatus: 404,
        retryable: true,
        shouldTripCircuit: false,
        shouldApplyCooldown: true,
        cooldownSeconds: 60,
        isConfigError: false,
        isContextTooLong: false,
        message: 'Model Gemini yang dipilih tidak tersedia sementara (404).',
      };
    }

    if (statusCandidate === 400 || lower.includes('invalid_argument')) {
      return {
        category: 'INVALID_REQUEST',
        httpStatus: 400,
        retryable: false,
        shouldTripCircuit: false,
        shouldApplyCooldown: false,
        cooldownSeconds: 0,
        isConfigError: false,
        isContextTooLong: false,
        message: rawMsg.slice(0, 220),
      };
    }

    if (statusCandidate >= 500 || lower.includes('unavailable') || lower.includes('econnreset')) {
      return {
        category: 'UPSTREAM_5XX',
        httpStatus: statusCandidate || 503,
        retryable: true,
        shouldTripCircuit: false,
        shouldApplyCooldown: true,
        cooldownSeconds: 30,
        isConfigError: false,
        isContextTooLong: false,
        message: 'Layanan upstream Gemini sedang sibuk sementara (5xx).',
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
    return [...getProviderDiscoveryEntry('gemini').freeModelAllowlist];
  }

  getUsage(): ProviderUsageSnapshot {
    return this.quotaEngine.getUsageSnapshot('gemini');
  }

  getRateLimits() {
    const entry = getProviderDiscoveryEntry('gemini');
    const usage = this.getUsage();
    return {
      ...entry.documentedCaps,
      officialRemainingRequests: usage.officialRemainingRequests,
      officialRemainingTokens: usage.officialRemainingTokens,
      officialResetAt: usage.officialResetAt,
    };
  }

  getProviderStatus(): ProviderHealthStatus {
    return this.quotaEngine.getRuntimeStatus('gemini', this.isConfigured()).health;
  }

  setCooldown(seconds: number, reason: string): void {
    this.quotaEngine.setCooldown('gemini', seconds, reason);
  }

  resetCooldown(): void {
    this.quotaEngine.resetCooldown('gemini', this.isConfigured());
  }
}
