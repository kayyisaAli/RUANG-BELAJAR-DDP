import crypto from 'node:crypto';
import type {
  AdminAiOverviewResponse,
  AiTaskComplexity,
  AiTutorPublicStatus,
  LearningMode,
  OrchestratorErrorLogEntry,
  OrchestratorRuntimeConfig,
  ProviderDiscoveryEntry,
  ProviderId,
  ProviderLiveProbeResult,
  ProviderRuntimeStatus,
  TutorLanguage,
} from '../../src/types/ai.ts';
import type {
  ClassifiedProviderError,
  LlmProviderAdapter,
  NormalizedChatMessage,
  NormalizedLlmRequest,
} from './adapterTypes.ts';
import { GeminiProviderAdapter } from './adapters/geminiAdapter.ts';
import { createDefaultExternalAdapters } from './adapters/openAiCompatibleAdapter.ts';
import {
  buildPedagogicalSystemPrompt,
  classifyTaskComplexity,
  compressConversationHistory,
  redactErrorMessage,
  sanitizeOutgoingPromptText,
  validatePedagogicalOutput,
} from './pedagogy.ts';
import {
  GLOBAL_FREE_LLM_REGISTRY,
  getProviderDiscoveryEntry,
  isFreeTierEligibleModel,
} from './providerRegistry.ts';
import { QuotaIntelligenceEngine } from './quotaEngine.ts';

export class OrchestratorUnavailableError extends Error {
  readonly code = 'ALL_AI_PROVIDERS_UNAVAILABLE';
  readonly attemptedProviders: ProviderId[];
  readonly lastCategory?: string;

  constructor(
    message: string,
    attemptedProviders: ProviderId[],
    lastCategory?: string
  ) {
    super(message);
    this.name = 'OrchestratorUnavailableError';
    this.attemptedProviders = attemptedProviders;
    this.lastCategory = lastCategory;
  }
}

export class OrchestratorStreamInterruptedError extends Error {
  readonly code = 'STREAM_INTERRUPTED';
  readonly providerId: ProviderId;
  readonly partialText: string;

  constructor(providerId: ProviderId, partialText: string, message: string) {
    super(message);
    this.name = 'OrchestratorStreamInterruptedError';
    this.providerId = providerId;
    this.partialText = partialText;
  }
}

export interface OrchestratorGenerateInput {
  userId: string;
  idempotencyKey?: string;
  mode: LearningMode;
  language?: TutorLanguage;
  courseKode?: string;
  courseNama?: string;
  sharedMaterialsSummary?: string;
  messages: NormalizedChatMessage[];
  temperature?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
  preferredProvider?: ProviderId;
  preferredModel?: string;
  inlineAttachment?: {
    mimeType: string;
    base64Data: string;
  };
  inlineAttachments?: Array<{
    mimeType: string;
    base64Data: string;
  }>;
  requiresMultimodal?: boolean;
  attachedDocuments?: Array<{
    fileName: string;
    categoryLabel: string;
    extractedText: string;
  }>;
  responseFormatJson?: boolean;
  systemPromptOverride?: string;
}

export interface OrchestratorGenerateResult {
  ok: true;
  text: string;
  providerId: ProviderId;
  model: string;
  latencyMs: number;
  tokenEstimate: number;
  failoverApplied: boolean;
  attemptedProviders: ProviderId[];
  validationStatus: 'validated' | 'compressed_context';
  deduplicated?: boolean;
  requestId: string;
}

interface IdempotencyCacheEntry {
  expiresAtMs: number;
  promise?: Promise<OrchestratorGenerateResult>;
  result?: OrchestratorGenerateResult;
}

export interface RuangBarengAiOrchestratorOptions {
  quotaEngine?: QuotaIntelligenceEngine;
  adapters?: LlmProviderAdapter[];
  config?: Partial<OrchestratorRuntimeConfig>;
  sleepFn?: (ms: number) => Promise<void>;
  randomFn?: () => number;
}

export class RuangBarengAiOrchestrator {
  readonly quotaEngine: QuotaIntelligenceEngine;
  private readonly adapters = new Map<ProviderId, LlmProviderAdapter>();
  private readonly errorLogs: OrchestratorErrorLogEntry[] = [];
  private readonly idempotencyCache = new Map<string, IdempotencyCacheEntry>();
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly randomFn: () => number;
  private totalFailovers = 0;

  private config: OrchestratorRuntimeConfig = {
    autoFallbackEnabled: true,
    maxFailoverAttempts: 6,
    softQuotaThresholdRatio: 0.85,
    defaultTimeoutMs: 25_000,
    noPaidFallback: true,
  };

  constructor(options: RuangBarengAiOrchestratorOptions = {}) {
    this.quotaEngine = options.quotaEngine || new QuotaIntelligenceEngine();
    this.sleepFn =
      options.sleepFn || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.randomFn = options.randomFn || (() => Math.random());

    this.config = {
      ...this.config,
      ...this.quotaEngine.getPersistedGlobalConfig(),
      ...(options.config || {}),
      noPaidFallback: true, // Always locked
    };

    const adapterList = options.adapters || [
      new GeminiProviderAdapter(this.quotaEngine),
      ...createDefaultExternalAdapters(this.quotaEngine),
    ];

    for (const adapter of adapterList) {
      this.adapters.set(adapter.providerId, adapter);
      this.quotaEngine.syncConfiguredState(adapter.providerId, adapter.isConfigured());
    }
  }

  private getConfiguredMap(): Record<ProviderId, boolean> {
    const map = {} as Record<ProviderId, boolean>;
    for (const entry of GLOBAL_FREE_LLM_REGISTRY) {
      const adapter = this.adapters.get(entry.id);
      map[entry.id] = Boolean(entry.autoFallbackEligible && adapter?.isConfigured());
    }
    return map;
  }

  private pushErrorLog(entry: Omit<OrchestratorErrorLogEntry, 'id' | 'timestamp'>) {
    this.errorLogs.unshift({
      ...entry,
      id: `err-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
      message: redactErrorMessage(entry.message),
    });
    if (this.errorLogs.length > 100) {
      this.errorLogs.length = 100;
    }
  }

  private pruneIdempotencyCache() {
    const now = Date.now();
    for (const [k, v] of this.idempotencyCache.entries()) {
      if (v.expiresAtMs <= now) {
        this.idempotencyCache.delete(k);
      }
    }
  }

  private computeBackoffWithJitter(attemptIndex: number): number {
    const baseMs = 250 * Math.pow(2, attemptIndex);
    const jitter = Math.round(baseMs * 0.25 * this.randomFn());
    return Math.min(2000, baseMs + jitter);
  }

  getDiscoveryRegistry(): ProviderDiscoveryEntry[] {
    return GLOBAL_FREE_LLM_REGISTRY;
  }

  getProviderStatuses(): ProviderRuntimeStatus[] {
    const configuredMap = this.getConfiguredMap();
    return GLOBAL_FREE_LLM_REGISTRY.map((entry) =>
      this.quotaEngine.getRuntimeStatus(entry.id, configuredMap[entry.id])
    ).sort((a, b) => a.priority - b.priority);
  }

  getPublicStatus(): AiTutorPublicStatus {
    const statuses = this.getProviderStatuses().filter((s) => s.autoFallbackEligible);
    const configured = statuses.filter((s) => s.configured && s.enabled);
    const healthy = configured.filter(
      (s) => s.health === 'HEALTHY' && s.circuitBreaker !== 'OPEN'
    );
    const degradedCallable = configured.filter(
      (s) => s.health === 'DEGRADED' && s.circuitBreaker !== 'OPEN'
    );
    const inCooldown = configured.filter((s) => s.health === 'COOLDOWN');

    if (healthy.length > 0 && inCooldown.length === 0) {
      return {
        ok: true,
        assistantReady: true,
        activeProvidersCount: healthy.length,
        configuredProvidersCount: configured.length,
        statusLabel: 'AI siap',
        statusCode: 'READY',
      };
    }

    if (healthy.length > 0 || degradedCallable.length > 0) {
      return {
        ok: true,
        assistantReady: true,
        activeProvidersCount: healthy.length + degradedCallable.length,
        configuredProvidersCount: configured.length,
        statusLabel: 'Mengalihkan penyedia...',
        statusCode: 'DEGRADED',
      };
    }

    return {
      ok: true,
      assistantReady: false,
      activeProvidersCount: 0,
      configuredProvidersCount: configured.length,
      statusLabel: 'Sementara tidak tersedia',
      statusCode: 'UNAVAILABLE',
    };
  }

  getAdminOverview(): AdminAiOverviewResponse {
    const providers = this.getProviderStatuses();
    let healthyCount = 0;
    let configuredCount = 0;
    let degradedOrCooldownCount = 0;
    let unavailableOrErrorCount = 0;
    let totalRequests = 0;
    let totalTokensEstimated = 0;

    for (const p of providers) {
      if (p.configured) configuredCount += 1;
      if (p.health === 'HEALTHY') healthyCount += 1;
      else if (p.health === 'DEGRADED' || p.health === 'COOLDOWN') degradedOrCooldownCount += 1;
      else if (p.health === 'UNAVAILABLE' || p.health === 'CONFIGURATION_ERROR')
        unavailableOrErrorCount += 1;
      totalRequests += p.usage.totalRequests;
      totalTokensEstimated += p.usage.totalTokensUsed;
    }

    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      config: { ...this.config },
      providers,
      errorLogs: [...this.errorLogs],
      summary: {
        healthyCount,
        configuredCount,
        degradedOrCooldownCount,
        unavailableOrErrorCount,
        totalRequests,
        totalFailovers: this.totalFailovers,
        totalTokensEstimated,
      },
    };
  }

  updateGlobalConfig(patch: Partial<Omit<OrchestratorRuntimeConfig, 'noPaidFallback'>>) {
    if (typeof patch.autoFallbackEnabled === 'boolean') {
      this.config.autoFallbackEnabled = patch.autoFallbackEnabled;
    }
    if (typeof patch.maxFailoverAttempts === 'number') {
      this.config.maxFailoverAttempts = Math.max(1, Math.min(10, Math.round(patch.maxFailoverAttempts)));
    }
    if (typeof patch.softQuotaThresholdRatio === 'number') {
      this.config.softQuotaThresholdRatio = Math.max(
        0.5,
        Math.min(0.99, patch.softQuotaThresholdRatio)
      );
    }
    if (typeof patch.defaultTimeoutMs === 'number') {
      this.config.defaultTimeoutMs = Math.max(5000, Math.min(60_000, Math.round(patch.defaultTimeoutMs)));
    }
    this.config.noPaidFallback = true;
    this.quotaEngine.saveGlobalConfig({
      autoFallbackEnabled: this.config.autoFallbackEnabled,
      maxFailoverAttempts: this.config.maxFailoverAttempts,
      softQuotaThresholdRatio: this.config.softQuotaThresholdRatio,
      defaultTimeoutMs: this.config.defaultTimeoutMs,
    });
  }

  updateProviderConfig(
    providerId: ProviderId,
    patch: { enabled?: boolean; priority?: number; activeModel?: string }
  ) {
    const adapter = this.adapters.get(providerId);
    const configured = Boolean(adapter?.isConfigured());
    if (typeof patch.priority === 'number') {
      this.quotaEngine.setProviderPriority(providerId, patch.priority);
    }
    if (typeof patch.activeModel === 'string' && patch.activeModel.trim()) {
      this.quotaEngine.setProviderActiveModel(providerId, patch.activeModel.trim());
    }
    if (typeof patch.enabled === 'boolean') {
      this.quotaEngine.setProviderEnabled(providerId, patch.enabled, configured);
    }
  }

  resetProviderCooldown(providerId: ProviderId) {
    const adapter = this.adapters.get(providerId);
    const configured = Boolean(adapter?.isConfigured());
    this.quotaEngine.resetCooldown(providerId, configured);
  }

  async testConnections(targetProviderId?: ProviderId): Promise<ProviderLiveProbeResult[]> {
    const entries = targetProviderId
      ? GLOBAL_FREE_LLM_REGISTRY.filter((e) => e.id === targetProviderId)
      : GLOBAL_FREE_LLM_REGISTRY.filter((e) => e.autoFallbackEligible);

    const results = await Promise.all(
      entries.map(async (entry) => {
        const adapter = this.adapters.get(entry.id);
        if (!adapter) {
          const check: ProviderLiveProbeResult = {
            providerId: entry.id,
            displayName: entry.displayName,
            configured: false,
            ok: false,
            status: 'UNCONFIGURED',
            modelTested: null,
            latencyMs: 0,
            checkedAt: new Date().toISOString(),
            detail: 'Adapter tidak aktif.',
            missingEnvVars: entry.requiredEnvVars,
            envVars: entry.requiredEnvVars.map((name) => ({ name, present: false })),
          };
          this.quotaEngine.recordProbeResult(entry.id, check);
          return check;
        }
        if (typeof adapter.probeConnection === 'function') {
          const probeRes = await adapter.probeConnection();
          if (!probeRes.ok && probeRes.configured) {
            this.pushErrorLog({
              providerId: entry.id,
              model: probeRes.modelTested || entry.defaultModels[0] || 'unknown',
              category:
                probeRes.status === 'AUTH_ERROR'
                  ? 'AUTH_ERROR'
                  : probeRes.status === 'RATE_LIMIT'
                  ? 'RATE_LIMIT'
                  : probeRes.status === 'QUOTA_EXHAUSTED'
                  ? 'QUOTA_EXHAUSTED'
                  : probeRes.status === 'MODEL_UNAVAILABLE'
                  ? 'MODEL_UNAVAILABLE'
                  : probeRes.status === 'TIMEOUT'
                  ? 'TIMEOUT'
                  : 'UPSTREAM_5XX',
              message: probeRes.detail,
              requestId: `probe-${Date.now()}`,
            });
          }
          return probeRes;
        }
        const health = await adapter.checkHealth();
        return {
          providerId: entry.id,
          displayName: entry.displayName,
          configured: adapter.isConfigured(),
          ok: health.ok,
          status: health.ok ? 'VERIFIED_OK' : 'UNCONFIGURED',
          modelTested: null,
          latencyMs: health.latencyMs,
          checkedAt: new Date().toISOString(),
          detail: redactErrorMessage(health.detail),
          missingEnvVars: adapter.isConfigured() ? [] : entry.requiredEnvVars,
          envVars: [],
        } satisfies ProviderLiveProbeResult;
      })
    );

    return results;
  }

  private prepareNormalizedRequest(
    input: OrchestratorGenerateInput,
    forceCompress = false
  ): {
    request: NormalizedLlmRequest;
    complexity: AiTaskComplexity;
    wasCompressed: boolean;
  } {
    const language: TutorLanguage = input.language === 'en' ? 'en' : 'id';
    const lastUserText =
      [...input.messages].reverse().find((m) => m.role === 'user')?.content || '';
    const hasInline = Boolean(
      input.inlineAttachment || (input.inlineAttachments && input.inlineAttachments.length > 0)
    );
    const requiresMultimodal = input.requiresMultimodal ?? hasInline;
    const complexity = classifyTaskComplexity({
      mode: input.mode,
      promptText: lastUserText,
      hasAttachment: requiresMultimodal,
    });

    const systemPrompt =
      input.systemPromptOverride ||
      buildPedagogicalSystemPrompt({
        mode: input.mode,
        language,
        courseKode: input.courseKode,
        courseNama: input.courseNama,
        sharedMaterialsSummary: input.sharedMaterialsSummary,
        attachedDocuments: input.attachedDocuments,
        maxDocumentContextChars: forceCompress ? 3500 : 14_000,
      });

    const sanitizedMsgs: NormalizedChatMessage[] = input.messages.map((m) => ({
      role: m.role,
      content: sanitizeOutgoingPromptText(m.content),
    }));

    const maxChars = forceCompress ? 4000 : 12_000;
    const { messages: preparedMessages, compressed } = compressConversationHistory(
      sanitizedMsgs,
      maxChars
    );

    const requestId = `req-${crypto.randomUUID().slice(0, 12)}`;
    return {
      request: {
        requestId,
        systemPrompt,
        messages: preparedMessages,
        mode: input.mode,
        language,
        complexity,
        temperature: input.temperature,
        maxOutputTokens: input.maxOutputTokens,
        timeoutMs: input.timeoutMs || this.config.defaultTimeoutMs,
        inlineAttachment: input.inlineAttachment,
        inlineAttachments: input.inlineAttachments,
        responseFormatJson: input.responseFormatJson,
      },
      complexity,
      wasCompressed: compressed,
    };
  }

  async generate(input: OrchestratorGenerateInput): Promise<OrchestratorGenerateResult> {
    this.pruneIdempotencyCache();
    const dedupKey = input.idempotencyKey
      ? `${input.userId}:${input.idempotencyKey}`
      : null;

    if (dedupKey) {
      const cached = this.idempotencyCache.get(dedupKey);
      if (cached) {
        if (cached.result) {
          return { ...cached.result, deduplicated: true };
        }
        if (cached.promise) {
          const awaited = await cached.promise;
          return { ...awaited, deduplicated: true };
        }
      }
    }

    const workPromise = this.executeGenerate(input);
    if (dedupKey) {
      this.idempotencyCache.set(dedupKey, {
        expiresAtMs: Date.now() + 5 * 60 * 1000,
        promise: workPromise,
      });
    }

    try {
      const result = await workPromise;
      if (dedupKey) {
        this.idempotencyCache.set(dedupKey, {
          expiresAtMs: Date.now() + 5 * 60 * 1000,
          result,
        });
      }
      return result;
    } catch (err) {
      if (dedupKey) {
        this.idempotencyCache.delete(dedupKey);
      }
      throw err;
    }
  }

  private async executeGenerate(
    input: OrchestratorGenerateInput
  ): Promise<OrchestratorGenerateResult> {
    const prepared = this.prepareNormalizedRequest(input, false);
    const configuredMap = this.getConfiguredMap();
    const estimatedPromptTokens = Math.ceil(
      (prepared.request.systemPrompt.length +
        prepared.request.messages.reduce((s, m) => s + m.content.length, 0)) /
        3.8
    );

    // Block explicitly requested paid model immediately
    if (input.preferredProvider && input.preferredModel) {
      if (!isFreeTierEligibleModel(input.preferredProvider, input.preferredModel)) {
        throw new OrchestratorUnavailableError(
          `Model berbayar "${input.preferredModel}" diblokir oleh kebijakan Free-Tier-Only.`,
          [],
          'INVALID_REQUEST'
        );
      }
    }

    const hasInline = Boolean(
      input.inlineAttachment || (input.inlineAttachments && input.inlineAttachments.length > 0)
    );
    const requiresMultimodal = input.requiresMultimodal ?? hasInline;

    const candidates = this.quotaEngine.selectCandidateProviders(configuredMap, {
      complexity: prepared.complexity,
      needsIndonesian: (input.language || 'id') === 'id',
      requiresMultimodal,
      requiresJson: input.responseFormatJson,
      estimatedPromptTokens,
      softQuotaThresholdRatio: this.config.softQuotaThresholdRatio,
      preferredProvider: input.preferredProvider,
    });

    if (candidates.length === 0) {
      throw new OrchestratorUnavailableError(
        'Semua penyedia AI gratis sedang sibuk, dalam cooldown, atau belum dikonfigurasi.',
        [],
        'UNAVAILABLE'
      );
    }

    const maxProviders = this.config.autoFallbackEnabled
      ? Math.min(candidates.length, this.config.maxFailoverAttempts)
      : 1;

    const attemptedProviders: ProviderId[] = [];
    let lastError: ClassifiedProviderError | null = null;
    let usedCompressedRetry = prepared.wasCompressed;

    for (let i = 0; i < maxProviders; i += 1) {
      const candidate = candidates[i];
      const adapter = this.adapters.get(candidate.id);
      if (!adapter) continue;

      const modelToUse =
        i === 0 && input.preferredProvider === candidate.id && input.preferredModel
          ? input.preferredModel
          : candidate.activeModel;

      if (!isFreeTierEligibleModel(candidate.id, modelToUse)) {
        continue;
      }

      attemptedProviders.push(candidate.id);

      // Small backoff when failing over after a prior provider error
      if (i > 0) {
        this.totalFailovers += 1;
        await this.sleepFn(this.computeBackoffWithJitter(i - 1));
      }

      const discovery = getProviderDiscoveryEntry(candidate.id);
      let reqForProvider = { ...prepared.request, model: modelToUse };

      // Proactively compress if target provider has smaller context window than current prompt
      if (
        discovery.capabilities.maxContextTokens > 0 &&
        estimatedPromptTokens > discovery.capabilities.maxContextTokens * 0.75
      ) {
        const compact = this.prepareNormalizedRequest(input, true);
        reqForProvider = { ...compact.request, model: modelToUse };
        usedCompressedRetry = true;
      }

      try {
        const res = await adapter.generateResponse(reqForProvider);
        const validation = validatePedagogicalOutput(res.text);
        if (!validation.valid) {
          throw new Error(validation.reason || 'Respons tutor kosong.');
        }

        this.quotaEngine.recordSuccess(candidate.id, {
          latencyMs: res.latencyMs,
          totalTokens: res.totalTokensEstimate,
          officialRemainingRequests: res.rateLimitHeaders?.remainingRequests ?? null,
          officialRemainingTokens: res.rateLimitHeaders?.remainingTokens ?? null,
          officialResetAt: res.rateLimitHeaders?.resetAt ?? null,
        });

        return {
          ok: true,
          text: validation.cleaned,
          providerId: candidate.id,
          model: res.model,
          latencyMs: res.latencyMs,
          tokenEstimate: res.totalTokensEstimate,
          failoverApplied: attemptedProviders.length > 1,
          attemptedProviders,
          validationStatus: usedCompressedRetry ? 'compressed_context' : 'validated',
          requestId: prepared.request.requestId,
        };
      } catch (err: unknown) {
        const classified = adapter.classifyError(err);

        // Context length recovery: compress conversation once on same provider before failing over
        if (classified.isContextTooLong && !usedCompressedRetry) {
          usedCompressedRetry = true;
          const compressed = this.prepareNormalizedRequest(input, true);
          try {
            const retryRes = await adapter.generateResponse({
              ...compressed.request,
              model: modelToUse,
            });
            const retryValidation = validatePedagogicalOutput(retryRes.text);
            if (retryValidation.valid) {
              this.quotaEngine.recordSuccess(candidate.id, {
                latencyMs: retryRes.latencyMs,
                totalTokens: retryRes.totalTokensEstimate,
              });
              return {
                ok: true,
                text: retryValidation.cleaned,
                providerId: candidate.id,
                model: retryRes.model,
                latencyMs: retryRes.latencyMs,
                tokenEstimate: retryRes.totalTokensEstimate,
                failoverApplied: attemptedProviders.length > 1,
                attemptedProviders,
                validationStatus: 'compressed_context',
                requestId: prepared.request.requestId,
              };
            }
          } catch (retryErr: unknown) {
            lastError = adapter.classifyError(retryErr);
          }
        } else {
          lastError = classified;
        }

        const errRecord = lastError || classified;
        this.quotaEngine.recordFailure(candidate.id, {
          category: errRecord.category,
          message: errRecord.message,
          shouldApplyCooldown: errRecord.shouldApplyCooldown,
          cooldownSeconds: errRecord.cooldownSeconds,
          shouldTripCircuit: errRecord.shouldTripCircuit,
          isConfigError: errRecord.isConfigError,
        });

        const nextCandidate = candidates[i + 1];
        this.pushErrorLog({
          providerId: candidate.id,
          model: modelToUse,
          category: errRecord.category,
          httpStatus: errRecord.httpStatus,
          message: errRecord.message,
          failedOverTo:
            this.config.autoFallbackEnabled && nextCandidate ? nextCandidate.id : undefined,
          requestId: prepared.request.requestId,
        });

        // Invalid request payload (bad syntax unrelated to context length) shouldn't endlessly retry
        if (errRecord.category === 'INVALID_REQUEST' && !errRecord.isContextTooLong) {
          break;
        }
      }
    }

    throw new OrchestratorUnavailableError(
      lastError?.message ||
        'Layanan AI tutor sedang mengalami keterbatasan sementara di semua penyedia gratis.',
      attemptedProviders,
      lastError?.category
    );
  }

  /**
   * Safe Streaming Orchestration:
   * - If failure happens BEFORE the first chunk reaches the client, automatically fails over cleanly.
   * - If failure happens AFTER partial output has already been streamed, aborts cleanly without stitching
   *   a mismatched second provider response onto partial tokens.
   */
  async stream(
    input: OrchestratorGenerateInput,
    onChunk: (deltaText: string) => void
  ): Promise<OrchestratorGenerateResult> {
    const prepared = this.prepareNormalizedRequest(input, false);
    const configuredMap = this.getConfiguredMap();
    const estimatedPromptTokens = Math.ceil(
      (prepared.request.systemPrompt.length +
        prepared.request.messages.reduce((s, m) => s + m.content.length, 0)) /
        3.8
    );

    const hasInline = Boolean(
      input.inlineAttachment || (input.inlineAttachments && input.inlineAttachments.length > 0)
    );
    const requiresMultimodal = input.requiresMultimodal ?? hasInline;

    const candidates = this.quotaEngine.selectCandidateProviders(configuredMap, {
      complexity: prepared.complexity,
      needsIndonesian: (input.language || 'id') === 'id',
      requiresMultimodal,
      estimatedPromptTokens,
      softQuotaThresholdRatio: this.config.softQuotaThresholdRatio,
      preferredProvider: input.preferredProvider,
    });

    if (candidates.length === 0) {
      throw new OrchestratorUnavailableError(
        'Semua penyedia AI gratis sedang sibuk atau belum dikonfigurasi.',
        [],
        'UNAVAILABLE'
      );
    }

    const maxProviders = this.config.autoFallbackEnabled
      ? Math.min(candidates.length, this.config.maxFailoverAttempts)
      : 1;
    const attemptedProviders: ProviderId[] = [];
    let lastError: ClassifiedProviderError | null = null;

    for (let i = 0; i < maxProviders; i += 1) {
      const candidate = candidates[i];
      const adapter = this.adapters.get(candidate.id);
      if (!adapter) continue;

      const modelToUse = candidate.activeModel;
      if (!isFreeTierEligibleModel(candidate.id, modelToUse)) continue;

      attemptedProviders.push(candidate.id);
      if (i > 0) {
        this.totalFailovers += 1;
        await this.sleepFn(this.computeBackoffWithJitter(i - 1));
      }

      let emittedAnyChunk = false;
      let partialText = '';

      try {
        const res = await adapter.streamResponse(
          { ...prepared.request, model: modelToUse },
          (piece) => {
            if (piece) {
              emittedAnyChunk = true;
              partialText += piece;
              onChunk(piece);
            }
          }
        );

        this.quotaEngine.recordSuccess(candidate.id, {
          latencyMs: res.latencyMs,
          totalTokens: res.totalTokensEstimate,
          officialRemainingRequests: res.rateLimitHeaders?.remainingRequests ?? null,
          officialRemainingTokens: res.rateLimitHeaders?.remainingTokens ?? null,
          officialResetAt: res.rateLimitHeaders?.resetAt ?? null,
        });

        return {
          ok: true,
          text: res.text,
          providerId: candidate.id,
          model: res.model,
          latencyMs: res.latencyMs,
          tokenEstimate: res.totalTokensEstimate,
          failoverApplied: attemptedProviders.length > 1,
          attemptedProviders,
          validationStatus: prepared.wasCompressed ? 'compressed_context' : 'validated',
          requestId: prepared.request.requestId,
        };
      } catch (err: unknown) {
        const classified = adapter.classifyError(err);
        lastError = classified;

        this.quotaEngine.recordFailure(candidate.id, {
          category: emittedAnyChunk ? 'STREAM_INTERRUPTED' : classified.category,
          message: emittedAnyChunk
            ? `Stream terputus setelah mengirim ${partialText.length} karakter.`
            : classified.message,
          shouldApplyCooldown: classified.shouldApplyCooldown,
          cooldownSeconds: classified.cooldownSeconds,
          shouldTripCircuit: classified.shouldTripCircuit,
          isConfigError: classified.isConfigError,
        });

        this.pushErrorLog({
          providerId: candidate.id,
          model: modelToUse,
          category: emittedAnyChunk ? 'STREAM_INTERRUPTED' : classified.category,
          httpStatus: classified.httpStatus,
          message: emittedAnyChunk
            ? 'Stream terputus di tengah generasi; dihentikan aman agar output tidak tercampur.'
            : classified.message,
          failedOverTo:
            !emittedAnyChunk && this.config.autoFallbackEnabled && candidates[i + 1]
              ? candidates[i + 1].id
              : undefined,
          requestId: prepared.request.requestId,
        });

        // CRITICAL: Never silently switch providers mid-stream after partial output was emitted
        if (emittedAnyChunk) {
          throw new OrchestratorStreamInterruptedError(
            candidate.id,
            partialText,
            'Koneksi streaming AI terputus di tengah jawaban. Silakan kirim ulang atau lanjutkan.'
          );
        }
      }
    }

    throw new OrchestratorUnavailableError(
      lastError?.message || 'Semua penyedia AI sedang tidak tersedia.',
      attemptedProviders,
      lastError?.category
    );
  }
}
