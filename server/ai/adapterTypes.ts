import type {
  AiErrorCategory,
  AiTaskComplexity,
  LearningMode,
  ProviderHealthStatus,
  ProviderId,
  ProviderLiveProbeResult,
  ProviderUsageSnapshot,
  TutorLanguage,
} from '../../src/types/ai.ts';

export interface NormalizedChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface NormalizedLlmRequest {
  requestId: string;
  systemPrompt: string;
  messages: NormalizedChatMessage[];
  model?: string;
  mode: LearningMode;
  language: TutorLanguage;
  complexity: AiTaskComplexity;
  maxOutputTokens?: number;
  temperature?: number;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Optional inline multimodal attachment (supported natively by Gemini free tier) */
  inlineAttachment?: {
    mimeType: string;
    base64Data: string;
  };
  /** Optional multiple inline multimodal attachments */
  inlineAttachments?: Array<{
    mimeType: string;
    base64Data: string;
  }>;
  /** Optional structured JSON schema hint (primarily for study-room Slide-to-Poll) */
  responseFormatJson?: boolean;
}

export interface NormalizedLlmResponse {
  providerId: ProviderId;
  model: string;
  text: string;
  latencyMs: number;
  promptTokensEstimate: number;
  completionTokensEstimate: number;
  totalTokensEstimate: number;
  rateLimitHeaders?: {
    remainingRequests?: number | null;
    remainingTokens?: number | null;
    resetAt?: string | null;
    retryAfterSeconds?: number | null;
  };
}

export interface NormalizedStreamEvent {
  type: 'delta' | 'done';
  textDelta?: string;
  response?: NormalizedLlmResponse;
}

export interface ClassifiedProviderError {
  category: AiErrorCategory;
  httpStatus?: number;
  retryable: boolean;
  shouldTripCircuit: boolean;
  shouldApplyCooldown: boolean;
  cooldownSeconds: number;
  isConfigError: boolean;
  isContextTooLong: boolean;
  message: string;
}

export interface ProviderHealthCheckResult {
  providerId: ProviderId;
  ok: boolean;
  status: ProviderHealthStatus;
  latencyMs: number;
  detail: string;
}

export interface LlmProviderAdapter {
  readonly providerId: ProviderId;

  isConfigured(): boolean;

  generateResponse(req: NormalizedLlmRequest): Promise<NormalizedLlmResponse>;

  streamResponse(
    req: NormalizedLlmRequest,
    onChunk: (deltaText: string) => void
  ): Promise<NormalizedLlmResponse>;

  checkHealth(): Promise<ProviderHealthCheckResult>;

  probeConnection?(): Promise<ProviderLiveProbeResult>;

  classifyError(error: unknown, headers?: Headers | Record<string, string | null>): ClassifiedProviderError;

  getAvailableModels(): string[];

  getUsage(): ProviderUsageSnapshot;

  getRateLimits(): {
    rpm: number | 'unknown';
    rpd: number | 'unknown';
    tpm: number | 'unknown';
    tpd: number | 'unknown';
    officialRemainingRequests: number | null;
    officialRemainingTokens: number | null;
    officialResetAt: string | null;
  };

  getProviderStatus(): ProviderHealthStatus;

  setCooldown(seconds: number, reason: string): void;

  resetCooldown(): void;
}
