import type { ProviderDiscoveryEntry, ProviderId } from '../../src/types/ai.ts';

export const REGISTRY_VERIFIED_AT = '2026-12-06T20:10:00Z';

/**
 * Global Free LLM Discovery Registry
 * Verified against official provider documentation & free-tier policies.
 * Strictly enforces NO silent paid API fallback:
 *  - Paid-only models (e.g. gemini-4-carbon, gemini-4-neon, non-:free OpenRouter) are blocked.
 *  - Discontinued/credit-only providers (GitHub Models, Hugging Face Inference) are flagged and excluded from auto-fallback.
 */
export const GLOBAL_FREE_LLM_REGISTRY: ProviderDiscoveryEntry[] = [
  {
    id: 'gemini',
    displayName: 'Google Gemini API',
    ecosystem: 'Google AI Studio / Gemini Developer API',
    officialDocsUrl: 'https://ai.google.dev/gemini-api/docs/rate-limits',
    endpointUrl: 'https://generativelanguage.googleapis.com',
    protocol: 'google_genai',
    freeTierStatus: 'active_free',
    autoFallbackEligible: true,
    verificationStatus: 'verified',
    verifiedAt: REGISTRY_VERIFIED_AT,
    confidence: 'high',
    requiresCreditCard: false,
    commercialUseAllowed: false,
    quotaPolicySummary:
      'Active Free Tier on Flash/Hydrogen class models (gemini-4-hydrogen, gemini-3.5-flash, gemini-3.5-flash-lite, gemini-3.1-flash-lite). Paid tiers (gemini-4-carbon, gemini-4-neon, gemini-4-argon) have Free Tier limit 0 and are strictly excluded from automatic fallback.',
    documentedCaps: {
      rpm: 15,
      rpd: 1500,
      tpm: 250000,
      tpd: 'unknown',
    },
    defaultModels: [
      'gemini-4-hydrogen',
      'gemini-3.5-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite',
    ],
    freeModelAllowlist: [
      'gemini-4-hydrogen',
      'gemini-3.5-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite',
    ],
    blockedPaidModels: ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-argon', 'gemini-2.5-pro'],
    capabilities: {
      indonesian: 10,
      math: 9,
      coding: 9,
      reasoning: 9,
      maxContextTokens: 1000000,
      supportsStreaming: true,
      supportsMultimodal: true,
    },
    rateLimitHeadersSupported: false,
    restrictions: [
      'Free tier may allow Google product improvement review under unpaid terms — strip PII before sending.',
      'Models with limit:0 on free tier (carbon/neon/argon) must never be auto-invoked.',
    ],
    requiredEnvVars: ['GEMINI_API_KEY'],
    defaultPriority: 1,
  },
  {
    id: 'groq',
    displayName: 'Groq Cloud',
    ecosystem: 'Groq LPU Inference API',
    officialDocsUrl: 'https://console.groq.com/docs/rate-limits',
    endpointUrl: 'https://api.groq.com/openai/v1/chat/completions',
    protocol: 'openai_compatible',
    freeTierStatus: 'active_free',
    autoFallbackEligible: true,
    verificationStatus: 'verified',
    verifiedAt: REGISTRY_VERIFIED_AT,
    confidence: 'high',
    requiresCreditCard: false,
    commercialUseAllowed: true,
    quotaPolicySummary:
      'Permanent Free Plan without credit card. Organization-level per-model RPM/RPD/TPM/TPD limits with live x-ratelimit-* headers.',
    documentedCaps: {
      rpm: 30,
      rpd: 1000,
      tpm: 12000,
      tpd: 100000,
    },
    defaultModels: ['qwen/qwen3.8-27b', 'openai/gpt-oss-20b', 'openai/gpt-oss-120b'],
    freeModelAllowlist: [
      'qwen/qwen3.8-27b',
      'openai/gpt-oss-20b',
      'openai/gpt-oss-120b',
      'allam-2-7b',
    ],
    blockedPaidModels: [],
    capabilities: {
      indonesian: 8,
      math: 8,
      coding: 9,
      reasoning: 8,
      maxContextTokens: 131072,
      supportsStreaming: true,
      supportsMultimodal: false,
    },
    rateLimitHeadersSupported: true,
    restrictions: [
      'Lower TPM (8K-15K) requires concise history compression on long conversations.',
      'Requires user-configured GROQ_API_KEY.',
    ],
    requiredEnvVars: ['GROQ_API_KEY'],
    defaultPriority: 2,
  },
  {
    id: 'openrouter',
    displayName: 'OpenRouter (:free)',
    ecosystem: 'OpenRouter Unified Gateway',
    officialDocsUrl: 'https://openrouter.ai/docs/api/reference/limits',
    endpointUrl: 'https://openrouter.ai/api/v1/chat/completions',
    protocol: 'openai_compatible',
    freeTierStatus: 'active_free',
    autoFallbackEligible: true,
    verificationStatus: 'verified',
    verifiedAt: REGISTRY_VERIFIED_AT,
    confidence: 'high',
    requiresCreditCard: false,
    commercialUseAllowed: true,
    quotaPolicySummary:
      'Free endpoints strictly identified by :free suffix or openrouter/free router (20 RPM; 50 RPD unfunded or 1,000 RPD with >=$10 credit history). Never calls paid models.',
    documentedCaps: {
      rpm: 20,
      rpd: 50,
      tpm: 'unknown',
      tpd: 'unknown',
      monthlyLimitNote: '50 RPD without purchased credits; 1,000 RPD if account holds >= $10 credits',
    },
    defaultModels: ['nvidia/nemotron-3.5-lightning:free', 'openrouter/free', 'google/gemma-4-26b-a4b-it:free'],
    freeModelAllowlist: [
      'nvidia/nemotron-3.5-lightning:free',
      'openrouter/free',
      'google/gemma-4-26b-a4b-it:free',
      'google/gemma-4-31b-it:free',
      'nvidia/nemotron-3.5-super-vl:free',
      'liquid/lfm-3-1.7b:free',
    ],
    blockedPaidModels: ['*non-:free*'],
    capabilities: {
      indonesian: 8,
      math: 8,
      coding: 8,
      reasoning: 8,
      maxContextTokens: 65536,
      supportsStreaming: true,
      supportsMultimodal: false,
    },
    rateLimitHeadersSupported: true,
    restrictions: [
      'Every model ID MUST equal "openrouter/free" or end with ":free" — non-free models are rejected by policy guard.',
    ],
    requiredEnvVars: ['OPENROUTER_API_KEY'],
    defaultPriority: 3,
  },
  {
    id: 'cloudflare',
    displayName: 'Cloudflare Workers AI',
    ecosystem: 'Cloudflare Developer Platform',
    officialDocsUrl: 'https://developers.cloudflare.com/workers-ai/platform/pricing/',
    endpointUrl: 'https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/v1/chat/completions',
    protocol: 'openai_compatible',
    freeTierStatus: 'active_free',
    autoFallbackEligible: true,
    verificationStatus: 'verified',
    verifiedAt: REGISTRY_VERIFIED_AT,
    confidence: 'high',
    requiresCreditCard: false,
    commercialUseAllowed: true,
    quotaPolicySummary:
      '10,000 Neurons/day free allocation resetting daily at 00:00 UTC without automatic paid overage on Free tier.',
    documentedCaps: {
      rpm: 'unknown',
      rpd: 'unknown',
      tpm: 'unknown',
      tpd: 'unknown',
      monthlyLimitNote: '10,000 Neurons/day reset at 00:00 UTC',
    },
    defaultModels: ['@cf/meta/llama-3.1-8b-instruct', '@cf/meta/llama-3.3-70b-instruct-fp8-fast'],
    freeModelAllowlist: [
      '@cf/meta/llama-3.1-8b-instruct',
      '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      '@cf/qwen/qwen2.5-coder-32b-instruct',
    ],
    blockedPaidModels: [],
    capabilities: {
      indonesian: 7,
      math: 7,
      coding: 8,
      reasoning: 7,
      maxContextTokens: 32768,
      supportsStreaming: true,
      supportsMultimodal: false,
    },
    rateLimitHeadersSupported: false,
    restrictions: [
      'Requires CLOUDFLARE_API_TOKEN (CLOUDFLARE_ACCOUNT_ID optional — auto-discovered if token has account read permission).',
      'Neuron burn per request varies by model size.',
    ],
    requiredEnvVars: ['CLOUDFLARE_API_TOKEN'],
    optionalEnvVars: ['CLOUDFLARE_ACCOUNT_ID'],
    defaultPriority: 4,
  },
  {
    id: 'nvidia',
    displayName: 'NVIDIA NIM',
    ecosystem: 'NVIDIA Build / NIM Hosted API',
    officialDocsUrl: 'https://build.nvidia.com/docs',
    endpointUrl: 'https://integrate.api.nvidia.com/v1/chat/completions',
    protocol: 'openai_compatible',
    freeTierStatus: 'trial_free',
    autoFallbackEligible: true,
    verificationStatus: 'verified',
    verifiedAt: REGISTRY_VERIFIED_AT,
    confidence: 'medium',
    requiresCreditCard: false,
    commercialUseAllowed: false,
    quotaPolicySummary:
      'Free prototyping & evaluation access without credit card (non-commercial). Rate limits (~40 RPM) are dynamic.',
    documentedCaps: {
      rpm: 40,
      rpd: 'unknown',
      tpm: 'unknown',
      tpd: 'unknown',
      monthlyLimitNote: 'Dynamic prototyping limit; non-commercial evaluation terms',
    },
    defaultModels: ['nvidia/nemotron-3.5-lightning-30b-a3b', 'google/gemma-3-12b-it'],
    freeModelAllowlist: [
      'nvidia/nemotron-3.5-lightning-30b-a3b',
      'google/gemma-3-12b-it',
      'nvidia/nemotron-3.5-bolt-e4b',
      'google/gemma-3-4b-it',
      'mistralai/mistral-large-4-1t-a52b',
    ],
    blockedPaidModels: [],
    capabilities: {
      indonesian: 8,
      math: 8,
      coding: 8,
      reasoning: 8,
      maxContextTokens: 32768,
      supportsStreaming: true,
      supportsMultimodal: false,
    },
    rateLimitHeadersSupported: false,
    restrictions: [
      'Strictly non-commercial prototyping / developer evaluation license.',
      'Configured via NVIDIA_NIM_API_KEY (fallback to legacy NVIDIA_API_KEY if present).',
    ],
    requiredEnvVars: ['NVIDIA_NIM_API_KEY'],
    optionalEnvVars: ['NVIDIA_API_KEY'],
    defaultPriority: 5,
  },
  {
    id: 'sambanova',
    displayName: 'SambaNova Cloud',
    ecosystem: 'SambaNova FastAPI',
    officialDocsUrl: 'https://docs.sambanova.ai/cloud/docs/get-started/rate-limits',
    endpointUrl: 'https://api.sambanova.ai/v1/chat/completions',
    protocol: 'openai_compatible',
    freeTierStatus: 'active_free',
    autoFallbackEligible: true,
    verificationStatus: 'verified',
    verifiedAt: REGISTRY_VERIFIED_AT,
    confidence: 'medium',
    requiresCreditCard: false,
    commercialUseAllowed: false,
    quotaPolicySummary:
      'Ongoing free tier without credit card (~20 RPM, strict ~20 RPD / ~200K TPD on many free models). Best reserved as deeper backup.',
    documentedCaps: {
      rpm: 20,
      rpd: 20,
      tpm: 'unknown',
      tpd: 200000,
    },
    defaultModels: ['gemma-4-31B-it', 'MiniMax-M3.1-Flash', 'gpt-oss-120b'],
    freeModelAllowlist: [
      'gemma-4-31B-it',
      'MiniMax-M3.1-Flash',
      'gpt-oss-120b',
      'GLM-5.3',
    ],
    blockedPaidModels: [],
    capabilities: {
      indonesian: 7,
      math: 8,
      coding: 8,
      reasoning: 8,
      maxContextTokens: 16384,
      supportsStreaming: true,
      supportsMultimodal: false,
    },
    rateLimitHeadersSupported: true,
    restrictions: [
      'Tight daily request/token quota on free tier (~20 RPD on flagship weights).',
    ],
    requiredEnvVars: ['SAMBANOVA_API_KEY'],
    defaultPriority: 6,
  },
  {
    id: 'mistral',
    displayName: 'Mistral La Plateforme',
    ecosystem: 'Mistral AI Experiment Mode',
    officialDocsUrl: 'https://docs.mistral.ai/deployment/laplateforme/tier/',
    endpointUrl: 'https://api.mistral.ai/v1/chat/completions',
    protocol: 'openai_compatible',
    freeTierStatus: 'active_free',
    autoFallbackEligible: true,
    verificationStatus: 'verified',
    verifiedAt: REGISTRY_VERIFIED_AT,
    confidence: 'medium',
    requiresCreditCard: false,
    commercialUseAllowed: false,
    quotaPolicySummary:
      'Experiment plan available without billing on open/small models; workspace quotas vary by console tier.',
    documentedCaps: {
      rpm: 'unknown',
      rpd: 'unknown',
      tpm: 'unknown',
      tpd: 'unknown',
      monthlyLimitNote: 'Organization/workspace specific limits shown in console.mistral.ai',
    },
    defaultModels: ['mistral-small-latest', 'open-mistral-nemo'],
    freeModelAllowlist: ['mistral-small-latest', 'open-mistral-nemo', 'codestral-latest'],
    blockedPaidModels: ['mistral-large-latest'],
    capabilities: {
      indonesian: 7,
      math: 8,
      coding: 9,
      reasoning: 8,
      maxContextTokens: 32768,
      supportsStreaming: true,
      supportsMultimodal: false,
    },
    rateLimitHeadersSupported: true,
    restrictions: [
      'Experiment tier enforces tight RPS/TPM depending on account verification.',
    ],
    requiredEnvVars: ['MISTRAL_API_KEY'],
    defaultPriority: 7,
  },
  {
    id: 'cohere',
    displayName: 'Cohere Trial API',
    ecosystem: 'Cohere Compatibility v1',
    officialDocsUrl: 'https://docs.cohere.com/docs/rate-limits',
    endpointUrl: 'https://api.cohere.com/compatibility/v1/chat/completions',
    protocol: 'openai_compatible',
    freeTierStatus: 'trial_free',
    autoFallbackEligible: true,
    verificationStatus: 'verified',
    verifiedAt: REGISTRY_VERIFIED_AT,
    confidence: 'high',
    requiresCreditCard: false,
    commercialUseAllowed: false,
    quotaPolicySummary:
      'Non-commercial Trial key without credit card capped strictly at 1,000 API calls/month and 20 RPM.',
    documentedCaps: {
      rpm: 20,
      rpd: 'unknown',
      tpm: 'unknown',
      tpd: 'unknown',
      monthlyLimitNote: 'Hard cap: 1,000 calls/month across all endpoints',
    },
    defaultModels: ['command-a-03-2025', 'c4ai-aya-expanse-32b'],
    freeModelAllowlist: ['command-a-03-2025', 'c4ai-aya-expanse-32b', 'command-r-08-2024'],
    blockedPaidModels: [],
    capabilities: {
      indonesian: 9,
      math: 7,
      coding: 7,
      reasoning: 8,
      maxContextTokens: 32768,
      supportsStreaming: true,
      supportsMultimodal: false,
    },
    rateLimitHeadersSupported: true,
    restrictions: [
      'Hard monthly cap of 1,000 API calls/month — reserve as last-resort free fallback.',
      'Strictly non-commercial evaluation.',
    ],
    requiredEnvVars: ['COHERE_API_KEY'],
    defaultPriority: 8,
  },
  {
    id: 'huggingface',
    displayName: 'Hugging Face Inference Providers',
    ecosystem: 'Hugging Face Router',
    officialDocsUrl: 'https://huggingface.co/docs/inference-providers/pricing',
    endpointUrl: 'https://router.huggingface.co/v1/chat/completions',
    protocol: 'openai_compatible',
    freeTierStatus: 'requires_credits',
    autoFallbackEligible: false,
    verificationStatus: 'credits_only_verified',
    verifiedAt: REGISTRY_VERIFIED_AT,
    confidence: 'high',
    requiresCreditCard: false,
    commercialUseAllowed: true,
    quotaPolicySummary:
      'No permanent free inference tier remaining for standard free accounts; requests without prepaid credits or PRO return HTTP 402 Payment Required. Excluded from automatic free fallback.',
    documentedCaps: {
      rpm: 0,
      rpd: 0,
      tpm: 0,
      tpd: 0,
      monthlyLimitNote: 'Requires PRO subscription or prepaid credits',
    },
    defaultModels: ['meta-llama/Llama-3.1-8B-Instruct'],
    freeModelAllowlist: [],
    blockedPaidModels: ['*'],
    capabilities: {
      indonesian: 7,
      math: 7,
      coding: 7,
      reasoning: 7,
      maxContextTokens: 16384,
      supportsStreaming: true,
      supportsMultimodal: false,
    },
    rateLimitHeadersSupported: false,
    restrictions: [
      'Disabled from automatic free failover to comply with NO SILENT PAID API USAGE.',
    ],
    requiredEnvVars: ['HF_TOKEN'],
    defaultPriority: 99,
  },
  {
    id: 'github_models',
    displayName: 'GitHub Models',
    ecosystem: 'GitHub Marketplace Models',
    officialDocsUrl: 'https://docs.github.com/en/github-models/about-github-models',
    endpointUrl: 'https://models.github.ai/inference/chat/completions',
    protocol: 'openai_compatible',
    freeTierStatus: 'discontinued',
    autoFallbackEligible: false,
    verificationStatus: 'discontinued_verified',
    verifiedAt: REGISTRY_VERIFIED_AT,
    confidence: 'high',
    requiresCreditCard: false,
    commercialUseAllowed: false,
    quotaPolicySummary:
      'RETIRED as of July 30, 2026 per GitHub lifecycle notice. Retained in discovery registry strictly for transparency and never invoked.',
    documentedCaps: {
      rpm: 0,
      rpd: 0,
      tpm: 0,
      tpd: 0,
      monthlyLimitNote: 'Discontinued July 30, 2026',
    },
    defaultModels: [],
    freeModelAllowlist: [],
    blockedPaidModels: ['*'],
    capabilities: {
      indonesian: 1,
      math: 1,
      coding: 1,
      reasoning: 1,
      maxContextTokens: 0,
      supportsStreaming: false,
      supportsMultimodal: false,
    },
    rateLimitHeadersSupported: false,
    restrictions: ['Service discontinued — permanently disabled in orchestrator.'],
    requiredEnvVars: [],
    defaultPriority: 100,
  },
];

export function getProviderRegistryMap(): Record<ProviderId, ProviderDiscoveryEntry> {
  const map = {} as Record<ProviderId, ProviderDiscoveryEntry>;
  for (const entry of GLOBAL_FREE_LLM_REGISTRY) {
    map[entry.id] = entry;
  }
  return map;
}

export function getProviderDiscoveryEntry(providerId: ProviderId): ProviderDiscoveryEntry {
  const found = GLOBAL_FREE_LLM_REGISTRY.find((p) => p.id === providerId);
  if (!found) {
    throw new Error(`Unknown LLM provider: ${providerId}`);
  }
  return found;
}

/**
 * Enforces NO SILENT PAID API USAGE.
 * Every provider/model selection must pass this strict allowlist check.
 */
export function isFreeTierEligibleModel(providerId: ProviderId, modelId: string): boolean {
  const entry = GLOBAL_FREE_LLM_REGISTRY.find((p) => p.id === providerId);
  if (!entry || !entry.autoFallbackEligible) return false;
  if (entry.freeTierStatus !== 'active_free' && entry.freeTierStatus !== 'trial_free') {
    return false;
  }

  const trimmed = (modelId || '').trim();
  if (!trimmed) return false;

  if (entry.blockedPaidModels.includes('*')) return false;
  if (entry.blockedPaidModels.includes(trimmed)) return false;

  if (providerId === 'openrouter') {
    return trimmed === 'openrouter/free' || trimmed.endsWith(':free');
  }

  return entry.freeModelAllowlist.includes(trimmed);
}
