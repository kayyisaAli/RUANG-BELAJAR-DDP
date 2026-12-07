import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AiChatHistoryMessage,
  AiConversationRecord,
  LearningMode,
  ProviderId,
  TutorLanguage,
} from '../../src/types/ai.ts';

const DEFAULT_AI_STORE_PATH = path.join(process.cwd(), '.ruangbareng-ai-store.json');
const MAX_CONVERSATIONS_PER_USER = 60;
const MAX_MESSAGES_PER_CONVERSATION = 120;

export class ConversationForbiddenError extends Error {
  readonly httpStatus = 403;
  constructor(message = 'Anda tidak memiliki izin untuk mengakses percakapan ini.') {
    super(message);
    this.name = 'ConversationForbiddenError';
  }
}

export class ConversationNotFoundError extends Error {
  readonly httpStatus = 404;
  constructor(message = 'Percakapan AI tidak ditemukan.') {
    super(message);
    this.name = 'ConversationNotFoundError';
  }
}

export class UserRateLimitError extends Error {
  readonly httpStatus = 429;
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    super(
      `Terlalu banyak permintaan dalam waktu singkat. Coba lagi dalam ${retryAfterSeconds} detik.`
    );
    this.name = 'UserRateLimitError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

interface AdminCredentialRecord {
  saltHex: string;
  hashHex: string;
  createdAt: string;
}

interface PersistedAiStorePayload {
  conversations: AiConversationRecord[];
  adminCredential?: AdminCredentialRecord;
}

export class AiConversationStore {
  private readonly storePath: string;
  private readonly persistToDisk: boolean;
  private conversations = new Map<string, AiConversationRecord>();
  private userRequestTimestamps = new Map<string, number[]>();
  private adminCredential: AdminCredentialRecord | null = null;
  private adminSessions = new Map<string, { actor: string; expiresAtMs: number }>();

  constructor(options: { storePath?: string; persistToDisk?: boolean } = {}) {
    this.storePath = options.storePath || DEFAULT_AI_STORE_PATH;
    this.persistToDisk = options.persistToDisk ?? true;
    if (this.persistToDisk) {
      this.load();
    }
  }

  private load() {
    try {
      if (!fs.existsSync(this.storePath)) return;
      const raw = fs.readFileSync(this.storePath, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<PersistedAiStorePayload>;
      if (Array.isArray(parsed.conversations)) {
        for (const conv of parsed.conversations) {
          if (conv && typeof conv.id === 'string' && typeof conv.userId === 'string') {
            this.conversations.set(conv.id, {
              ...conv,
              messages: Array.isArray(conv.messages) ? conv.messages : [],
            });
          }
        }
      }
      if (parsed.adminCredential?.saltHex && parsed.adminCredential?.hashHex) {
        this.adminCredential = parsed.adminCredential;
      }
    } catch {
      // Ignore corrupt/missing store
    }
  }

  private save() {
    if (!this.persistToDisk) return;
    try {
      const payload: PersistedAiStorePayload = {
        conversations: Array.from(this.conversations.values()),
        ...(this.adminCredential ? { adminCredential: this.adminCredential } : {}),
      };
      fs.writeFileSync(this.storePath, JSON.stringify(payload, null, 2), 'utf-8');
    } catch {
      // Ignore write error in read-only env
    }
  }

  // --------------------------------------------------------------------------
  // PER-USER SLIDING-WINDOW RATE LIMITER
  // --------------------------------------------------------------------------
  checkUserRateLimit(userId: string, maxRequestsPerMinute = 20): void {
    const now = Date.now();
    const cutoff = now - 60_000;
    const recent = (this.userRequestTimestamps.get(userId) || []).filter((ts) => ts >= cutoff);
    if (recent.length >= maxRequestsPerMinute) {
      const oldest = recent[0];
      const waitSec = Math.max(1, Math.ceil((oldest + 60_000 - now) / 1000));
      throw new UserRateLimitError(waitSec);
    }
    recent.push(now);
    this.userRequestTimestamps.set(userId, recent);
  }

  // --------------------------------------------------------------------------
  // USER-ISOLATED CONVERSATION CRUD
  // --------------------------------------------------------------------------
  listConversationsForUser(userId: string): AiConversationRecord[] {
    return Array.from(this.conversations.values())
      .filter((c) => c.userId === userId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getConversationForUser(userId: string, conversationId: string): AiConversationRecord {
    const conv = this.conversations.get(conversationId);
    if (!conv) {
      throw new ConversationNotFoundError();
    }
    if (conv.userId !== userId) {
      throw new ConversationForbiddenError();
    }
    return conv;
  }

  createConversation(params: {
    userId: string;
    title?: string;
    courseKode?: string;
    courseNama?: string;
    mode?: LearningMode;
    language?: TutorLanguage;
  }): AiConversationRecord {
    const now = new Date().toISOString();
    const id = `conv-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const conv: AiConversationRecord = {
      id,
      userId: params.userId,
      title: (params.title || 'Sesi Belajar AI Baru').trim().slice(0, 120) || 'Sesi Belajar AI Baru',
      courseKode: (params.courseKode || 'UMUM').trim().slice(0, 24),
      courseNama: (params.courseNama || 'Ilmu Komputer & Sistem Informasi').trim().slice(0, 120),
      mode: params.mode || 'EXPLAIN',
      language: params.language === 'en' ? 'en' : 'id',
      createdAt: now,
      updatedAt: now,
      totalTokensEstimated: 0,
      messages: [],
    };
    this.conversations.set(id, conv);
    this.enforceRetentionForUser(params.userId);
    this.save();
    return conv;
  }

  renameOrUpdateConversation(
    userId: string,
    conversationId: string,
    patch: { title?: string; mode?: LearningMode; language?: TutorLanguage; courseKode?: string; courseNama?: string }
  ): AiConversationRecord {
    const conv = this.getConversationForUser(userId, conversationId);
    if (typeof patch.title === 'string' && patch.title.trim()) {
      conv.title = patch.title.trim().slice(0, 120);
    }
    if (patch.mode) conv.mode = patch.mode;
    if (patch.language) conv.language = patch.language;
    if (typeof patch.courseKode === 'string') conv.courseKode = patch.courseKode.trim().slice(0, 24);
    if (typeof patch.courseNama === 'string') conv.courseNama = patch.courseNama.trim().slice(0, 120);
    conv.updatedAt = new Date().toISOString();
    this.save();
    return conv;
  }

  deleteConversation(userId: string, conversationId: string): void {
    const conv = this.getConversationForUser(userId, conversationId);
    this.conversations.delete(conv.id);
    this.save();
  }

  appendMessage(
    userId: string,
    conversationId: string,
    msg: Omit<AiChatHistoryMessage, 'id' | 'createdAt'>
  ): AiConversationRecord {
    const conv = this.getConversationForUser(userId, conversationId);
    const now = new Date().toISOString();
    const record: AiChatHistoryMessage = {
      ...msg,
      id: `msg-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      createdAt: now,
    };
    conv.messages.push(record);
    if (conv.messages.length > MAX_MESSAGES_PER_CONVERSATION) {
      conv.messages = conv.messages.slice(-MAX_MESSAGES_PER_CONVERSATION);
    }
    conv.mode = msg.mode;
    conv.language = msg.language;
    conv.updatedAt = now;
    if (msg.providerId) conv.lastProviderUsed = msg.providerId;
    if (msg.model) conv.lastModelUsed = msg.model;
    if (typeof msg.tokenEstimate === 'number') {
      conv.totalTokensEstimated += Math.max(0, msg.tokenEstimate);
    }
    // Auto-title on first user message if still using default title
    if (
      msg.role === 'user' &&
      conv.messages.filter((m) => m.role === 'user').length === 1 &&
      (conv.title === 'Sesi Belajar AI Baru' || conv.title.startsWith('Topik '))
    ) {
      const compact = msg.content.replace(/\s+/g, ' ').trim();
      conv.title = compact.length > 56 ? `${compact.slice(0, 53)}...` : compact;
    }
    this.save();
    return conv;
  }

  popLastAssistantTurnIfMatches(userId: string, conversationId: string): AiConversationRecord {
    const conv = this.getConversationForUser(userId, conversationId);
    if (conv.messages.length > 0 && conv.messages[conv.messages.length - 1].role === 'assistant') {
      conv.messages.pop();
      conv.updatedAt = new Date().toISOString();
      this.save();
    }
    return conv;
  }

  attachDocumentsToConversation(
    userId: string,
    conversationId: string,
    docs: import('../../src/types/ai.ts').AiConversationDocumentContext[]
  ): AiConversationRecord {
    const conv = this.getConversationForUser(userId, conversationId);
    if (!Array.isArray(conv.documents)) {
      conv.documents = [];
    }
    for (const doc of docs) {
      // Replace if same filename re-uploaded, else push
      conv.documents = conv.documents.filter((d) => d.fileName !== doc.fileName);
      conv.documents.push(doc);
    }
    if (conv.documents.length > 8) {
      conv.documents = conv.documents.slice(-8);
    }
    conv.updatedAt = new Date().toISOString();
    this.save();
    return conv;
  }

  removeDocumentFromConversation(
    userId: string,
    conversationId: string,
    docId: string
  ): AiConversationRecord {
    const conv = this.getConversationForUser(userId, conversationId);
    conv.documents = (conv.documents || []).filter((d) => d.id !== docId);
    conv.updatedAt = new Date().toISOString();
    this.save();
    return conv;
  }

  private enforceRetentionForUser(userId: string) {
    const userConvs = this.listConversationsForUser(userId);
    if (userConvs.length <= MAX_CONVERSATIONS_PER_USER) return;
    const toRemove = userConvs.slice(MAX_CONVERSATIONS_PER_USER);
    for (const c of toRemove) {
      this.conversations.delete(c.id);
    }
  }

  // --------------------------------------------------------------------------
  // SERVER-SIDE ADMIN ACCESS CONTROL (No Hardcoded Credentials)
  // --------------------------------------------------------------------------
  getAdminEmailsAllowlist(): Set<string> {
    const raw = process.env.RUANGBARENG_ADMIN_EMAILS || 'kayyisa.ali@ui.ac.id';
    return new Set(
      raw
        .split(',')
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean)
    );
  }

  isAuthorizedAdminEmail(email: string | null | undefined): boolean {
    if (!email) return false;
    return this.getAdminEmailsAllowlist().has(email.trim().toLowerCase());
  }

  isAdminPasscodeConfigured(): boolean {
    return Boolean((process.env.RUANGBARENG_ADMIN_PASSCODE || '').trim() || this.adminCredential);
  }

  private hashPasscode(passcode: string, saltHex: string): string {
    return crypto.scryptSync(passcode, saltHex, 64).toString('hex');
  }

  claimOrVerifyAdminPasscode(passcode: string, actorLabel = 'Admin RuangBareng'): string {
    const trimmed = (passcode || '').trim();
    if (trimmed.length < 8) {
      throw new Error('Passcode admin minimal 8 karakter.');
    }

    const envPasscode = (process.env.RUANGBARENG_ADMIN_PASSCODE || '').trim();
    if (envPasscode) {
      const a = Buffer.from(trimmed);
      const b = Buffer.from(envPasscode);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        throw new Error('Passcode admin tidak sesuai.');
      }
    } else if (!this.adminCredential) {
      // First-run admin setup claim (hashed with scrypt + random 16-byte salt)
      const saltHex = crypto.randomBytes(16).toString('hex');
      const hashHex = this.hashPasscode(trimmed, saltHex);
      this.adminCredential = {
        saltHex,
        hashHex,
        createdAt: new Date().toISOString(),
      };
      this.save();
    } else {
      const computedHex = this.hashPasscode(trimmed, this.adminCredential.saltHex);
      const a = Buffer.from(computedHex, 'hex');
      const b = Buffer.from(this.adminCredential.hashHex, 'hex');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        throw new Error('Passcode admin tidak sesuai.');
      }
    }

    const token = `rbadm_${crypto.randomBytes(24).toString('hex')}`;
    this.adminSessions.set(token, {
      actor: actorLabel,
      expiresAtMs: Date.now() + 8 * 3600 * 1000,
    });
    return token;
  }

  verifyAdminToken(token: string | null | undefined): { valid: boolean; actor?: string } {
    if (!token) return { valid: false };
    const entry = this.adminSessions.get(token);
    if (!entry) return { valid: false };
    if (Date.now() > entry.expiresAtMs) {
      this.adminSessions.delete(token);
      return { valid: false };
    }
    return { valid: true, actor: entry.actor };
  }

  revokeAdminToken(token: string | null | undefined): void {
    if (token) this.adminSessions.delete(token);
  }
}

export type { ProviderId };
