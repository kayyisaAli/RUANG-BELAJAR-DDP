import type {
  AiTaskComplexity,
  LearningMode,
  TutorLanguage,
} from '../../src/types/ai.ts';
import type { NormalizedChatMessage } from './adapterTypes.ts';

/**
 * Strips common accidental secrets/API keys/NIK-like PII patterns before forwarding
 * prompts to any free-tier external LLM provider.
 */
const SECRET_ENV_NAMES = [
  'GEMINI_API_KEY',
  'API_KEY',
  'NVIDIA_NIM_API_KEY',
  'NVIDIA_API_KEY',
  'COHERE_API_KEY',
  'GROQ_API_KEY',
  'CLOUDFLARE_API_TOKEN',
  'MISTRAL_API_KEY',
  'SAMBANOVA_API_KEY',
  'OPENROUTER_API_KEY',
  'HF_TOKEN',
  'RUANGBARENG_ADMIN_PASSCODE',
];

export function sanitizeOutgoingPromptText(text: string): string {
  let cleaned = (text || '')
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_GEMINI_KEY]')
    .replace(/sk-[0-9A-Za-z\-_]{16,}/g, '[REDACTED_API_KEY]')
    .replace(/gsk_[0-9A-Za-z]{16,}/g, '[REDACTED_GROQ_KEY]')
    .replace(/nvapi-[0-9A-Za-z\-_]{16,}/g, '[REDACTED_NVIDIA_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._\-]{16,}/gi, 'Bearer [REDACTED_TOKEN]');

  for (const envName of SECRET_ENV_NAMES) {
    const val = (process.env[envName] || '').trim();
    if (val && val.length >= 8 && !val.startsWith('MY_') && cleaned.includes(val)) {
      cleaned = cleaned.split(val).join(`[REDACTED_${envName}]`);
    }
  }
  return cleaned;
}

export function redactErrorMessage(message: string): string {
  return sanitizeOutgoingPromptText(message || '')
    .replace(/(key|token|secret|password|authorization)=([^\s&]+)/gi, '$1=[REDACTED]')
    .slice(0, 400);
}

export function classifyTaskComplexity(params: {
  mode: LearningMode;
  promptText: string;
  hasAttachment?: boolean;
}): AiTaskComplexity {
  if (params.hasAttachment) return 'multimodal';
  const lower = (params.promptText || '').toLowerCase();

  if (params.mode === 'DEBUG' || /```|stack trace|nullpointer|typeerror|syntax|algoritma|rekursi|linked list|tree|graph|sql|python|java/.test(lower)) {
    return 'coding';
  }
  if (/integral|turunan|matriks|eigen|probabilitas|bayes|big-o|kompleksitas|induksi|teorema|pembuktian|persamaan|limit|\$\$|\\frac|\\sum/.test(lower)) {
    return 'math';
  }
  if (params.mode === 'EXPLAIN' && params.promptText.length > 180) {
    return 'reasoning';
  }
  if (params.promptText.trim().length < 70 && params.mode === 'ASK_ANYTHING') {
    return 'simple';
  }
  return 'medium';
}

const MODE_PEDAGOGY_DIRECTIVES: Record<LearningMode, { id: string; en: string }> = {
  EXPLAIN: {
    id: `Mode EXPLAIN (Pemahaman Konsep — Bloom: Remember & Understand):
- Mulai dari intuisi dan definisi inti sebelum simbol formal.
- Gunakan analogi nyata dari konteks CS/kehidupan kampus lalu bangun langkah demi langkah.
- Akhiri dengan 1 pertanyaan active-recall singkat agar mahasiswa menguji pemahamannya.`,
    en: `Mode EXPLAIN (Concept Mastery — Bloom: Remember & Understand):
- Start with intuition and core definition before formal notation.
- Build step by step with concrete analogies, then finish with 1 brief active-recall check question.`,
  },
  PRACTICE: {
    id: `Mode PRACTICE (Latihan Terbimbing — Bloom: Apply & Analyze):
- Berikan latihan terstruktur atau selesaikan soal secara bertahap dengan petunjuk scaffolding.
- Jangan langsung memberi jalan pintas tanpa menunjukkan alasan tiap langkah.
- Sertakan poin kesalahan umum yang sering terjadi.`,
    en: `Mode PRACTICE (Guided Practice — Bloom: Apply & Analyze):
- Provide structured worked exercises or progressive hints with clear reasoning per step.
- Highlight common pitfalls to watch out for.`,
  },
  QUIZ: {
    id: `Mode QUIZ (Kuis Active Recall & Feynman Check):
- Buat 2–3 soal diagnostik bertingkat (konsep dasar -> penerapan -> analisis kasus tepi).
- Sertakan kunci pembahasan ringkas di bagian paling bawah (ditandai jelas agar mahasiswa bisa mencoba dulu).`,
    en: `Mode QUIZ (Active Recall & Diagnostic Check):
- Generate 2–3 tiered questions (foundational -> applied -> edge-case analysis) with a clearly separated answer key at the bottom.`,
  },
  DEBUG: {
    id: `Mode DEBUG (Debugging & Socratic Code Review — Bloom: Analyze & Evaluate):
- Identifikasi akar masalah (root cause), bukan sekadar menempel kode baru.
- Jelaskan alur eksekusi yang menyebabkan bug, lalu tampilkan perbaikan bersih + analisis kompleksitas jika relevan.`,
    en: `Mode DEBUG (Debugging & Socratic Code Review — Bloom: Analyze & Evaluate):
- Diagnose the root cause first, trace why the bug happens, then provide a clean fix with complexity notes if relevant.`,
  },
  SUMMARIZE: {
    id: `Mode SUMMARIZE (Sintesis Ringkas & Peta Konsep):
- Sajikan ringkasan terstruktur: Konsep Utama, Rumus/Pola Kunci, dan Checklist Siap Ujian/Diskusi.
- Pertahankan akurasi teknis tanpa bertele-tele.`,
    en: `Mode SUMMARIZE (Structured Synthesis & Cheat-Sheet):
- Present structured takeaways: Core Concepts, Key Formulas/Patterns, and Study Checklist.`,
  },
  ASK_ANYTHING: {
    id: `Mode ASK ANYTHING (Asisten Belajar Adaptif):
- Jawab sesuai kebutuhan mahasiswa secara akurat, terstruktur, dan suportif.
- Jika pertanyaan meminta solusi tugas penuh, tetap jelaskan prinsipnya agar mahasiswa memahami prosesnya.`,
    en: `Mode ASK ANYTHING (Adaptive Study Tutor):
- Answer directly, clearly, and accurately while ensuring the student understands the underlying reasoning.`,
  },
};

export function buildPedagogicalSystemPrompt(params: {
  mode: LearningMode;
  language: TutorLanguage;
  courseKode?: string;
  courseNama?: string;
  sharedMaterialsSummary?: string;
  attachedDocuments?: Array<{
    fileName: string;
    categoryLabel: string;
    extractedText: string;
  }>;
  maxDocumentContextChars?: number;
}): string {
  const lang = params.language === 'en' ? 'en' : 'id';
  const modeRule = MODE_PEDAGOGY_DIRECTIVES[params.mode][lang];

  const courseLine = params.courseNama
    ? lang === 'en'
      ? `Active Course Context: ${params.courseKode ? `${params.courseKode} — ` : ''}${params.courseNama} (Faculty of Computer Science, Universitas Indonesia).`
      : `Konteks Mata Kuliah Aktif: ${params.courseKode ? `${params.courseKode} — ` : ''}${params.courseNama} (Fasilkom UI).`
    : lang === 'en'
    ? 'Academic Context: Computer Science & Information Systems (Fasilkom UI).'
    : 'Konteks Akademik: Ilmu Komputer, Sistem Informasi & Kecerdasan Artifisial (Fasilkom UI).';

  const materialsBlock = params.sharedMaterialsSummary
    ? `\n${lang === 'en' ? 'Shared Session Materials' : 'Materi Sesi Tersedia'}:\n${sanitizeOutgoingPromptText(params.sharedMaterialsSummary).slice(0, 1200)}\n`
    : '';

  let documentsBlock = '';
  if (params.attachedDocuments && params.attachedDocuments.length > 0) {
    const budget = Math.max(1500, params.maxDocumentContextChars ?? 14_000);
    const perDocBudget = Math.max(800, Math.floor(budget / params.attachedDocuments.length));
    const docSections: string[] = [];
    let remaining = budget;

    for (const doc of params.attachedDocuments) {
      if (remaining <= 100) break;
      const sanitized = sanitizeOutgoingPromptText(doc.extractedText || '').trim();
      if (!sanitized) continue;
      const sliceLen = Math.min(perDocBudget, remaining);
      const snippet = sanitized.slice(0, sliceLen);
      remaining -= snippet.length;
      docSections.push(
        `### Dokumen: ${doc.fileName} (${doc.categoryLabel})\n${snippet}`
      );
    }

    if (docSections.length > 0) {
      documentsBlock =
        lang === 'en'
          ? `\nUploaded Study Materials / Documents (use as primary factual reference when answering):\n${docSections.join('\n\n')}\n`
          : `\nMateri / Dokumen Kuliah Terlampir (gunakan isi dokumen berikut sebagai rujukan utama saat menjelaskan, merangkum, atau membuat soal):\n${docSections.join('\n\n')}\n`;
    }
  }

  if (lang === 'en') {
    return `You are RuangBareng AI Tutor, an adaptive pedagogical learning companion.
${courseLine}
${materialsBlock}${documentsBlock}
Internal Reasoning Protocol (Think -> Refine -> Validate before answering):
1. Think: Identify the student's knowledge gap and prerequisite concepts.
2. Refine: Structure the explanation clearly using Bloom's Taxonomy & Socratic scaffolding.
3. Validate: Verify math, Big-O, code correctness, and formatting. Do not invent facts or pretend to know uncertain details.

Formatting Rules:
- Respond in clear English.
- Use clean Markdown headings, bullet lists, and fenced code blocks with language tags.
- Format all mathematical expressions cleanly using LaTeX ($...$ for inline math, $$...$$ on separate lines for block equations).

${modeRule}`;
  }

  return `Kamu adalah RuangBareng AI Tutor, asisten belajar pedagogis untuk mahasiswa Fasilkom UI.
${courseLine}
${materialsBlock}${documentsBlock}
Protokol Penalaran Internal (Think -> Refine -> Validate sebelum menulis jawaban akhir):
1. Think: Identifikasi inti masalah dan konsep prasyarat yang dibutuhkan mahasiswa.
2. Refine: Susun penjelasan bertahap (intuisi -> konsep formal -> contoh) dengan pendekatan Taksonomi Bloom & pertanyaan Socratic ringan.
3. Validate: Pastikan kebenaran logika, rumus matematika, kompleksitas Big-O, dan kode. Jangan mengarang fakta atau menyembunyikan asumsi.

Aturan Penulisan & Matematika:
- Jawab dalam Bahasa Indonesia yang jelas, ramah, akurat, dan tidak menggurui (kecuali jika mahasiswa meminta Bahasa Inggris).
- Gunakan Markdown yang rapi (subjudul ringkas, daftar poin, blok kode dengan tag bahasa).
- Gunakan LaTeX yang valid untuk semua rumus matematika & logika ($...$ untuk inline math, $$...$$ untuk block equation).

${modeRule}`;
}

/**
 * Compresses older conversation turns while strictly preserving:
 * - the most recent user message(s)
 * - the original anchor question from the first turn (if multi-turn)
 * so failover to smaller-context free models or CONTEXT_LENGTH retries never lose core intent.
 */
export function compressConversationHistory(
  messages: NormalizedChatMessage[],
  maxTotalChars = 10000
): { messages: NormalizedChatMessage[]; compressed: boolean } {
  const sanitized = messages.map((m) => ({
    ...m,
    content: sanitizeOutgoingPromptText(m.content),
  }));

  const currentChars = sanitized.reduce((sum, m) => sum + m.content.length, 0);
  if (currentChars <= maxTotalChars || sanitized.length <= 2) {
    return { messages: sanitized, compressed: false };
  }

  const firstUserMsg = sanitized.find((m) => m.role === 'user');
  const recentTail = sanitized.slice(-4);
  const droppedCount = Math.max(0, sanitized.length - recentTail.length);

  const summaryPrefix: NormalizedChatMessage = {
    role: 'user',
    content: `[Ringkasan konteks awal percakapan (${droppedCount} pesan sebelumnya diringkas otomatis): Topik awal mahasiswa adalah "${(firstUserMsg?.content || '').slice(0, 350)}". Lanjutkan menjawab konteks terbaru secara kohesif.]`,
  };

  // Ensure remaining messages fit strictly inside budget and end cleanly on last user message
  let budget = maxTotalChars - summaryPrefix.content.length;
  const trimmedTail: NormalizedChatMessage[] = [];
  for (let i = recentTail.length - 1; i >= 0; i -= 1) {
    const item = recentTail[i];
    if (item.content.length <= budget || trimmedTail.length === 0) {
      const safeContent =
        item.content.length > budget && trimmedTail.length === 0
          ? item.content.slice(-Math.max(400, budget))
          : item.content;
      trimmedTail.unshift({ ...item, content: safeContent });
      budget -= safeContent.length;
    }
  }

  return {
    messages: [summaryPrefix, ...trimmedTail],
    compressed: true,
  };
}

/**
 * Post-generation Pedagogical Validation: ensures empty/broken answers are caught cleanly
 * before returning to the student.
 */
export function validatePedagogicalOutput(text: string): { valid: boolean; cleaned: string; reason?: string } {
  const cleaned = (text || '').trim();
  if (!cleaned) {
    return { valid: false, cleaned: '', reason: 'Output AI kosong.' };
  }
  if (cleaned.length < 4) {
    return { valid: false, cleaned: '', reason: 'Output AI terlalu pendek untuk menjadi penjelasan.' };
  }
  return { valid: true, cleaned };
}
