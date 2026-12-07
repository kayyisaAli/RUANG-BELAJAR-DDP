export type ProviderId =
  | 'gemini'
  | 'groq'
  | 'openrouter'
  | 'cloudflare'
  | 'nvidia'
  | 'sambanova'
  | 'mistral'
  | 'cohere'
  | 'huggingface'
  | 'github_models';

export type ProviderHealthStatus =
  | 'HEALTHY'
  | 'DEGRADED'
  | 'COOLDOWN'
  | 'UNAVAILABLE'
  | 'CONFIGURATION_ERROR'
  | 'DISCONTINUED'
  | 'DISABLED';

export type CircuitBreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export type QuotaSourceType = 'official_header' | 'local_estimate' | 'unknown';

export type VerificationConfidence = 'high' | 'medium' | 'low';

export type LearningMode =
  | 'EXPLAIN'
  | 'PRACTICE'
  | 'QUIZ'
  | 'DEBUG'
  | 'SUMMARIZE'
  | 'ASK_ANYTHING';

export type TutorLanguage = 'id' | 'en';

export type AiTaskComplexity =
  | 'simple'
  | 'medium'
  | 'reasoning'
  | 'coding'
  | 'math'
  | 'multimodal';

export type AiErrorCategory =
  | 'RATE_LIMIT'
  | 'QUOTA_EXHAUSTED'
  | 'AUTH_ERROR'
  | 'INVALID_REQUEST'
  | 'CONTEXT_LENGTH'
  | 'TIMEOUT'
  | 'UPSTREAM_5XX'
  | 'NETWORK_ERROR'
  | 'PAYMENT_REQUIRED'
  | 'DISCONTINUED'
  | 'MODEL_UNAVAILABLE'
  | 'STREAM_INTERRUPTED';

export interface ProviderCapabilityScores {
  indonesian: number; // 1..10
  math: number; // 1..10
  coding: number; // 1..10
  reasoning: number; // 1..10
  maxContextTokens: number;
  supportsStreaming: boolean;
  supportsMultimodal: boolean;
}

export interface ProviderDiscoveryEntry {
  id: ProviderId;
  displayName: string;
  ecosystem: string;
  officialDocsUrl: string;
  endpointUrl: string;
  protocol: 'google_genai' | 'openai_compatible';
  freeTierStatus: 'active_free' | 'trial_free' | 'requires_credits' | 'discontinued';
  autoFallbackEligible: boolean;
  verificationStatus: 'verified' | 'discontinued_verified' | 'credits_only_verified';
  verifiedAt: string;
  confidence: VerificationConfidence;
  requiresCreditCard: boolean;
  commercialUseAllowed: boolean;
  quotaPolicySummary: string;
  documentedCaps: {
    rpm: number | 'unknown';
    rpd: number | 'unknown';
    tpm: number | 'unknown';
    tpd: number | 'unknown';
    monthlyLimitNote?: string;
  };
  defaultModels: string[];
  freeModelAllowlist: string[];
  blockedPaidModels: string[];
  capabilities: ProviderCapabilityScores;
  rateLimitHeadersSupported: boolean;
  restrictions: string[];
  requiredEnvVars: string[];
  optionalEnvVars?: string[];
  defaultPriority: number;
}

export type LiveProbeStatus =
  | 'UNCONFIGURED'
  | 'VERIFIED_OK'
  | 'AUTH_ERROR'
  | 'RATE_LIMIT'
  | 'QUOTA_EXHAUSTED'
  | 'PAYMENT_REQUIRED'
  | 'MODEL_UNAVAILABLE'
  | 'TIMEOUT'
  | 'UPSTREAM_ERROR'
  | 'CONFIGURATION_ERROR';

export interface ProviderEnvVarStatus {
  name: string;
  present: boolean;
  optional?: boolean;
}

export interface ProviderLiveProbeResult {
  providerId: ProviderId;
  displayName: string;
  configured: boolean;
  ok: boolean;
  status: LiveProbeStatus;
  modelTested: string | null;
  latencyMs: number;
  checkedAt: string;
  detail: string;
  missingEnvVars: string[];
  envVars: ProviderEnvVarStatus[];
}

export interface ProviderUsageSnapshot {
  rpmUsed: number;
  rpdUsed: number;
  tpmUsed: number;
  tpdUsed: number;
  totalTokensUsed: number;
  totalRequests: number;
  successCount: number;
  failCount: number;
  rateLimitCount: number;
  avgLatencyMs: number;
  lastLatencyMs: number | null;
  officialRemainingRequests: number | null;
  officialRemainingTokens: number | null;
  officialResetAt: string | null;
  quotaSource: QuotaSourceType;
  usageRatio: number; // 0..1 when known, else 0
}

export interface ProviderRuntimeStatus {
  id: ProviderId;
  displayName: string;
  enabled: boolean;
  configured: boolean;
  autoFallbackEligible: boolean;
  priority: number;
  activeModel: string;
  availableFreeModels: string[];
  health: ProviderHealthStatus;
  circuitBreaker: CircuitBreakerState;
  consecutiveFailures: number;
  cooldownUntil: string | null;
  cooldownRemainingSeconds: number;
  lastErrorCategory: AiErrorCategory | null;
  lastErrorMessage: string | null;
  lastErrorAt: string | null;
  lastSuccessAt: string | null;
  softThrottleActive: boolean;
  envVars: ProviderEnvVarStatus[];
  lastProbe: ProviderLiveProbeResult | null;
  usage: ProviderUsageSnapshot;
  discovery: ProviderDiscoveryEntry;
}

export interface OrchestratorErrorLogEntry {
  id: string;
  timestamp: string;
  providerId: ProviderId;
  model: string;
  category: AiErrorCategory;
  httpStatus?: number;
  message: string;
  failedOverTo?: ProviderId;
  requestId: string;
}

export interface OrchestratorRuntimeConfig {
  autoFallbackEnabled: boolean;
  maxFailoverAttempts: number;
  softQuotaThresholdRatio: number; // e.g., 0.85
  defaultTimeoutMs: number;
  noPaidFallback: true; // Enforced invariant
}

export interface AdminAiOverviewResponse {
  ok: true;
  generatedAt: string;
  config: OrchestratorRuntimeConfig;
  providers: ProviderRuntimeStatus[];
  errorLogs: OrchestratorErrorLogEntry[];
  summary: {
    healthyCount: number;
    configuredCount: number;
    degradedOrCooldownCount: number;
    unavailableOrErrorCount: number;
    totalRequests: number;
    totalFailovers: number;
    totalTokensEstimated: number;
  };
}

export interface AiAttachmentInput {
  fileName: string;
  mimeType: string;
  base64Data: string;
  fileSizeBytes?: number;
}

export interface AiMessageAttachmentMeta {
  id: string;
  fileName: string;
  mimeType: string;
  fileSizeBytes: number;
  categoryLabel: string;
  processingMode: 'extracted_text' | 'multimodal' | 'archive_extracted' | 'metadata_only';
  charCount?: number;
}

export interface AiConversationDocumentContext {
  id: string;
  fileName: string;
  mimeType: string;
  fileSizeBytes: number;
  categoryLabel: string;
  extractedText: string;
  uploadedAt: string;
}

export interface AiChatHistoryMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  mode: LearningMode;
  language: TutorLanguage;
  createdAt: string;
  providerId?: ProviderId;
  model?: string;
  latencyMs?: number;
  tokenEstimate?: number;
  failoverApplied?: boolean;
  attemptedProviders?: ProviderId[];
  validationStatus?: 'validated' | 'compressed_context';
  attachments?: AiMessageAttachmentMeta[];
}

export interface AiConversationRecord {
  id: string;
  userId: string;
  title: string;
  courseKode: string;
  courseNama: string;
  mode: LearningMode;
  language: TutorLanguage;
  createdAt: string;
  updatedAt: string;
  lastProviderUsed?: ProviderId;
  lastModelUsed?: string;
  totalTokensEstimated: number;
  messages: AiChatHistoryMessage[];
  documents?: AiConversationDocumentContext[];
}

export interface AiTutorPublicStatus {
  ok: true;
  assistantReady: boolean;
  activeProvidersCount: number;
  configuredProvidersCount: number;
  statusLabel: 'AI siap' | 'Mengalihkan penyedia...' | 'Sementara tidak tersedia';
  statusCode: 'READY' | 'DEGRADED' | 'UNAVAILABLE';
}
