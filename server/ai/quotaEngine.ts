import fs from 'node:fs';
import path from 'node:path';
import type {
  AiErrorCategory,
  AiTaskComplexity,
  CircuitBreakerState,
  OrchestratorRuntimeConfig,
  ProviderEnvVarStatus,
  ProviderHealthStatus,
  ProviderId,
  ProviderLiveProbeResult,
  ProviderRuntimeStatus,
  ProviderUsageSnapshot,
} from '../../src/types/ai.ts';
import {
  GLOBAL_FREE_LLM_REGISTRY,
  getProviderDiscoveryEntry,
  isFreeTierEligibleModel,
} from './providerRegistry.ts';

function isEnvVarPresent(envName: string): boolean {
  const raw = (process.env[envName] || '').trim();
  return Boolean(raw && !raw.startsWith('MY_'));
}

export function getProviderEnvVarStatuses(providerId: ProviderId): ProviderEnvVarStatus[] {
  const discovery = getProviderDiscoveryEntry(providerId);
  const statuses: ProviderEnvVarStatus[] = discovery.requiredEnvVars.map((name) => {
    let present = isEnvVarPresent(name);
    // Support legacy NVIDIA_API_KEY fallback when checking NVIDIA_NIM_API_KEY
    if (!present && name === 'NVIDIA_NIM_API_KEY') {
      present = isEnvVarPresent('NVIDIA_API_KEY');
    }
    return { name, present, optional: false };
  });
  for (const optName of discovery.optionalEnvVars || []) {
    if (optName === 'NVIDIA_API_KEY') continue; // Handled as silent fallback for NVIDIA_NIM_API_KEY
    statuses.push({
      name: optName,
      present: isEnvVarPresent(optName),
      optional: true,
    });
  }
  return statuses;
}

interface RollingEvent {
  timestampMs: number;
  tokens: number;
}

interface ProviderRuntimeRecord {
  id: ProviderId;
  enabled: boolean;
  priority: number;
  activeModel: string;
  health: ProviderHealthStatus;
  circuitBreaker: CircuitBreakerState;
  consecutiveFailures: number;
  cooldownUntilMs: number | null;
  lastErrorCategory: AiErrorCategory | null;
  lastErrorMessage: string | null;
  lastErrorAt: string | null;
  lastSuccessAt: string | null;
  totalRequests: number;
  successCount: number;
  failCount: number;
  rateLimitCount: number;
  totalTokensUsed: number;
  latencySamplesMs: number[];
  lastLatencyMs: number | null;
  officialRemainingRequests: number | null;
  officialRemainingTokens: number | null;
  officialResetAt: string | null;
  minuteEvents: RollingEvent[];
  dayEvents: RollingEvent[];
  lastProbe: ProviderLiveProbeResult | null;
}

export interface PersistedAiPreferences {
  globalConfig?: Partial<Omit<OrchestratorRuntimeConfig, 'noPaidFallback'>>;
  providers?: Partial<
    Record<
      ProviderId,
      {
        enabled?: boolean;
        priority?: number;
        activeModel?: string;
      }
    >
  >;
}

export interface SelectionContext {
  complexity: AiTaskComplexity;
  needsIndonesian: boolean;
  requiresMultimodal: boolean;
  requiresJson?: boolean;
  estimatedPromptTokens: number;
  softQuotaThresholdRatio: number;
  excludeProviders?: Set<ProviderId>;
  preferredProvider?: ProviderId;
}

export class QuotaIntelligenceEngine {
  private readonly records = new Map<ProviderId, ProviderRuntimeRecord>();
  private readonly nowFn: () => number;
  private readonly persistToDisk: boolean;
  private readonly configFilePath: string;
  private persistedGlobalConfig: Partial<Omit<OrchestratorRuntimeConfig, 'noPaidFallback'>> = {};

  constructor(
    nowFn: () => number = () => Date.now(),
    options: { persistToDisk?: boolean; configFilePath?: string } = {}
  ) {
    this.nowFn = nowFn;
    this.persistToDisk = Boolean(options.persistToDisk);
    this.configFilePath =
      options.configFilePath || path.join(process.cwd(), '.ruangbareng-ai-config.json');

    for (const entry of GLOBAL_FREE_LLM_REGISTRY) {
      this.records.set(entry.id, {
        id: entry.id,
        enabled: entry.autoFallbackEligible,
        priority: entry.defaultPriority,
        activeModel: entry.defaultModels[0] || '',
        health: entry.autoFallbackEligible ? 'UNAVAILABLE' : 'DISCONTINUED',
        circuitBreaker: 'CLOSED',
        consecutiveFailures: 0,
        cooldownUntilMs: null,
        lastErrorCategory: null,
        lastErrorMessage: null,
        lastErrorAt: null,
        lastSuccessAt: null,
        totalRequests: 0,
        successCount: 0,
        failCount: 0,
        rateLimitCount: 0,
        totalTokensUsed: 0,
        latencySamplesMs: [],
        lastLatencyMs: null,
        officialRemainingRequests: null,
        officialRemainingTokens: null,
        officialResetAt: null,
        minuteEvents: [],
        dayEvents: [],
        lastProbe: null,
      });
    }

    if (this.persistToDisk) {
      this.loadPersistedPreferences();
    }
  }

  private loadPersistedPreferences() {
    try {
      if (!fs.existsSync(this.configFilePath)) return;
      const raw = fs.readFileSync(this.configFilePath, 'utf-8');
      const parsed = JSON.parse(raw) as PersistedAiPreferences;
      if (parsed.globalConfig && typeof parsed.globalConfig === 'object') {
        this.persistedGlobalConfig = parsed.globalConfig;
      }
      if (parsed.providers && typeof parsed.providers === 'object') {
        for (const [id, pref] of Object.entries(parsed.providers)) {
          const rec = this.records.get(id as ProviderId);
          if (!rec || !pref) continue;
          const discovery = getProviderDiscoveryEntry(id as ProviderId);
          if (typeof pref.priority === 'number' && Number.isFinite(pref.priority)) {
            rec.priority = Math.max(1, Math.min(100, Math.round(pref.priority)));
          }
          if (
            typeof pref.activeModel === 'string' &&
            isFreeTierEligibleModel(id as ProviderId, pref.activeModel)
          ) {
            rec.activeModel = pref.activeModel;
          }
          if (typeof pref.enabled === 'boolean' && discovery.autoFallbackEligible) {
            rec.enabled = pref.enabled;
            if (!pref.enabled) rec.health = 'DISABLED';
          }
        }
      }
    } catch {
      // Ignore corrupt or unreadable non-secret config file
    }
  }

  private savePersistedPreferences() {
    if (!this.persistToDisk) return;
    try {
      const providers: PersistedAiPreferences['providers'] = {};
      for (const [id, rec] of this.records.entries()) {
        providers[id] = {
          enabled: rec.enabled,
          priority: rec.priority,
          activeModel: rec.activeModel,
        };
      }
      const payload: PersistedAiPreferences = {
        globalConfig: this.persistedGlobalConfig,
        providers,
      };
      fs.writeFileSync(this.configFilePath, JSON.stringify(payload, null, 2), 'utf-8');
    } catch {
      // Ignore read-only filesystem errors
    }
  }

  getPersistedGlobalConfig(): Partial<Omit<OrchestratorRuntimeConfig, 'noPaidFallback'>> {
    return { ...this.persistedGlobalConfig };
  }

  saveGlobalConfig(config: Partial<Omit<OrchestratorRuntimeConfig, 'noPaidFallback'>>) {
    this.persistedGlobalConfig = { ...this.persistedGlobalConfig, ...config };
    this.savePersistedPreferences();
  }

  recordProbeResult(providerId: ProviderId, probe: ProviderLiveProbeResult) {
    const rec = this.records.get(providerId);
    if (!rec) return;
    rec.lastProbe = probe;
  }

  private pruneWindows(rec: ProviderRuntimeRecord) {
    const now = this.nowFn();
    const oneMinuteAgo = now - 60_000;
    const oneDayAgo = now - 86_400_000;
    rec.minuteEvents = rec.minuteEvents.filter((e) => e.timestampMs >= oneMinuteAgo);
    rec.dayEvents = rec.dayEvents.filter((e) => e.timestampMs >= oneDayAgo);

    // Clear expired cooldown & transition circuit OPEN -> HALF_OPEN when cooldown lapses
    if (rec.cooldownUntilMs !== null && now >= rec.cooldownUntilMs) {
      rec.cooldownUntilMs = null;
      if (rec.circuitBreaker === 'OPEN') {
        rec.circuitBreaker = 'HALF_OPEN';
      }
      if (rec.health === 'COOLDOWN') {
        rec.health = rec.consecutiveFailures <= 1 ? 'HEALTHY' : 'DEGRADED';
      }
    }
  }

  syncConfiguredState(providerId: ProviderId, configured: boolean) {
    const rec = this.records.get(providerId);
    if (!rec) return;
    const discovery = getProviderDiscoveryEntry(providerId);
    if (!discovery.autoFallbackEligible) {
      rec.enabled = false;
      rec.health = discovery.freeTierStatus === 'discontinued' ? 'DISCONTINUED' : 'DISABLED';
      return;
    }
    if (!rec.enabled) {
      rec.health = 'DISABLED';
      return;
    }
    if (!configured) {
      rec.health = 'UNAVAILABLE';
      return;
    }
    if (rec.health === 'UNAVAILABLE') {
      rec.health = 'HEALTHY';
    }
  }

  setProviderEnabled(providerId: ProviderId, enabled: boolean, configured: boolean) {
    const rec = this.records.get(providerId);
    if (!rec) return;
    const discovery = getProviderDiscoveryEntry(providerId);
    if (!discovery.autoFallbackEligible && enabled) {
      throw new Error(
        `${discovery.displayName} tidak mendukung auto-fallback gratis permanen (${discovery.freeTierStatus}).`
      );
    }
    rec.enabled = enabled;
    if (!enabled) {
      rec.health = 'DISABLED';
    } else {
      rec.health = configured ? 'HEALTHY' : 'UNAVAILABLE';
    }
    this.savePersistedPreferences();
  }

  setProviderPriority(providerId: ProviderId, priority: number) {
    const rec = this.records.get(providerId);
    if (!rec) return;
    rec.priority = Math.max(1, Math.min(100, Math.round(priority)));
    this.savePersistedPreferences();
  }

  setProviderActiveModel(providerId: ProviderId, modelId: string) {
    const rec = this.records.get(providerId);
    if (!rec) return;
    if (!isFreeTierEligibleModel(providerId, modelId)) {
      throw new Error(
        `Model "${modelId}" ditolak karena tidak termasuk allowlist gratis terverifikasi untuk ${providerId}.`
      );
    }
    rec.activeModel = modelId;
    this.savePersistedPreferences();
  }

  setCooldown(providerId: ProviderId, seconds: number, reason: string) {
    const rec = this.records.get(providerId);
    if (!rec) return;
    const now = this.nowFn();
    rec.cooldownUntilMs = now + Math.max(5, seconds) * 1000;
    rec.health = 'COOLDOWN';
    rec.lastErrorMessage = reason;
    rec.lastErrorAt = new Date(now).toISOString();
  }

  resetCooldown(providerId: ProviderId, configured: boolean) {
    const rec = this.records.get(providerId);
    if (!rec) return;
    const discovery = getProviderDiscoveryEntry(providerId);
    rec.cooldownUntilMs = null;
    rec.circuitBreaker = 'CLOSED';
    rec.consecutiveFailures = 0;
    if (!discovery.autoFallbackEligible) {
      rec.health = discovery.freeTierStatus === 'discontinued' ? 'DISCONTINUED' : 'DISABLED';
    } else if (!rec.enabled) {
      rec.health = 'DISABLED';
    } else {
      rec.health = configured ? 'HEALTHY' : 'UNAVAILABLE';
    }
  }

  recordSuccess(
    providerId: ProviderId,
    params: {
      latencyMs: number;
      totalTokens: number;
      officialRemainingRequests?: number | null;
      officialRemainingTokens?: number | null;
      officialResetAt?: string | null;
    }
  ) {
    const rec = this.records.get(providerId);
    if (!rec) return;
    const now = this.nowFn();
    this.pruneWindows(rec);

    rec.totalRequests += 1;
    rec.successCount += 1;
    rec.consecutiveFailures = 0;
    rec.circuitBreaker = 'CLOSED';
    rec.cooldownUntilMs = null;
    rec.health = 'HEALTHY';
    rec.lastSuccessAt = new Date(now).toISOString();
    rec.lastLatencyMs = Math.max(1, Math.round(params.latencyMs));
    rec.latencySamplesMs.push(rec.lastLatencyMs);
    if (rec.latencySamplesMs.length > 30) {
      rec.latencySamplesMs.shift();
    }

    const tokens = Math.max(0, Math.round(params.totalTokens));
    rec.totalTokensUsed += tokens;
    rec.minuteEvents.push({ timestampMs: now, tokens });
    rec.dayEvents.push({ timestampMs: now, tokens });

    if (typeof params.officialRemainingRequests === 'number') {
      rec.officialRemainingRequests = params.officialRemainingRequests;
    }
    if (typeof params.officialRemainingTokens === 'number') {
      rec.officialRemainingTokens = params.officialRemainingTokens;
    }
    if (params.officialResetAt) {
      rec.officialResetAt = params.officialResetAt;
    }
  }

  recordFailure(
    providerId: ProviderId,
    params: {
      category: AiErrorCategory;
      message: string;
      shouldApplyCooldown: boolean;
      cooldownSeconds: number;
      shouldTripCircuit: boolean;
      isConfigError: boolean;
      officialRemainingRequests?: number | null;
      officialRemainingTokens?: number | null;
      officialResetAt?: string | null;
    }
  ) {
    const rec = this.records.get(providerId);
    if (!rec) return;
    const now = this.nowFn();
    this.pruneWindows(rec);

    rec.totalRequests += 1;
    rec.failCount += 1;
    rec.consecutiveFailures += 1;
    rec.lastErrorCategory = params.category;
    rec.lastErrorMessage = params.message.slice(0, 400);
    rec.lastErrorAt = new Date(now).toISOString();

    if (params.category === 'RATE_LIMIT' || params.category === 'QUOTA_EXHAUSTED') {
      rec.rateLimitCount += 1;
      rec.minuteEvents.push({ timestampMs: now, tokens: 0 });
      rec.dayEvents.push({ timestampMs: now, tokens: 0 });
    }

    if (typeof params.officialRemainingRequests === 'number') {
      rec.officialRemainingRequests = params.officialRemainingRequests;
    }
    if (typeof params.officialRemainingTokens === 'number') {
      rec.officialRemainingTokens = params.officialRemainingTokens;
    }
    if (params.officialResetAt) {
      rec.officialResetAt = params.officialResetAt;
    }

    if (params.isConfigError || params.category === 'AUTH_ERROR') {
      rec.health = 'CONFIGURATION_ERROR';
      rec.circuitBreaker = 'OPEN';
      rec.cooldownUntilMs = now + 300_000; // Wait 5m or manual reset after key fix
      return;
    }

    if (params.category === 'PAYMENT_REQUIRED') {
      rec.health = 'DISABLED';
      rec.enabled = false;
      rec.circuitBreaker = 'OPEN';
      return;
    }

    if (params.shouldApplyCooldown) {
      rec.cooldownUntilMs = now + Math.max(5, params.cooldownSeconds) * 1000;
      rec.health = 'COOLDOWN';
    } else if (rec.consecutiveFailures >= 2) {
      rec.health = 'DEGRADED';
    }

    if (params.shouldTripCircuit || rec.consecutiveFailures >= 3) {
      rec.circuitBreaker = 'OPEN';
      if (!rec.cooldownUntilMs) {
        rec.cooldownUntilMs = now + Math.max(30, params.cooldownSeconds || 60) * 1000;
      }
      if (rec.health !== 'CONFIGURATION_ERROR') {
        rec.health = 'COOLDOWN';
      }
    }
  }

  getUsageSnapshot(providerId: ProviderId): ProviderUsageSnapshot {
    const rec = this.records.get(providerId);
    if (!rec) {
      throw new Error(`Unknown providerId: ${providerId}`);
    }
    this.pruneWindows(rec);
    const discovery = getProviderDiscoveryEntry(providerId);

    const rpmUsed = rec.minuteEvents.length;
    const rpdUsed = rec.dayEvents.length;
    const tpmUsed = rec.minuteEvents.reduce((acc, e) => acc + e.tokens, 0);
    const tpdUsed = rec.dayEvents.reduce((acc, e) => acc + e.tokens, 0);

    const avgLatencyMs =
      rec.latencySamplesMs.length > 0
        ? Math.round(
            rec.latencySamplesMs.reduce((a, b) => a + b, 0) / rec.latencySamplesMs.length
          )
        : 0;

    // Compute conservative usage ratio across documented caps
    const ratios: number[] = [];
    if (typeof discovery.documentedCaps.rpm === 'number' && discovery.documentedCaps.rpm > 0) {
      ratios.push(rpmUsed / discovery.documentedCaps.rpm);
    }
    if (typeof discovery.documentedCaps.rpd === 'number' && discovery.documentedCaps.rpd > 0) {
      ratios.push(rpdUsed / discovery.documentedCaps.rpd);
    }
    if (typeof discovery.documentedCaps.tpm === 'number' && discovery.documentedCaps.tpm > 0) {
      ratios.push(tpmUsed / discovery.documentedCaps.tpm);
    }
    if (typeof discovery.documentedCaps.tpd === 'number' && discovery.documentedCaps.tpd > 0) {
      ratios.push(tpdUsed / discovery.documentedCaps.tpd);
    }

    const hasOfficialHeader =
      rec.officialRemainingRequests !== null || rec.officialRemainingTokens !== null;
    const quotaSource = hasOfficialHeader
      ? 'official_header'
      : ratios.length > 0
      ? 'local_estimate'
      : 'unknown';

    return {
      rpmUsed,
      rpdUsed,
      tpmUsed,
      tpdUsed,
      totalTokensUsed: rec.totalTokensUsed,
      totalRequests: rec.totalRequests,
      successCount: rec.successCount,
      failCount: rec.failCount,
      rateLimitCount: rec.rateLimitCount,
      avgLatencyMs,
      lastLatencyMs: rec.lastLatencyMs,
      officialRemainingRequests: rec.officialRemainingRequests,
      officialRemainingTokens: rec.officialRemainingTokens,
      officialResetAt: rec.officialResetAt,
      quotaSource,
      usageRatio: ratios.length > 0 ? Math.min(1, Math.max(...ratios)) : 0,
    };
  }

  getRuntimeStatus(providerId: ProviderId, configured: boolean): ProviderRuntimeStatus {
    const rec = this.records.get(providerId);
    if (!rec) {
      throw new Error(`Unknown providerId: ${providerId}`);
    }
    this.syncConfiguredState(providerId, configured);
    this.pruneWindows(rec);
    const discovery = getProviderDiscoveryEntry(providerId);
    const usage = this.getUsageSnapshot(providerId);
    const now = this.nowFn();
    const cooldownRemainingSeconds =
      rec.cooldownUntilMs && rec.cooldownUntilMs > now
        ? Math.ceil((rec.cooldownUntilMs - now) / 1000)
        : 0;

    return {
      id: providerId,
      displayName: discovery.displayName,
      enabled: rec.enabled,
      configured,
      autoFallbackEligible: discovery.autoFallbackEligible,
      priority: rec.priority,
      activeModel: rec.activeModel,
      availableFreeModels: [...discovery.freeModelAllowlist],
      health: rec.health,
      circuitBreaker: rec.circuitBreaker,
      consecutiveFailures: rec.consecutiveFailures,
      cooldownUntil: rec.cooldownUntilMs ? new Date(rec.cooldownUntilMs).toISOString() : null,
      cooldownRemainingSeconds,
      lastErrorCategory: rec.lastErrorCategory,
      lastErrorMessage: rec.lastErrorMessage,
      lastErrorAt: rec.lastErrorAt,
      lastSuccessAt: rec.lastSuccessAt,
      softThrottleActive: usage.usageRatio >= 0.85,
      envVars: getProviderEnvVarStatuses(providerId),
      lastProbe: rec.lastProbe,
      usage,
      discovery,
    };
  }

  /**
   * Intelligent Provider Selection:
   * Ranks eligible free-tier configured providers by:
   *  1. Health & circuit-breaker readiness (HEALTHY > DEGRADED > HALF_OPEN)
   *  2. Soft-throttle avoidance (providers below softQuotaThresholdRatio come before soft-throttled ones)
   *  3. Multimodal / JSON / Context length fitness
   *  4. Capability fitness for task complexity + Indonesian language
   *  5. Priority weight + observed latency
   */
  selectCandidateProviders(
    configuredMap: Record<ProviderId, boolean>,
    context: SelectionContext
  ): ProviderRuntimeStatus[] {
    const candidates: Array<{ status: ProviderRuntimeStatus; score: number }> = [];

    for (const entry of GLOBAL_FREE_LLM_REGISTRY) {
      if (!entry.autoFallbackEligible) continue;
      if (context.excludeProviders?.has(entry.id)) continue;

      const configured = Boolean(configuredMap[entry.id]);
      const status = this.getRuntimeStatus(entry.id, configured);

      if (!status.enabled || !status.configured) continue;
      if (
        status.health === 'DISCONTINUED' ||
        status.health === 'DISABLED' ||
        status.health === 'CONFIGURATION_ERROR' ||
        status.health === 'UNAVAILABLE'
      ) {
        continue;
      }

      // Skip providers still in active cooldown / OPEN circuit
      if (status.health === 'COOLDOWN' || status.circuitBreaker === 'OPEN') {
        continue;
      }

      if (context.requiresMultimodal && !entry.capabilities.supportsMultimodal) {
        continue;
      }

      if (!isFreeTierEligibleModel(entry.id, status.activeModel)) {
        continue;
      }

      // Compute multi-factor deterministic score
      let score = 1000;

      // Priority preference (priority 1 gets +1850, priority 2 gets +1700, etc.)
      // Ensures admin-configured priority order is honored clearly among healthy providers
      score += Math.max(0, 2000 - status.priority * 150);

      // Explicit preferred provider boost if healthy
      if (context.preferredProvider && context.preferredProvider === entry.id) {
        score += 120;
      }

      // Health & circuit penalties
      if (status.health === 'DEGRADED') score -= 90;
      if (status.circuitBreaker === 'HALF_OPEN') score -= 120;

      // Soft quota throttling penalty (proactively shift load before hitting 429)
      if (status.usage.usageRatio >= context.softQuotaThresholdRatio) {
        score -= 220;
      } else {
        score -= Math.round(status.usage.usageRatio * 100);
      }

      // Official remaining requests signal if near zero
      if (
        typeof status.usage.officialRemainingRequests === 'number' &&
        status.usage.officialRemainingRequests <= 1
      ) {
        score -= 200;
      }

      // Context fit bonus / penalty
      if (
        entry.capabilities.maxContextTokens > 0 &&
        context.estimatedPromptTokens > entry.capabilities.maxContextTokens * 0.8
      ) {
        score -= 160;
      }

      // Capability weights based on task complexity
      const cap = entry.capabilities;
      if (context.needsIndonesian) {
        score += cap.indonesian * 6;
      }
      switch (context.complexity) {
        case 'coding':
          score += cap.coding * 10;
          break;
        case 'math':
          score += cap.math * 10;
          break;
        case 'reasoning':
          score += cap.reasoning * 10;
          break;
        case 'multimodal':
          score += cap.supportsMultimodal ? 150 : -500;
          break;
        case 'simple':
          // Favor fast providers for simple tasks
          if (status.usage.avgLatencyMs > 0) {
            score -= Math.min(40, Math.round(status.usage.avgLatencyMs / 150));
          }
          break;
        case 'medium':
        default:
          score += Math.round((cap.reasoning + cap.coding + cap.math) * 2.5);
          break;
      }

      // Latency penalty if sluggish
      if (status.usage.avgLatencyMs > 5000) {
        score -= 40;
      }

      candidates.push({ status, score });
    }

    candidates.sort((a, b) => b.score - a.score);
    return candidates.map((c) => c.status);
  }
}
