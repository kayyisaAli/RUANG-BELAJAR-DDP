import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProviderHealthStatus, ProviderId, ProviderUsageSnapshot } from '../../src/types/ai.ts';
import type {
  ClassifiedProviderError,
  LlmProviderAdapter,
  NormalizedLlmRequest,
  NormalizedLlmResponse,
  ProviderHealthCheckResult,
} from './adapterTypes.ts';
import {
  OpenAiCompatibleAdapter,
  createDefaultExternalAdapters,
} from './adapters/openAiCompatibleAdapter.ts';
import {
  AiConversationStore,
  ConversationForbiddenError,
} from './conversationStore.ts';
import {
  OrchestratorStreamInterruptedError,
  OrchestratorUnavailableError,
  RuangBarengAiOrchestrator,
} from './orchestrator.ts';
import { compressConversationHistory } from './pedagogy.ts';
import {
  GLOBAL_FREE_LLM_REGISTRY,
  getProviderDiscoveryEntry,
  isFreeTierEligibleModel,
} from './providerRegistry.ts';
import { QuotaIntelligenceEngine } from './quotaEngine.ts';

class MockProviderAdapter implements LlmProviderAdapter {
  readonly providerId: ProviderId;
  private readonly quotaEngine: QuotaIntelligenceEngine;
  public configured: boolean;
  public callCount = 0;
  public capturedRequests: NormalizedLlmRequest[] = [];
  public onGenerate: (req: NormalizedLlmRequest, callNum: number) => Promise<NormalizedLlmResponse>;
  public onStream?: (
    req: NormalizedLlmRequest,
    onChunk: (deltaText: string) => void
  ) => Promise<NormalizedLlmResponse>;

  constructor(
    providerId: ProviderId,
    quotaEngine: QuotaIntelligenceEngine,
    options: {
      configured?: boolean;
      onGenerate?: (req: NormalizedLlmRequest, callNum: number) => Promise<NormalizedLlmResponse>;
      onStream?: (
        req: NormalizedLlmRequest,
        onChunk: (deltaText: string) => void
      ) => Promise<NormalizedLlmResponse>;
    } = {}
  ) {
    this.providerId = providerId;
    this.quotaEngine = quotaEngine;
    this.configured = options.configured ?? true;
    this.onGenerate =
      options.onGenerate ||
      (async (req) => ({
        providerId: this.providerId,
        model: req.model || getProviderDiscoveryEntry(this.providerId).defaultModels[0] || 'mock',
        text: `Penjelasan valid dari ${this.providerId} untuk mode ${req.mode}.`,
        latencyMs: 42,
        promptTokensEstimate: 50,
        completionTokensEstimate: 30,
        totalTokensEstimate: 80,
      }));
    this.onStream = options.onStream;
  }

  isConfigured(): boolean {
    return this.configured;
  }

  async generateResponse(req: NormalizedLlmRequest): Promise<NormalizedLlmResponse> {
    this.callCount += 1;
    this.capturedRequests.push(req);
    return this.onGenerate(req, this.callCount);
  }

  async streamResponse(
    req: NormalizedLlmRequest,
    onChunk: (deltaText: string) => void
  ): Promise<NormalizedLlmResponse> {
    this.callCount += 1;
    this.capturedRequests.push(req);
    if (this.onStream) {
      return this.onStream(req, onChunk);
    }
    const res = await this.onGenerate(req, this.callCount);
    onChunk(res.text);
    return res;
  }

  async checkHealth(): Promise<ProviderHealthCheckResult> {
    return {
      providerId: this.providerId,
      ok: this.configured,
      status: this.getProviderStatus(),
      latencyMs: 5,
      detail: 'mock',
    };
  }

  classifyError(error: unknown): ClassifiedProviderError {
    const errObj = (typeof error === 'object' && error !== null ? error : {}) as {
      status?: number;
      code?: string;
      message?: string;
    };
    const msg = error instanceof Error ? error.message : String(errObj.message || 'error');
    const status = errObj.status;

    if (status === 401 || status === 403 || msg.includes('INVALID_API_KEY')) {
      return {
        category: 'AUTH_ERROR',
        httpStatus: status || 401,
        retryable: false,
        shouldTripCircuit: true,
        shouldApplyCooldown: true,
        cooldownSeconds: 300,
        isConfigError: true,
        isContextTooLong: false,
        message: `Auth gagal pada ${this.providerId}`,
      };
    }

    if (status === 429 || msg.includes('429')) {
      return {
        category: 'RATE_LIMIT',
        httpStatus: 429,
        retryable: true,
        shouldTripCircuit: false,
        shouldApplyCooldown: true,
        cooldownSeconds: 45,
        isConfigError: false,
        isContextTooLong: false,
        message: `Rate limit 429 pada ${this.providerId}`,
      };
    }

    if (msg.includes('CONTEXT_LENGTH') || status === 413) {
      return {
        category: 'CONTEXT_LENGTH',
        httpStatus: 400,
        retryable: true,
        shouldTripCircuit: false,
        shouldApplyCooldown: false,
        cooldownSeconds: 0,
        isConfigError: false,
        isContextTooLong: true,
        message: 'Context length exceeded',
      };
    }

    if (status === 503 || status === 502 || msg.includes('UNAVAILABLE')) {
      return {
        category: 'UPSTREAM_5XX',
        httpStatus: status || 503,
        retryable: true,
        shouldTripCircuit: false,
        shouldApplyCooldown: true,
        cooldownSeconds: 30,
        isConfigError: false,
        isContextTooLong: false,
        message: `Upstream error pada ${this.providerId}`,
      };
    }

    return {
      category: 'NETWORK_ERROR',
      httpStatus: 502,
      retryable: true,
      shouldTripCircuit: false,
      shouldApplyCooldown: true,
      cooldownSeconds: 20,
      isConfigError: false,
      isContextTooLong: false,
      message: msg,
    };
  }

  getAvailableModels(): string[] {
    return [...getProviderDiscoveryEntry(this.providerId).freeModelAllowlist];
  }

  getUsage(): ProviderUsageSnapshot {
    return this.quotaEngine.getUsageSnapshot(this.providerId);
  }

  getRateLimits() {
    return {
      ...getProviderDiscoveryEntry(this.providerId).documentedCaps,
      officialRemainingRequests: null,
      officialRemainingTokens: null,
      officialResetAt: null,
    };
  }

  getProviderStatus(): ProviderHealthStatus {
    return this.quotaEngine.getRuntimeStatus(this.providerId, this.configured).health;
  }

  setCooldown(seconds: number, reason: string): void {
    this.quotaEngine.setCooldown(this.providerId, seconds, reason);
  }

  resetCooldown(): void {
    this.quotaEngine.resetCooldown(this.providerId, this.configured);
  }
}

function makeHttpError(status: number, message: string): Error & { status: number } {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}

describe('RuangBareng AI Intelligence — Multi-LLM Orchestrator & Failover Suite', () => {
  it('TEST 1: Gemini primary succeeds cleanly without failover', async () => {
    const qe = new QuotaIntelligenceEngine();
    const gemini = new MockProviderAdapter('gemini', qe);
    const groq = new MockProviderAdapter('groq', qe);

    const orch = new RuangBarengAiOrchestrator({
      quotaEngine: qe,
      adapters: [gemini, groq],
      sleepFn: async () => {},
    });

    const result = await orch.generate({
      userId: 'u1',
      mode: 'EXPLAIN',
      language: 'id',
      messages: [{ role: 'user', content: 'Jelaskan konsep binary search tree.' }],
    });

    assert.equal(result.providerId, 'gemini');
    assert.equal(result.failoverApplied, false);
    assert.equal(gemini.callCount, 1);
    assert.equal(groq.callCount, 0);
  });

  it('TEST 2: Gemini returns 429 -> automatically fails over to Groq and puts Gemini in COOLDOWN', async () => {
    const qe = new QuotaIntelligenceEngine();
    const gemini = new MockProviderAdapter('gemini', qe, {
      onGenerate: async () => {
        throw makeHttpError(429, '429 RESOURCE_EXHAUSTED');
      },
    });
    const groq = new MockProviderAdapter('groq', qe);

    const orch = new RuangBarengAiOrchestrator({
      quotaEngine: qe,
      adapters: [gemini, groq],
      sleepFn: async () => {},
    });

    const result = await orch.generate({
      userId: 'u1',
      mode: 'EXPLAIN',
      language: 'id',
      messages: [{ role: 'user', content: 'Apa itu time complexity O(n log n)?' }],
    });

    assert.equal(result.providerId, 'groq');
    assert.equal(result.failoverApplied, true);
    assert.deepEqual(result.attemptedProviders, ['gemini', 'groq']);
    assert.equal(gemini.getProviderStatus(), 'COOLDOWN');
    assert.equal(groq.getProviderStatus(), 'HEALTHY');
  });

  it('TEST 3: Groq returns 503 -> automatically fails over to OpenRouter (:free)', async () => {
    const qe = new QuotaIntelligenceEngine();
    const gemini = new MockProviderAdapter('gemini', qe, { configured: false });
    const groq = new MockProviderAdapter('groq', qe, {
      onGenerate: async () => {
        throw makeHttpError(503, '503 Service Unavailable');
      },
    });
    const openrouter = new MockProviderAdapter('openrouter', qe);

    const orch = new RuangBarengAiOrchestrator({
      quotaEngine: qe,
      adapters: [gemini, groq, openrouter],
      sleepFn: async () => {},
    });

    const result = await orch.generate({
      userId: 'u1',
      mode: 'PRACTICE',
      language: 'id',
      messages: [{ role: 'user', content: 'Latihan soal dynamic programming.' }],
    });

    assert.equal(result.providerId, 'openrouter');
    assert.ok(result.model === 'openrouter/free' || result.model.endsWith(':free'));
    assert.equal(result.failoverApplied, true);
  });

  it('TEST 4: OpenRouter unavailable -> automatically fails over to Cloudflare Workers AI', async () => {
    const qe = new QuotaIntelligenceEngine();
    const openrouter = new MockProviderAdapter('openrouter', qe, {
      onGenerate: async () => {
        throw makeHttpError(502, 'Bad gateway');
      },
    });
    const cloudflare = new MockProviderAdapter('cloudflare', qe);

    const orch = new RuangBarengAiOrchestrator({
      quotaEngine: qe,
      adapters: [openrouter, cloudflare],
      sleepFn: async () => {},
    });

    const result = await orch.generate({
      userId: 'u1',
      mode: 'SUMMARIZE',
      language: 'id',
      messages: [{ role: 'user', content: 'Rangkum normalisasi basis data 1NF sampai BCNF.' }],
    });

    assert.equal(result.providerId, 'cloudflare');
    assert.equal(result.failoverApplied, true);
  });

  it('TEST 5: All providers unavailable -> throws structured OrchestratorUnavailableError gracefully', async () => {
    const qe = new QuotaIntelligenceEngine();
    const gemini = new MockProviderAdapter('gemini', qe, {
      onGenerate: async () => {
        throw makeHttpError(429, '429 limit');
      },
    });
    const groq = new MockProviderAdapter('groq', qe, {
      onGenerate: async () => {
        throw makeHttpError(503, '503 busy');
      },
    });

    const orch = new RuangBarengAiOrchestrator({
      quotaEngine: qe,
      adapters: [gemini, groq],
      sleepFn: async () => {},
    });

    await assert.rejects(
      () =>
        orch.generate({
          userId: 'u1',
          mode: 'ASK_ANYTHING',
          messages: [{ role: 'user', content: 'Tes ketika semua provider down.' }],
        }),
      (err: unknown) => {
        assert.ok(err instanceof OrchestratorUnavailableError);
        assert.deepEqual(err.attemptedProviders, ['gemini', 'groq']);
        return true;
      }
    );

    const pub = orch.getPublicStatus();
    assert.equal(pub.assistantReady, false);
    assert.equal(pub.statusCode, 'UNAVAILABLE');
  });

  it('TEST 6: Provider recovers automatically after cooldown duration expires', async () => {
    let fakeNow = 1_700_000_000_000;
    const qe = new QuotaIntelligenceEngine(() => fakeNow);

    let failGemini = true;
    const gemini = new MockProviderAdapter('gemini', qe, {
      onGenerate: async () => {
        if (failGemini) {
          throw makeHttpError(429, '429 rate limited');
        }
        return {
          providerId: 'gemini',
          model: 'gemini-4-hydrogen',
          text: 'Gemini kembali sehat setelah cooldown berakhir.',
          latencyMs: 25,
          promptTokensEstimate: 20,
          completionTokensEstimate: 15,
          totalTokensEstimate: 35,
        };
      },
    });
    const groq = new MockProviderAdapter('groq', qe);

    const orch = new RuangBarengAiOrchestrator({
      quotaEngine: qe,
      adapters: [gemini, groq],
      sleepFn: async () => {},
    });

    // First request hits Gemini 429 -> falls over to Groq
    const first = await orch.generate({
      userId: 'u1',
      mode: 'EXPLAIN',
      messages: [{ role: 'user', content: 'Pertanyaan 1' }],
    });
    assert.equal(first.providerId, 'groq');
    assert.equal(gemini.getProviderStatus(), 'COOLDOWN');

    // Advance time 60 seconds beyond cooldown & allow Gemini to succeed
    fakeNow += 60_000;
    failGemini = false;

    const second = await orch.generate({
      userId: 'u1',
      mode: 'EXPLAIN',
      messages: [{ role: 'user', content: 'Pertanyaan 2' }],
    });
    assert.equal(second.providerId, 'gemini');
    assert.equal(gemini.getProviderStatus(), 'HEALTHY');
  });

  it('TEST 7: Conversation context is preserved seamlessly when switching providers', async () => {
    const qe = new QuotaIntelligenceEngine();
    const gemini = new MockProviderAdapter('gemini', qe, {
      onGenerate: async () => {
        throw makeHttpError(429, '429');
      },
    });
    const groq = new MockProviderAdapter('groq', qe);

    const orch = new RuangBarengAiOrchestrator({
      quotaEngine: qe,
      adapters: [gemini, groq],
      sleepFn: async () => {},
    });

    await orch.generate({
      userId: 'u1',
      mode: 'DEBUG',
      courseKode: 'CSGE602040',
      courseNama: 'Struktur Data & Algoritma',
      messages: [
        { role: 'user', content: 'Saya membuat QuickSort dengan pivot terakhir.' },
        { role: 'assistant', content: 'Bagus, bagaimana kondisi base case partisi kamu?' },
        { role: 'user', content: 'Terjadi StackOverflowError saat array sudah terurut.' },
      ],
    });

    assert.equal(groq.capturedRequests.length, 1);
    const sent = groq.capturedRequests[0];
    assert.match(sent.systemPrompt, /Struktur Data & Algoritma/);
    assert.equal(sent.messages.length, 3);
    assert.match(sent.messages[0].content, /QuickSort/);
    assert.match(sent.messages[2].content, /StackOverflowError/);
  });

  it('TEST 8: Strict user isolation — User B cannot read, rename, append, or delete User A conversation', () => {
    const store = new AiConversationStore({ persistToDisk: false });
    const convA = store.createConversation({
      userId: 'student-a',
      title: 'Catatan Privat Kalkulus',
      courseKode: 'CSGE601012',
      courseNama: 'Kalkulus 1',
    });

    assert.equal(store.listConversationsForUser('student-b').length, 0);
    assert.throws(
      () => store.getConversationForUser('student-b', convA.id),
      ConversationForbiddenError
    );
    assert.throws(
      () => store.renameOrUpdateConversation('student-b', convA.id, { title: 'Dibajak' }),
      ConversationForbiddenError
    );
    assert.throws(
      () =>
        store.appendMessage('student-b', convA.id, {
          role: 'user',
          content: 'Injected',
          mode: 'EXPLAIN',
          language: 'id',
        }),
      ConversationForbiddenError
    );
    assert.throws(
      () => store.deleteConversation('student-b', convA.id),
      ConversationForbiddenError
    );
    assert.equal(store.getConversationForUser('student-a', convA.id).title, 'Catatan Privat Kalkulus');
  });

  it('TEST 9: Duplicate requests with same idempotencyKey do not create duplicate upstream calls', async () => {
    const qe = new QuotaIntelligenceEngine();
    const gemini = new MockProviderAdapter('gemini', qe, {
      onGenerate: async () => {
        await new Promise((r) => setTimeout(r, 15));
        return {
          providerId: 'gemini',
          model: 'gemini-4-hydrogen',
          text: 'Jawaban tunggal terdeduplikasi.',
          latencyMs: 15,
          promptTokensEstimate: 20,
          completionTokensEstimate: 10,
          totalTokensEstimate: 30,
        };
      },
    });

    const orch = new RuangBarengAiOrchestrator({
      quotaEngine: qe,
      adapters: [gemini],
      sleepFn: async () => {},
    });

    const [r1, r2] = await Promise.all([
      orch.generate({
        userId: 'u1',
        idempotencyKey: 'same-submit-key-123',
        mode: 'EXPLAIN',
        messages: [{ role: 'user', content: 'Apa itu B-Tree?' }],
      }),
      orch.generate({
        userId: 'u1',
        idempotencyKey: 'same-submit-key-123',
        mode: 'EXPLAIN',
        messages: [{ role: 'user', content: 'Apa itu B-Tree?' }],
      }),
    ]);

    const r3 = await orch.generate({
      userId: 'u1',
      idempotencyKey: 'same-submit-key-123',
      mode: 'EXPLAIN',
      messages: [{ role: 'user', content: 'Apa itu B-Tree?' }],
    });

    assert.equal(gemini.callCount, 1);
    assert.equal(r1.text, 'Jawaban tunggal terdeduplikasi.');
    assert.equal(r2.text, r1.text);
    assert.equal(r3.deduplicated, true);
  });

  it('TEST 10: Invalid API key (401/403) triggers CONFIGURATION_ERROR, trips circuit, and records admin error log', async () => {
    const qe = new QuotaIntelligenceEngine();
    const gemini = new MockProviderAdapter('gemini', qe, {
      onGenerate: async () => {
        throw makeHttpError(403, 'INVALID_API_KEY');
      },
    });
    const groq = new MockProviderAdapter('groq', qe);

    const orch = new RuangBarengAiOrchestrator({
      quotaEngine: qe,
      adapters: [gemini, groq],
      sleepFn: async () => {},
    });

    const res = await orch.generate({
      userId: 'u1',
      mode: 'EXPLAIN',
      messages: [{ role: 'user', content: 'Jelaskan mutex dan semaphore.' }],
    });

    assert.equal(res.providerId, 'groq');
    assert.equal(gemini.getProviderStatus(), 'CONFIGURATION_ERROR');
    const overview = orch.getAdminOverview();
    const gemStatus = overview.providers.find((p) => p.id === 'gemini');
    assert.equal(gemStatus?.circuitBreaker, 'OPEN');
    assert.ok(overview.errorLogs.some((l) => l.providerId === 'gemini' && l.category === 'AUTH_ERROR'));

    // Second request must NOT hit misconfigured Gemini again
    await orch.generate({
      userId: 'u1',
      mode: 'EXPLAIN',
      messages: [{ role: 'user', content: 'Pertanyaan lanjutan.' }],
    });
    assert.equal(gemini.callCount, 1);
  });

  it('TEST 11: Long context / CONTEXT_LENGTH error compresses conversation while preserving first question & recent turn', async () => {
    const qe = new QuotaIntelligenceEngine();
    const gemini = new MockProviderAdapter('gemini', qe, {
      onGenerate: async (_req, callNum) => {
        if (callNum === 1) {
          throw makeHttpError(400, 'CONTEXT_LENGTH exceeded');
        }
        return {
          providerId: 'gemini',
          model: 'gemini-4-hydrogen',
          text: 'Berhasil dijawab setelah kompresi konteks.',
          latencyMs: 30,
          promptTokensEstimate: 100,
          completionTokensEstimate: 25,
          totalTokensEstimate: 125,
        };
      },
    });

    const orch = new RuangBarengAiOrchestrator({
      quotaEngine: qe,
      adapters: [gemini],
      sleepFn: async () => {},
    });

    const longMessages = Array.from({ length: 12 }, (_, idx) => ({
      role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content:
        idx === 0
          ? 'PERTANYAAN_AWAL_ASLI: Buktikan kompleksitas Merge Sort. ' + 'x'.repeat(600)
          : `Pesan ke-${idx} berisi pembahasan detail panjang. ` + 'y'.repeat(650),
    }));
    longMessages.push({
      role: 'user',
      content: 'Jadi berapa kompleksitas ruang tambahannya?',
    });

    const res = await orch.generate({
      userId: 'u1',
      mode: 'EXPLAIN',
      messages: longMessages,
    });

    assert.equal(res.validationStatus, 'compressed_context');
    assert.equal(gemini.callCount, 2);
    const compressedPayload = gemini.capturedRequests[1];
    assert.match(compressedPayload.messages[0].content, /PERTANYAAN_AWAL_ASLI/);
    assert.match(
      compressedPayload.messages[compressedPayload.messages.length - 1].content,
      /kompleksitas ruang/
    );

    const directCheck = compressConversationHistory(longMessages, 2500);
    assert.equal(directCheck.compressed, true);
  });

  it('TEST 12: Strictly enforces NO paid API fallback (blocks paid Gemini, non-:free OpenRouter, HF credits, GitHub Models)', async () => {
    assert.equal(isFreeTierEligibleModel('gemini', 'gemini-4-hydrogen'), true);
    assert.equal(isFreeTierEligibleModel('gemini', 'gemini-4-carbon'), false);
    assert.equal(isFreeTierEligibleModel('gemini', 'gemini-4-neon'), false);
    assert.equal(isFreeTierEligibleModel('openrouter', 'openrouter/free'), true);
    assert.equal(isFreeTierEligibleModel('openrouter', 'openai/gpt-4o'), false);
    assert.equal(isFreeTierEligibleModel('huggingface', 'meta-llama/Llama-3.1-8B-Instruct'), false);
    assert.equal(isFreeTierEligibleModel('github_models', 'gpt-4o-mini'), false);

    const qe = new QuotaIntelligenceEngine();
    const orch = new RuangBarengAiOrchestrator({
      quotaEngine: qe,
      adapters: [new MockProviderAdapter('gemini', qe)],
    });

    await assert.rejects(
      () =>
        orch.generate({
          userId: 'u1',
          mode: 'EXPLAIN',
          preferredProvider: 'gemini',
          preferredModel: 'gemini-4-carbon',
          messages: [{ role: 'user', content: 'Tes model berbayar' }],
        }),
      OrchestratorUnavailableError
    );

    // Ensure registry documents discontinued/credit-only providers cleanly
    const hf = GLOBAL_FREE_LLM_REGISTRY.find((p) => p.id === 'huggingface');
    const gh = GLOBAL_FREE_LLM_REGISTRY.find((p) => p.id === 'github_models');
    assert.equal(hf?.autoFallbackEligible, false);
    assert.equal(gh?.freeTierStatus, 'discontinued');
  });

  it('TEST 13: Stream interruption handling — fails over ONLY before first chunk; aborts safely after partial output', async () => {
    const qe = new QuotaIntelligenceEngine();
    const receivedChunks: string[] = [];

    // Case A: Failure BEFORE first chunk -> clean failover to Groq
    const geminiPreFail = new MockProviderAdapter('gemini', qe, {
      onStream: async () => {
        throw makeHttpError(429, '429 before first byte');
      },
    });
    const groqHealthy = new MockProviderAdapter('groq', qe, {
      onStream: async (_req, onChunk) => {
        onChunk('Halo ');
        onChunk('Mahasiswa!');
        return {
          providerId: 'groq',
          model: 'llama-3.3-70b-versatile',
          text: 'Halo Mahasiswa!',
          latencyMs: 20,
          promptTokensEstimate: 10,
          completionTokensEstimate: 5,
          totalTokensEstimate: 15,
        };
      },
    });

    const orchA = new RuangBarengAiOrchestrator({
      quotaEngine: qe,
      adapters: [geminiPreFail, groqHealthy],
      sleepFn: async () => {},
    });

    const streamOk = await orchA.stream(
      { userId: 'u1', mode: 'EXPLAIN', messages: [{ role: 'user', content: 'Hi' }] },
      (c) => receivedChunks.push(c)
    );
    assert.equal(streamOk.providerId, 'groq');
    assert.equal(receivedChunks.join(''), 'Halo Mahasiswa!');

    // Case B: Failure AFTER partial output emitted -> MUST abort cleanly without stitching Groq!
    const qeB = new QuotaIntelligenceEngine();
    const geminiMidDrop = new MockProviderAdapter('gemini', qeB, {
      onStream: async (_req, onChunk) => {
        onChunk('Langkah pertama adalah ');
        throw makeHttpError(503, 'Connection dropped mid-stream');
      },
    });
    const groqBackup = new MockProviderAdapter('groq', qeB);

    const orchB = new RuangBarengAiOrchestrator({
      quotaEngine: qeB,
      adapters: [geminiMidDrop, groqBackup],
      sleepFn: async () => {},
    });

    const partialCollected: string[] = [];
    await assert.rejects(
      () =>
        orchB.stream(
          { userId: 'u1', mode: 'EXPLAIN', messages: [{ role: 'user', content: 'Jelaskan DP' }] },
          (c) => partialCollected.push(c)
        ),
      (err: unknown) => {
        assert.ok(err instanceof OrchestratorStreamInterruptedError);
        assert.equal(err.partialText, 'Langkah pertama adalah ');
        return true;
      }
    );
    assert.equal(groqBackup.callCount, 0, 'Backup provider must NEVER stitch onto partial stream');
  });

  it('TEST 14: Application conversation store & admin controls stay operational when all AI providers are unavailable', () => {
    const qe = new QuotaIntelligenceEngine();
    const offlineGemini = new MockProviderAdapter('gemini', qe, { configured: false });
    const orch = new RuangBarengAiOrchestrator({
      quotaEngine: qe,
      adapters: [offlineGemini],
    });

    const store = new AiConversationStore({ persistToDisk: false });
    const conv = store.createConversation({
      userId: 'mahasiswa-ui',
      title: 'Belajar Mandiri Tanpa AI',
      courseKode: 'CSGE602040',
      courseNama: 'Struktur Data & Algoritma',
    });

    assert.equal(store.listConversationsForUser('mahasiswa-ui').length, 1);
    assert.equal(conv.title, 'Belajar Mandiri Tanpa AI');
    assert.equal(orch.getPublicStatus().statusCode, 'UNAVAILABLE');
    const overview = orch.getAdminOverview();
    assert.equal(overview.ok, true);
    assert.ok(overview.providers.length >= 10);
  });

  it('TEST 15: NVIDIA_NIM_API_KEY env var & Cloudflare Account ID auto-discovery work without leaking secrets', async () => {
    const nvidiaEntry = getProviderDiscoveryEntry('nvidia');
    assert.deepEqual(nvidiaEntry.requiredEnvVars, ['NVIDIA_NIM_API_KEY']);

    const prevNim = process.env.NVIDIA_NIM_API_KEY;
    const prevLegacy = process.env.NVIDIA_API_KEY;
    try {
      process.env.NVIDIA_NIM_API_KEY = 'nvapi-test-secret-key-999999';
      delete process.env.NVIDIA_API_KEY;
      const qe = new QuotaIntelligenceEngine();
      const externalAdapters = createDefaultExternalAdapters(qe);
      const nvidiaAdapter = externalAdapters.find((a) => a.providerId === 'nvidia');
      assert.equal(nvidiaAdapter?.isConfigured(), true);
    } finally {
      if (prevNim === undefined) delete process.env.NVIDIA_NIM_API_KEY;
      else process.env.NVIDIA_NIM_API_KEY = prevNim;
      if (prevLegacy === undefined) delete process.env.NVIDIA_API_KEY;
      else process.env.NVIDIA_API_KEY = prevLegacy;
    }

    // Cloudflare auto-discovers account ID from token when CLOUDFLARE_ACCOUNT_ID is absent
    const qeCf = new QuotaIntelligenceEngine();
    const calledUrls: string[] = [];
    const cfAdapter = new OpenAiCompatibleAdapter(qeCf, {
      providerId: 'cloudflare',
      getCredentials: () => ({ apiKey: 'cf-token-abc-123456' }),
      fetchImpl: async (url) => {
        const strUrl = String(url);
        calledUrls.push(strUrl);
        if (strUrl.includes('/client/v4/accounts?')) {
          return new Response(
            JSON.stringify({ success: true, result: [{ id: 'acc-discovered-777' }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: 'OK CF' } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    });

    const probe = await cfAdapter.probeConnection();
    assert.equal(probe.ok, true);
    assert.equal(probe.status, 'VERIFIED_OK');
    assert.ok(calledUrls.some((u) => u.includes('/client/v4/accounts')));
    assert.ok(calledUrls.some((u) => u.includes('/accounts/acc-discovered-777/ai/v1/chat/completions')));
  });

  it('TEST 16: MODEL_UNAVAILABLE (404) falls back across free models and fails over to next provider cleanly', async () => {
    const qe = new QuotaIntelligenceEngine();
    const attemptedModels: string[] = [];
    const groqModel404 = new OpenAiCompatibleAdapter(qe, {
      providerId: 'groq',
      getCredentials: () => ({ apiKey: 'gsk-fake-123456789' }),
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body || '{}')) as { model?: string };
        attemptedModels.push(body.model || '');
        return new Response(JSON.stringify({ error: { message: 'model not found' } }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    const mistralHealthy = new MockProviderAdapter('mistral', qe, {
      onGenerate: async (req) => {
        const last = req.messages[req.messages.length - 1]?.content || '';
        return {
          providerId: 'mistral',
          model: 'mistral-small-latest',
          text: `Jawaban konteks tetap terjaga: ${last}`,
          latencyMs: 30,
          promptTokensEstimate: 20,
          completionTokensEstimate: 12,
          totalTokensEstimate: 32,
        };
      },
    });

    const orch = new RuangBarengAiOrchestrator({
      quotaEngine: qe,
      adapters: [groqModel404, mistralHealthy],
      sleepFn: async () => {},
    });
    orch.updateProviderConfig('groq', { priority: 1 });
    orch.updateProviderConfig('mistral', { priority: 2 });

    const res = await orch.generate({
      userId: 'u-model-404',
      mode: 'EXPLAIN',
      messages: [
        { role: 'user', content: 'Apa itu BFS?' },
        { role: 'assistant', content: 'Breadth-First Search menelusuri per level.' },
        { role: 'user', content: 'Bandingkan dengan DFS.' },
      ],
    });

    assert.ok(attemptedModels.length >= 2, 'Should try fallback free models before failing over');
    assert.equal(res.providerId, 'mistral');
    assert.equal(res.failoverApplied, true);
    assert.ok(res.text.includes('Bandingkan dengan DFS.'));
    assert.equal(mistralHealthy.capturedRequests[0]?.messages.length, 3);
  });

  it('TEST 17: Provider priority & global settings persist to disk without writing secrets', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-ai-cfg-'));
    const cfgPath = path.join(tmpDir, 'ai-config.json');
    try {
      const qe1 = new QuotaIntelligenceEngine(Date.now, {
        persistToDisk: true,
        configFilePath: cfgPath,
      });
      const orch1 = new RuangBarengAiOrchestrator({ quotaEngine: qe1 });
      orch1.updateProviderConfig('openrouter', {
        priority: 1,
        activeModel: 'google/gemma-4-31b-it:free',
      });
      orch1.updateGlobalConfig({ softQuotaThresholdRatio: 0.75 });

      const rawSaved = fs.readFileSync(cfgPath, 'utf-8');
      assert.ok(!rawSaved.includes('API_KEY'));
      assert.ok(!rawSaved.includes('TOKEN'));

      // Simulated restart
      const qe2 = new QuotaIntelligenceEngine(Date.now, {
        persistToDisk: true,
        configFilePath: cfgPath,
      });
      const orch2 = new RuangBarengAiOrchestrator({ quotaEngine: qe2 });
      const orStatus = orch2.getProviderStatuses().find((p) => p.id === 'openrouter');
      assert.equal(orStatus?.priority, 1);
      assert.equal(orStatus?.activeModel, 'google/gemma-4-31b-it:free');
      assert.equal(orch2.getAdminOverview().config.softQuotaThresholdRatio, 0.75);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('TEST 18: testConnections runs real probes on configured providers, skips unconfigured, and redacts secrets', async () => {
    const qe = new QuotaIntelligenceEngine();
    const fakeSecret = 'sk-super-secret-nvidia-key-12345678';
    const prevKey = process.env.NVIDIA_NIM_API_KEY;
    process.env.NVIDIA_NIM_API_KEY = fakeSecret;
    try {
      const nvidiaAuthFail = new OpenAiCompatibleAdapter(qe, {
        providerId: 'nvidia',
        getCredentials: () => ({ apiKey: fakeSecret }),
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              error: { message: `Invalid key ${fakeSecret}` },
            }),
            { status: 401, headers: { 'Content-Type': 'application/json' } }
          ),
      });
      const groqUnconfigured = new OpenAiCompatibleAdapter(qe, {
        providerId: 'groq',
        getCredentials: () => ({ apiKey: '' }),
      });

      const orch = new RuangBarengAiOrchestrator({
        quotaEngine: qe,
        adapters: [nvidiaAuthFail, groqUnconfigured],
      });

      const results = await orch.testConnections();
      const nvidiaRes = results.find((r) => r.providerId === 'nvidia');
      const groqRes = results.find((r) => r.providerId === 'groq');

      assert.equal(nvidiaRes?.configured, true);
      assert.equal(nvidiaRes?.ok, false);
      assert.equal(nvidiaRes?.status, 'AUTH_ERROR');
      assert.ok(!nvidiaRes?.detail.includes(fakeSecret), 'Secret value must NEVER appear in probe detail');

      assert.equal(groqRes?.configured, false);
      assert.equal(groqRes?.ok, false);
      assert.equal(groqRes?.status, 'UNCONFIGURED');

      const overview = orch.getAdminOverview();
      for (const log of overview.errorLogs) {
        assert.ok(!log.message.includes(fakeSecret), 'Secret value must NEVER appear in errorLogs');
      }
    } finally {
      if (prevKey === undefined) delete process.env.NVIDIA_NIM_API_KEY;
      else process.env.NVIDIA_NIM_API_KEY = prevKey;
    }
  });
});
