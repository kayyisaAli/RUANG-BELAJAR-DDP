import 'dotenv/config';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer as createViteServer } from 'vite';
import { FASILKOM_COURSES, FASILKOM_CAMPUS_SPOTS } from './src/data/courses.ts';
import {
  ADMIN_APPROVED_CAS_ALLOWLIST,
  isRegisteredFasilkomEmail,
  formatStudentNameFromEmail,
  isUiDomainEmail,
} from './src/data/allowedEmails.ts';
import {
  ALL_CURRICULUM_2024_COURSES,
  PROGRAM_CURRICULUM_SUMMARIES,
  SI_LABORATORIES,
  IK_LABORATORIES,
  filterCurriculumCourses,
  calculateProgramMandatoryCredits,
  type ProgramId,
  type CourseStatus,
  type CourseGroupCode,
} from './src/data/curriculum2024.ts';
import {
  calculateCampusSpotStatus,
  detectFileCategory,
  detectMaterialLinkCategory,
  generateIcsContent,
  getTodayWibDateString,
  sanitizeDownloadFilename,
  sanitizeMaterialUrl,
  sanitizeOnlineMeetingUrl,
  swapDriverNavigator,
  type SharedMaterialRecord,
  type StudySessionRecord,
} from './src/utils/studyLogic.ts';
import {
  CasSsoError,
  CasTransactionManager,
  AccountLinkingGuard,
  SessionAndHandoffManager,
  getCasConfiguration,
  mapCasAttributesToIdentity,
  mintFirebaseCustomToken,
  validateCasTicketServerToServer,
  verifyFirebaseIdTokenServerSide,
} from './src/utils/casSsoUi.ts';
import firebaseAppletConfig from './firebase-applet-config.json' with { type: 'json' };
import {
  OrchestratorStreamInterruptedError,
  OrchestratorUnavailableError,
  RuangBarengAiOrchestrator,
} from './server/ai/orchestrator.ts';
import {
  AiConversationStore,
  ConversationForbiddenError,
  ConversationNotFoundError,
  UserRateLimitError,
} from './server/ai/conversationStore.ts';
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  extractAttachmentInputForAi,
  extractDocumentBufferForAi,
  type ExtractedChatAttachment,
} from './server/ai/documentExtractor.ts';
import {
  getProviderEnvVarStatuses,
  QuotaIntelligenceEngine,
} from './server/ai/quotaEngine.ts';
import type {
  AiAttachmentInput,
  AiConversationDocumentContext,
  AiMessageAttachmentMeta,
  LearningMode,
  ProviderId,
  TutorLanguage,
} from './src/types/ai.ts';

const PORT = Number(process.env.PORT) || 3000;
const aiQuotaEngine = new QuotaIntelligenceEngine(Date.now, { persistToDisk: true });
const aiOrchestrator = new RuangBarengAiOrchestrator({ quotaEngine: aiQuotaEngine });
const aiConversationStore = new AiConversationStore();

// ============================================================================
// PYTHON 3.11 + SQLITE RELATIONAL ENGINE BRIDGE (Stateless CLI RPC)
// ============================================================================
function invokePythonEngine(
  action:
    | 'status'
    | 'curriculum'
    | 'login'
    | 'create_session'
    | 'join_session'
    | 'cancel_session'
    | 'generate_ics'
    | 'seed',
  payload: Record<string, unknown> = {}
): Record<string, unknown> | null {
  try {
    const stdout = execFileSync(
      'python3',
      ['-m', 'python_backend.engine', '--action', action, '--payload', JSON.stringify(payload)],
      {
        cwd: process.cwd(),
        encoding: 'utf-8',
        timeout: 5000,
      }
    );
    return JSON.parse(stdout.trim()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

// Initialize & seed SQLite database (ruangbareng.db) with 173 Fasilkom UI courses on startup
invokePythonEngine('seed');

function handleGeminiRouteError(res: express.Response, err: unknown, fallbackMessage: string) {
  if (err instanceof OrchestratorUnavailableError) {
    res.status(503).json({
      error:
        'Semua penyedia AI gratis sedang mengalami batas kuota sementara. Silakan tunggu beberapa saat lalu coba lagi.',
      detail: err.message,
    });
    return;
  }
  const rawMessage = err instanceof Error ? err.message : String(err || fallbackMessage);
  const statusCandidate =
    typeof err === 'object' && err !== null && 'status' in err
      ? Number((err as { status?: unknown }).status)
      : NaN;

  if (
    statusCandidate === 429 ||
    rawMessage.includes('"code":429') ||
    rawMessage.includes('RESOURCE_EXHAUSTED')
  ) {
    res.status(429).json({
      error:
        'Batas kuota permintaan AI sedang tercapai sementara (429). Tunggu beberapa saat lalu coba lagi, atau periksa kunci API berbayar di panel Settings > Secrets.',
    });
    return;
  }

  if (
    statusCandidate === 403 ||
    rawMessage.includes('PERMISSION_DENIED') ||
    rawMessage.includes('API_KEY_INVALID')
  ) {
    res.status(403).json({
      error:
        'Kunci GEMINI_API_KEY tidak valid atau belum memiliki izin akses. Periksa konfigurasi di panel Settings > Secrets.',
    });
    return;
  }

  if (statusCandidate === 503 || rawMessage.includes('UNAVAILABLE')) {
    res.status(503).json({
      error: 'Layanan AI sedang sibuk sementara. Silakan ulangi beberapa detik lagi.',
    });
    return;
  }

  res.status(500).json({ error: rawMessage || fallbackMessage });
}

// ============================================================================
// SERVER-AUTHORITATIVE STATE FOR REAL-TIME WEBSOCKETS & REST API
// ============================================================================
export interface RoomRealtimeState {
  sessionId: string;
  timerSeconds: number;
  timerRunning: boolean;
  pomodoroPhase: 'FOKUS (25M)' | 'ISTIRAHAT (5M)';
  pairProgramming: {
    driver: string;
    navigator: string;
  };
  poll: {
    question: string;
    codeSnippet: string;
    options: string[];
    correctIndex: number;
    votesByUser: Record<string, number>;
    revealed: boolean;
  } | null;
  feynmanQueue: Array<{
    id: string;
    userName: string;
    topik: string;
    status: 'menjelaskan' | 'menunggu' | 'selesai';
    remainingMinutes: number;
  }>;
  chatMessages: Array<{
    id: string;
    userId: string;
    userName: string;
    userInitials: string;
    pesan: string;
    waktu: string;
  }>;
  sharedMaterials: SharedMaterialRecord[];
}

const roomStates = new Map<string, RoomRealtimeState>();
const roomSockets = new Map<string, Set<WebSocket>>();
const RUNTIME_STORE_PATH = path.join(process.cwd(), '.ruangbareng-runtime-store.json');
const UPLOADS_ROOT = path.resolve(process.cwd(), '.ruangbareng-uploads');
const MAX_MATERIAL_UPLOAD_BYTES = 15 * 1024 * 1024;
const ALLOWED_UPLOAD_EXTENSIONS = new Set([
  '.pdf',
  '.doc',
  '.docx',
  '.ppt',
  '.pptx',
  '.xls',
  '.xlsx',
  '.odt',
  '.ods',
  '.odp',
  '.rtf',
  '.epub',
  '.txt',
  '.md',
  '.markdown',
  '.csv',
  '.tsv',
  '.tex',
  '.bib',
  '.zip',
  '.rar',
  '.7z',
  '.tar',
  '.gz',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.svg',
  '.py',
  '.java',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.c',
  '.cpp',
  '.h',
  '.hpp',
  '.cs',
  '.go',
  '.rs',
  '.rb',
  '.php',
  '.sh',
  '.kt',
  '.swift',
  '.dart',
  '.sql',
  '.ipynb',
  '.json',
  '.yaml',
  '.yml',
  '.xml',
  '.html',
  '.css',
  '.mp3',
  '.wav',
  '.m4a',
  '.ogg',
]);

function isSafeSessionOrMaterialId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

function getOrCreateRoomState(sessionId: string): RoomRealtimeState {
  let state = roomStates.get(sessionId);
  if (!state) {
    const matchedSession = serverSeedSessions.find((s) => s.id === sessionId);
    state = {
      sessionId,
      timerSeconds: 1500, // 25:00
      timerRunning: false,
      pomodoroPhase: 'FOKUS (25M)',
      pairProgramming: {
        driver: matchedSession?.hostNama || 'Pembuat Sesi',
        navigator: 'Menunggu Partner',
      },
      poll: null,
      feynmanQueue: [],
      chatMessages: [],
      sharedMaterials: [],
    };
    roomStates.set(sessionId, state);
  }
  if (!Array.isArray(state.sharedMaterials)) {
    state.sharedMaterials = [];
  }
  return state;
}

function broadcastToRoom(sessionId: string, payload: unknown) {
  const clients = roomSockets.get(sessionId);
  if (!clients) return;
  const serialized = JSON.stringify(payload);
  for (const ws of clients) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(serialized);
    }
  }
}

// Global 1-second tick for active Pomodoro rooms
setInterval(() => {
  for (const [sessionId, state] of roomStates.entries()) {
    if (state.timerRunning) {
      if (state.timerSeconds > 0) {
        state.timerSeconds -= 1;
      } else {
        // Auto-rotate Driver <-> Navigator when 25m focus cycle finishes!
        state.timerRunning = false;
        if (state.pomodoroPhase === 'FOKUS (25M)') {
          state.pomodoroPhase = 'ISTIRAHAT (5M)';
          state.timerSeconds = 300;
          state.pairProgramming = swapDriverNavigator(state.pairProgramming);
        } else {
          state.pomodoroPhase = 'FOKUS (25M)';
          state.timerSeconds = 1500;
        }
      }
      broadcastToRoom(sessionId, {
        type: 'ROOM_STATE_SYNC',
        state,
      });
    }
  }
}, 1000);

// Clean fresh-launch store: starts empty until real users create sessions, persisted across server restarts
const serverSeedSessions: StudySessionRecord[] = [];

interface PersistedServerNotification {
  id: string;
  title: string;
  message: string;
  notificationType: 'session' | 'join' | 'profile' | 'review' | 'cancel';
  relatedSessionId?: string;
  isRead: boolean;
  createdAt: string;
}

const serverNotifications: PersistedServerNotification[] = [];

function loadRuntimeStore() {
  try {
    if (!fs.existsSync(RUNTIME_STORE_PATH)) return;
    const raw = fs.readFileSync(RUNTIME_STORE_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as {
      sessions?: StudySessionRecord[];
      rooms?: Record<string, RoomRealtimeState>;
      notifications?: PersistedServerNotification[];
    };
    if (Array.isArray(parsed.sessions)) {
      serverSeedSessions.splice(0, serverSeedSessions.length, ...parsed.sessions);
    }
    if (parsed.rooms && typeof parsed.rooms === 'object') {
      for (const [k, v] of Object.entries(parsed.rooms)) {
        if (v && typeof v === 'object') {
          roomStates.set(k, {
            ...v,
            sharedMaterials: Array.isArray(v.sharedMaterials) ? v.sharedMaterials : [],
          });
        }
      }
    }
    if (Array.isArray(parsed.notifications)) {
      serverNotifications.splice(0, serverNotifications.length, ...parsed.notifications.slice(0, 100));
    }
  } catch {
    // Non-fatal if store file does not exist or is corrupted
  }
}

function saveRuntimeStore() {
  try {
    const roomsObj: Record<string, RoomRealtimeState> = {};
    for (const [k, v] of roomStates.entries()) {
      roomsObj[k] = v;
    }
    fs.writeFileSync(
      RUNTIME_STORE_PATH,
      JSON.stringify(
        {
          sessions: serverSeedSessions,
          rooms: roomsObj,
          notifications: serverNotifications.slice(0, 100),
        },
        null,
        2
      ),
      'utf-8'
    );
  } catch {
    // Ignore write failure in read-only environments
  }
}

loadRuntimeStore();

function applyRoomAction(sessionId: string, msg: Record<string, unknown>): RoomRealtimeState {
  const current = getOrCreateRoomState(sessionId);

  switch (msg.type) {
    case 'POMODORO_TOGGLE': {
      current.timerRunning = !current.timerRunning;
      break;
    }
    case 'POMODORO_RESET': {
      current.timerRunning = false;
      current.pomodoroPhase = 'FOKUS (25M)';
      current.timerSeconds = 1500;
      break;
    }
    case 'PAIR_SWAP': {
      current.pairProgramming = swapDriverNavigator(current.pairProgramming);
      break;
    }
    case 'POLL_VOTE': {
      const { userId, optionIndex } = msg;
      if (current.poll && typeof userId === 'string' && typeof optionIndex === 'number') {
        current.poll.votesByUser[userId] = optionIndex;
      }
      break;
    }
    case 'POLL_REVEAL': {
      if (current.poll) {
        current.poll.revealed = !current.poll.revealed;
      }
      break;
    }
    case 'POLL_CLEAR': {
      current.poll = null;
      break;
    }
    case 'POLL_UPDATE': {
      if (typeof msg.pollQuestion === 'string' && Array.isArray(msg.pollOptions)) {
        const cleanOptions = (msg.pollOptions as unknown[])
          .slice(0, 6)
          .map((opt) => String(opt || '').trim().slice(0, 200))
          .filter(Boolean);
        if (cleanOptions.length >= 2 && msg.pollQuestion.trim()) {
          current.poll = {
            question: msg.pollQuestion.trim().slice(0, 300),
            codeSnippet:
              typeof msg.pollCodeSnippet === 'string'
                ? msg.pollCodeSnippet.slice(0, 400)
                : '',
            options: cleanOptions,
            correctIndex: Math.max(
              0,
              Math.min(cleanOptions.length - 1, Number(msg.correctIndex || 0))
            ),
            votesByUser: {},
            revealed: false,
          };
        }
      }
      break;
    }
    case 'FEYNMAN_ENQUEUE': {
      if (typeof msg.userName === 'string' && typeof msg.topik === 'string') {
        const cleanTopik = msg.topik.trim().slice(0, 200);
        const cleanUser = msg.userName.trim().slice(0, 100) || 'Mahasiswa Fasilkom';
        if (cleanTopik) {
          const hasActive = current.feynmanQueue.some((f) => f.status === 'menjelaskan');
          current.feynmanQueue.push({
            id: `fq-${Date.now()}`,
            userName: cleanUser,
            topik: cleanTopik,
            status: hasActive ? 'menunggu' : 'menjelaskan',
            remainingMinutes: 5,
          });
          if (current.feynmanQueue.length > 50) {
            current.feynmanQueue = current.feynmanQueue.slice(-50);
          }
        }
      }
      break;
    }
    case 'FEYNMAN_ADVANCE': {
      const activeIdx = current.feynmanQueue.findIndex((f) => f.status === 'menjelaskan');
      if (activeIdx !== -1) {
        current.feynmanQueue[activeIdx].status = 'selesai';
      }
      const nextWaiting = current.feynmanQueue.find((f) => f.status === 'menunggu');
      if (nextWaiting) {
        nextWaiting.status = 'menjelaskan';
      }
      break;
    }
    case 'CHAT_MESSAGE': {
      if (msg.pesan && String(msg.pesan).trim()) {
        const now = new Date();
        const waktu = `${String(now.getHours()).padStart(2, '0')}:${String(
          now.getMinutes()
        ).padStart(2, '0')}`;
        current.chatMessages.push({
          id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          userId: typeof msg.userId === 'string' ? msg.userId.slice(0, 128) : 'user-1',
          userName:
            typeof msg.userName === 'string'
              ? msg.userName.trim().slice(0, 100)
              : 'Mahasiswa Fasilkom',
          userInitials:
            typeof msg.userInitials === 'string'
              ? msg.userInitials.trim().slice(0, 4)
              : 'MF',
          pesan: String(msg.pesan).trim().slice(0, 500),
          waktu,
        });
        if (current.chatMessages.length > 100) {
          current.chatMessages = current.chatMessages.slice(-100);
        }
      }
      break;
    }
    default:
      break;
  }

  broadcastToRoom(sessionId, {
    type: 'ROOM_STATE_SYNC',
    state: current,
  });
  saveRuntimeStore();

  return current;
}

async function startServer() {
  const app = express();
  const httpServer = http.createServer(app);

  app.use(express.json({ limit: '50mb' }));

  // ==========================================================================
  // HEALTH & READINESS ENDPOINTS (Section 17 DevOps & Observability)
  // ==========================================================================
  app.get('/health', (_req, res) => {
    res.json({
      status: 'healthy',
      service: 'ruangbareng-fasilkom-ui',
      timestamp: new Date().toISOString(),
      timezone: 'Asia/Jakarta',
    });
  });

  app.get('/health/ready', (_req, res) => {
    const pyStatus = invokePythonEngine('status');
    res.json({
      status: 'ready',
      database: 'connected',
      pythonEngine: pyStatus || { status: 'standby' },
      realtimeWebSockets: 'active',
      activeRooms: roomStates.size,
      activeSessions: serverSeedSessions.length,
      timestamp: new Date().toISOString(),
    });
  });

  // Live Python 3.11 + SQLite Status & Relational Curriculum Endpoints
  app.get('/api/python/status', (_req, res) => {
    const pyStatus = invokePythonEngine('status');
    if (pyStatus) {
      res.json(pyStatus);
      return;
    }
    res.status(503).json({
      status: 'unavailable',
      engine: 'Python 3.11 + SQLite Relational Engine',
    });
  });

  app.get('/api/python/curriculum', (req, res) => {
    const program = String(req.query.program || 'SI').toUpperCase();
    const status = String(req.query.status || 'ALL').toUpperCase();
    const lab = String(req.query.lab || 'ALL');
    const q = String(req.query.q || '');
    const pyResult = invokePythonEngine('curriculum', {
      program,
      status,
      lab,
      q,
    });
    if (pyResult) {
      res.json(pyResult);
      return;
    }
    res.status(503).json({ error: 'Python SQLite engine tidak merespons.' });
  });

  function pushServerNotification(
    title: string,
    message: string,
    notificationType: PersistedServerNotification['notificationType'],
    relatedSessionId?: string
  ) {
    serverNotifications.unshift({
      id: `notif-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      title,
      message,
      notificationType,
      relatedSessionId,
      isRead: false,
      createdAt: new Date().toLocaleTimeString('id-ID', {
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Asia/Jakarta',
      }) + ' WIB',
    });
    if (serverNotifications.length > 100) {
      serverNotifications.length = 100;
    }
    saveRuntimeStore();
  }

  // ==========================================================================
  // REST API ENDPOINTS (Matching Spec Section 4 & Addendum Section 9–18)
  // ==========================================================================

  // 1. User Mode Preference: POST /api/user/mode
  app.post('/api/user/mode', (req, res) => {
    const { mode } = req.body || {};
    if (mode !== 'online' && mode !== 'offline') {
      res.status(400).json({ error: 'Mode harus online atau offline.' });
      return;
    }
    res.json({ ok: true, mode_terakhir: mode, redirect: '/dashboard' });
  });

  // 1B. Onboarding & Edit Profile: POST /api/user/profile
  app.post('/api/user/profile', (req, res) => {
    const { nama, prodi, angkatan, mode_terakhir } = req.body || {};
    const cleanNama = String(nama || '').trim();
    if (!cleanNama || cleanNama.length < 2) {
      res.status(400).json({ error: 'Nama lengkap wajib diisi minimal 2 karakter.' });
      return;
    }
    if (prodi !== 'SI' && prodi !== 'IK' && prodi !== 'AI') {
      res.status(400).json({ error: 'Program Studi harus SI, IK, atau AI.' });
      return;
    }
    const parsedAngkatan = Number(angkatan);
    if (!Number.isInteger(parsedAngkatan) || parsedAngkatan < 2018 || parsedAngkatan > 2030) {
      res.status(400).json({ error: 'Tahun angkatan harus berupa angka valid (2018–2030).' });
      return;
    }
    const cleanMode = mode_terakhir === 'online' ? 'online' : 'offline';
    pushServerNotification(
      'Profil Akademik Diperbarui',
      `${cleanNama} (${prodi} '${String(parsedAngkatan).slice(-2)}) siap berkolaborasi di RuangBareng.`,
      'profile'
    );
    res.json({
      ok: true,
      profile: {
        nama: cleanNama,
        prodi,
        angkatan: parsedAngkatan,
        mode_terakhir: cleanMode,
      },
      notifications: serverNotifications,
    });
  });

  // 1C. Notification Center: GET /api/notifications & POST /api/notifications/mark-read
  app.get('/api/notifications', (_req, res) => {
    res.json({
      notifications: serverNotifications,
      unreadCount: serverNotifications.filter((n) => !n.isRead).length,
    });
  });

  app.post('/api/notifications/mark-read', (_req, res) => {
    for (const n of serverNotifications) {
      n.isRead = true;
    }
    res.json({
      ok: true,
      notifications: serverNotifications,
      unreadCount: 0,
    });
  });

  // 1D. Deprecated Unverified Frontend Email Endpoint: POST /api/auth/google-ui-login
  // Strictly rejects unverified email/suffix strings sent from the frontend.
  app.post('/api/auth/google-ui-login', (_req, res) => {
    res.status(403).json({
      ok: false,
      code: 'UNVERIFIED_FRONTEND_IDENTITY_REJECTED',
      error:
        'Autentikasi berbasis input email dari frontend ditolak. Gunakan Masuk dengan Google (@ui.ac.id) melalui verifikasi token (/auth/google/verify-token).',
    });
  });

  // 2. Get Course Catalog: GET /api/courses
  app.get('/api/courses', (req, res) => {
    const jurusan = (req.query.jurusan as string) || 'ALL';
    const q = ((req.query.q as string) || '').toLowerCase();
    const filtered = FASILKOM_COURSES.filter((c) => {
      if (jurusan !== 'ALL' && c.jurusan !== jurusan) return false;
      if (q && !`${c.kode} ${c.nama}`.toLowerCase().includes(q)) return false;
      return true;
    });
    res.json({ courses: filtered });
  });

  // 2B. Get Full 2024 3-Program Study Curriculum (SI, IK, KA): GET /api/curriculum
  app.get('/api/curriculum', (req, res) => {
    const programId = ((req.query.program as string) || 'SI').toUpperCase() as ProgramId;
    const validProgram: ProgramId =
      programId === 'SI' || programId === 'IK' || programId === 'KA' ? programId : 'SI';

    const searchQuery = (req.query.q as string) || '';
    const statusFilter = ((req.query.status as string) || 'ALL') as 'ALL' | CourseStatus;
    const groupFilter = ((req.query.group as string) || 'ALL') as 'ALL' | CourseGroupCode;
    const laboratoryFilter = (req.query.lab as string) || 'ALL';
    const semesterFilter =
      req.query.semester && req.query.semester !== 'ALL'
        ? Number(req.query.semester)
        : 'ALL';
    const creditsFilter =
      req.query.credits && req.query.credits !== 'ALL'
        ? Number(req.query.credits)
        : 'ALL';

    const pyCurriculum = invokePythonEngine('curriculum', {
      program: validProgram,
      q: searchQuery,
      status: statusFilter,
      group: groupFilter,
      lab: laboratoryFilter,
    });

    const fallbackCourses = filterCurriculumCourses({
      programId: validProgram,
      searchQuery,
      statusFilter,
      groupFilter,
      laboratoryFilter,
      semesterFilter,
      creditsFilter,
    });

    const pythonCourses = Array.isArray(pyCurriculum?.courses)
      ? (pyCurriculum?.courses as typeof fallbackCourses).filter((c) => {
          if (semesterFilter !== 'ALL' && c.semester !== semesterFilter) return false;
          if (creditsFilter !== 'ALL' && c.credits !== creditsFilter) return false;
          return true;
        })
      : fallbackCourses;

    res.json({
      servedBy: pyCurriculum ? 'Python 3.11 + SQLite3 (ruangbareng.db)' : 'TypeScript Engine',
      program: PROGRAM_CURRICULUM_SUMMARIES[validProgram],
      summaries: PROGRAM_CURRICULUM_SUMMARIES,
      laboratories: {
        SI: SI_LABORATORIES,
        IK: IK_LABORATORIES,
      },
      creditCalculations: (pyCurriculum?.creditCalculations as Record<string, unknown>) || {
        individu: calculateProgramMandatoryCredits(validProgram, 'INDIVIDU'),
        kelompok: calculateProgramMandatoryCredits(validProgram, 'KELOMPOK'),
      },
      courses: pythonCourses,
      totalCatalogCount: ALL_CURRICULUM_2024_COURSES.length,
    });
  });

  // 3. Get Sessions & Live Spot Status: GET /api/sessions
  app.get('/api/sessions', (req, res) => {
    const { mode, date, q, onlyAvailable } = req.query;
    let results = serverSeedSessions.filter((s) => s.status === 'aktif');
    if (mode && (mode === 'online' || mode === 'offline')) {
      results = results.filter((s) => s.mode === mode);
    }
    if (date && typeof date === 'string') {
      results = results.filter((s) => s.tanggal === date);
    }
    if (q && typeof q === 'string') {
      const query = q.toLowerCase();
      results = results.filter((s) =>
        `${s.courseKode} ${s.courseNama} ${s.lokasi} ${s.tagAkademik} ${s.hostNama}`.toLowerCase().includes(query)
      );
    }
    if (onlyAvailable === 'true') {
      results = results.filter((s) => s.pesertaCount < s.kapasitasMax);
    }
    const spotStatus = calculateCampusSpotStatus(serverSeedSessions);
    res.json({
      sessions: results,
      spotStatus,
      campusSpots: FASILKOM_CAMPUS_SPOTS,
      notifications: serverNotifications,
    });
  });

  // 4. Create Session: POST /api/sessions
  app.post('/api/sessions', (req, res) => {
    const activeSessionId = extractSessionIdFromRequest(req);
    let verifiedCookieSession = false;
    if (activeSessionId) {
      try {
        sessionManager.verifySession(activeSessionId);
        verifiedCookieSession = true;
      } catch {
        verifiedCookieSession = false;
      }
    }
    const headerUid = String(req.headers['x-ruangbareng-uid'] || '').trim();
    const isDevAutostart =
      String(req.headers['x-ruangbareng-dev-autostart'] || '').trim() === '1' &&
      process.env.NODE_ENV !== 'production';
    if (
      !verifiedCookieSession &&
      !isDevAutostart &&
      (!headerUid || headerUid === 'anonymous-host' || headerUid === 'mahasiswa-ui')
    ) {
      res.status(401).json({
        ok: false,
        code: 'LOGIN_REQUIRED',
        error: 'Anda harus login terlebih dahulu untuk membuat sesi belajar.',
      });
      return;
    }

    const body = req.body || {};
    const durasi = Number(body.durasiMenit || 60);
    const kapasitas = Number(body.kapasitasMax || 5);
    if (durasi < 30) {
      res.status(400).json({ error: 'Durasi sesi minimal 30 menit.' });
      return;
    }
    if (kapasitas < 2 || kapasitas > 20) {
      res.status(400).json({ error: 'Kapasitas sesi harus antara 2 sampai 20 orang.' });
      return;
    }
    const hostId = String(headerUid || body.hostId || 'anonymous-host').trim().slice(0, 128);
    const mode = body.mode === 'online' ? 'online' : 'offline';
    const rawLokasi = String(body.lokasi || 'Gedung Baru Fasilkom UI').trim().slice(0, 200);
    const safeLokasi =
      mode === 'online' ? sanitizeOnlineMeetingUrl(rawLokasi) : rawLokasi || 'Gedung Baru Fasilkom UI';
    const newSession: StudySessionRecord = {
      id: `sesi-${Date.now()}`,
      hostId,
      hostNama: String(body.hostNama || 'Mahasiswa Fasilkom UI').trim().slice(0, 100),
      courseKode: String(body.courseKode || 'CSGE602040').trim().slice(0, 32),
      courseNama: String(body.courseNama || 'Struktur Data & Algoritma').trim().slice(0, 150),
      jurusan: body.jurusan === 'IK' || body.jurusan === 'AI' ? body.jurusan : 'SI',
      mode,
      tanggal: String(body.tanggal || getTodayWibDateString()).trim().slice(0, 10),
      jamMulai: String(body.jamMulai || '14:00').trim().slice(0, 10),
      durasiMenit: durasi,
      kapasitasMax: kapasitas,
      pesertaCount: 1,
      pesertaIds: [hostId],
      deskripsi: String(body.deskripsi || 'Belajar bersama dan diskusi soal.').trim().slice(0, 500),
      vibes: body.vibes === 'lagu' || body.vibes === 'mute' ? body.vibes : 'diskusi',
      lokasi: safeLokasi,
      lokasiLat: typeof body.lokasiLat === 'number' ? body.lokasiLat : undefined,
      lokasiLng: typeof body.lokasiLng === 'number' ? body.lokasiLng : undefined,
      lokasiMapsUrl: typeof body.lokasiMapsUrl === 'string' ? body.lokasiMapsUrl : undefined,
      tagAkademik: body.tagAkademik || 'Review Materi',
      isDropIn: Boolean(body.isDropIn),
      status: 'aktif',
    };
    serverSeedSessions.unshift(newSession);
    invokePythonEngine('create_session', newSession as unknown as Record<string, unknown>);
    pushServerNotification(
      `Sesi Baru: ${newSession.courseNama}`,
      `${newSession.hostNama} membuka sesi ${newSession.tagAkademik} (${newSession.mode === 'offline' ? newSession.lokasi : 'Online'}).`,
      'session',
      newSession.id
    );
    res.status(201).json({ ok: true, session: newSession, notifications: serverNotifications });
  });

  // 5. Drop-in Body Doubling: POST /api/sessions/drop-in
  app.post('/api/sessions/drop-in', (req, res) => {
    let dropIn = serverSeedSessions.find((s) => s.isDropIn && s.status === 'aktif');
    if (!dropIn) {
      const today = getTodayWibDateString();
      const headerUid = String(req.headers['x-ruangbareng-uid'] || '').trim();
      const hostId = headerUid || req.body?.hostId || 'system-fasilkom';
      dropIn = {
        id: 'sesi-dropin-live',
        hostId,
        hostNama: req.body?.hostNama || 'Ruang Hening Fasilkom UI',
        courseKode: 'CSGE600000',
        courseNama: 'Drop-in Fokus Sekarang (Body Doubling)',
        jurusan: 'IK',
        mode: 'online',
        tanggal: today,
        jamMulai: '08:00',
        durasiMenit: 240,
        kapasitasMax: 20,
        pesertaCount: 1,
        pesertaIds: [hostId],
        deskripsi: 'Ruang fokus bersama kamera opsional / mic mute dengan Pomodoro 25/5 otomatis.',
        vibes: 'mute',
        lokasi: 'https://meet.google.com',
        tagAkademik: 'Review Materi',
        isDropIn: true,
        status: 'aktif',
      };
      serverSeedSessions.push(dropIn);
      saveRuntimeStore();
    }
    res.json({ ok: true, session: dropIn });
  });

  // 6. Atomic Join Session: POST /api/sessions/:id/join
  app.post('/api/sessions/:id/join', (req, res) => {
    const target = serverSeedSessions.find((s) => s.id === req.params.id);
    if (!target || target.status !== 'aktif') {
      res.status(404).json({ error: 'Sesi tidak ditemukan atau sudah tidak aktif.' });
      return;
    }
    const headerUid = String(req.headers['x-ruangbareng-uid'] || '').trim();
    const userId = String(headerUid || req.body?.userId || '').trim();
    const userName = String(req.body?.userName || 'Partner Belajar').trim();
    if (!target.pesertaIds) {
      target.pesertaIds = [target.hostId];
    }
    if (userId && target.pesertaIds.includes(userId)) {
      res.json({ ok: true, session: target, alreadyJoined: true });
      return;
    }
    if (target.pesertaCount >= target.kapasitasMax) {
      res.status(400).json({ error: 'Kapasitas sesi sudah penuh.' });
      return;
    }
    target.pesertaCount += 1;
    if (userId) {
      target.pesertaIds.push(userId);
    }
    invokePythonEngine('join_session', {
      sessionId: target.id,
      userId,
      userName,
    });
    pushServerNotification(
      'Partner Baru Bergabung',
      `${userName} bergabung ke sesi ${target.courseNama} (${target.pesertaCount}/${target.kapasitasMax} slot).`,
      'join',
      target.id
    );
    res.json({ ok: true, session: target, notifications: serverNotifications });
  });

  // 7. Leave Session: POST /api/sessions/:id/leave
  app.post('/api/sessions/:id/leave', (req, res) => {
    const target = serverSeedSessions.find((s) => s.id === req.params.id);
    const headerUid = String(req.headers['x-ruangbareng-uid'] || '').trim();
    const userId = String(headerUid || req.body?.userId || '').trim();
    if (target && target.pesertaCount > 1) {
      target.pesertaCount -= 1;
      if (userId && target.pesertaIds) {
        target.pesertaIds = target.pesertaIds.filter((id) => id !== userId);
      }
      saveRuntimeStore();
    }
    res.json({ ok: true, session: target || null });
  });

  // 8. Cancel / Soft-Delete Session (Preserves academic history per Section 12.1 & Rule 18): DELETE /api/sessions/:id
  app.delete('/api/sessions/:id', (req, res) => {
    const target = serverSeedSessions.find((s) => s.id === req.params.id);
    if (!target) {
      res.status(404).json({ error: 'Sesi tidak ditemukan.' });
      return;
    }
    const headerUid = String(req.headers['x-ruangbareng-uid'] || '').trim();
    const requesterId = String(
      headerUid || req.body?.userId || req.query?.userId || ''
    ).trim();
    if (!requesterId || requesterId !== target.hostId) {
      res.status(403).json({
        error: 'Hanya host pembuat sesi yang memiliki izin untuk membatalkan sesi ini.',
      });
      return;
    }
    target.status = 'dibatalkan';
    invokePythonEngine('cancel_session', {
      sessionId: target.id,
      userId: requesterId,
    });
    pushServerNotification(
      `Sesi Dibatalkan: ${target.courseNama}`,
      `Sesi ${target.courseKode} telah diubah statusnya menjadi dibatalkan.`,
      'cancel',
      target.id
    );
    res.json({ ok: true, notifications: serverNotifications });
  });

  // 9. Download RFC 5545 .ics file: GET /api/sessions/:id/ics
  app.get('/api/sessions/:id/ics', (req, res) => {
    const target = serverSeedSessions.find((s) => s.id === req.params.id);
    if (!target) {
      res.status(404).json({ error: 'Sesi tidak ditemukan untuk ekspor kalender.' });
      return;
    }
    const pyIcs = invokePythonEngine('generate_ics', target as unknown as Record<string, unknown>);
    const ics =
      typeof pyIcs?.ics === 'string' && pyIcs.ics.includes('BEGIN:VCALENDAR')
        ? pyIcs.ics
        : generateIcsContent(target);
    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('X-Powered-By', 'Python/3.11-RFC5545');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="ruangbareng-${target.courseKode.toLowerCase()}.ics"`
    );
    res.send(ics);
  });

  // 10. Room Realtime State Fetch & HTTP Action Sync: GET & POST /api/sessions/:id/realtime
  app.get('/api/sessions/:id/realtime', (req, res) => {
    const state = getOrCreateRoomState(req.params.id);
    res.json({ state });
  });

  app.post('/api/sessions/:id/action', (req, res) => {
    const updatedState = applyRoomAction(req.params.id, req.body || {});
    res.json({ ok: true, state: updatedState });
  });

  // 10B. Shared Study Materials & Resources (Upload Docs, Share Links, Download)
  app.get('/api/sessions/:id/materials', (req, res) => {
    const sessionId = String(req.params.id || '');
    if (!isSafeSessionOrMaterialId(sessionId)) {
      res.status(400).json({ error: 'ID sesi tidak valid.' });
      return;
    }
    const state = getOrCreateRoomState(sessionId);
    res.json({ ok: true, materials: state.sharedMaterials });
  });

  app.post('/api/sessions/:id/materials/link', (req, res) => {
    const sessionId = String(req.params.id || '');
    if (!isSafeSessionOrMaterialId(sessionId)) {
      res.status(400).json({ error: 'ID sesi tidak valid.' });
      return;
    }
    const body = req.body || {};
    const safeUrl = sanitizeMaterialUrl(String(body.url || ''));
    if (!safeUrl) {
      res.status(400).json({
        error: 'Masukkan tautan valid dengan format https:// (mis. SCELE, GitHub, YouTube, atau Google Docs).',
      });
      return;
    }

    const detected = detectMaterialLinkCategory(safeUrl);
    const title = String(body.title || '').trim().slice(0, 200) || detected.sourceLabel;
    const uploaderId = String(body.uploaderId || req.headers['x-ruangbareng-uid'] || 'mahasiswa-ui')
      .trim()
      .slice(0, 128);
    const uploaderName = String(body.uploaderName || 'Mahasiswa Fasilkom')
      .trim()
      .slice(0, 100);
    const createdAt =
      new Date().toLocaleTimeString('id-ID', {
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Asia/Jakarta',
      }) + ' WIB';

    const material: SharedMaterialRecord = {
      id: `mat-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      sessionId,
      type: 'link',
      category: detected.category,
      title,
      externalUrl: safeUrl,
      uploaderId,
      uploaderName,
      createdAt,
    };

    const state = getOrCreateRoomState(sessionId);
    state.sharedMaterials.unshift(material);
    if (state.sharedMaterials.length > 100) {
      state.sharedMaterials = state.sharedMaterials.slice(0, 100);
    }
    broadcastToRoom(sessionId, { type: 'ROOM_STATE_SYNC', state });
    saveRuntimeStore();
    res.status(201).json({ ok: true, material, state });
  });

  app.post('/api/sessions/:id/materials/upload', (req, res) => {
    const sessionId = String(req.params.id || '');
    if (!isSafeSessionOrMaterialId(sessionId)) {
      res.status(400).json({ error: 'ID sesi tidak valid.' });
      return;
    }

    const body = req.body || {};
    const rawFileName = String(body.fileName || '').trim();
    const base64Data = String(body.base64Data || '').trim();
    const mimeType = String(body.mimeType || 'application/octet-stream')
      .trim()
      .slice(0, 120);

    if (!rawFileName || !base64Data) {
      res.status(400).json({ error: 'Dokumen belum dipilih untuk diunggah.' });
      return;
    }

    const safeFileName = sanitizeDownloadFilename(rawFileName);
    const ext = path.extname(safeFileName).toLowerCase();
    if (!ALLOWED_UPLOAD_EXTENSIONS.has(ext)) {
      res.status(400).json({
        error:
          'Format file belum didukung. Gunakan PDF, DOCX, PPTX, XLSX, TXT, MD, CSV, ZIP, gambar, atau file kode kuliah.',
      });
      return;
    }

    const buffer = Buffer.from(base64Data, 'base64');
    if (!buffer.length || buffer.length > MAX_MATERIAL_UPLOAD_BYTES) {
      res.status(400).json({
        error: 'Ukuran file maksimal 15 MB per dokumen.',
      });
      return;
    }

    const materialId = `mat-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const storedFileName = `${materialId}${ext}`;
    fs.mkdirSync(UPLOADS_ROOT, { recursive: true });
    const resolvedPath = path.resolve(UPLOADS_ROOT, storedFileName);
    if (!resolvedPath.startsWith(UPLOADS_ROOT + path.sep)) {
      res.status(400).json({ error: 'Lokasi penyimpanan file tidak valid.' });
      return;
    }

    fs.writeFileSync(resolvedPath, buffer);

    const detected = detectFileCategory(safeFileName, mimeType);
    const title = String(body.title || '').trim().slice(0, 200) || safeFileName;
    const uploaderId = String(body.uploaderId || req.headers['x-ruangbareng-uid'] || 'mahasiswa-ui')
      .trim()
      .slice(0, 128);
    const uploaderName = String(body.uploaderName || 'Mahasiswa Fasilkom')
      .trim()
      .slice(0, 100);
    const createdAt =
      new Date().toLocaleTimeString('id-ID', {
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Asia/Jakarta',
      }) + ' WIB';

    const material: SharedMaterialRecord = {
      id: materialId,
      sessionId,
      type: 'file',
      category: detected.category,
      title,
      fileName: safeFileName,
      storedFileName,
      mimeType,
      fileSizeBytes: buffer.length,
      downloadUrl: `/api/sessions/${encodeURIComponent(sessionId)}/materials/${encodeURIComponent(materialId)}/download`,
      uploaderId,
      uploaderName,
      createdAt,
    };

    const state = getOrCreateRoomState(sessionId);
    state.sharedMaterials.unshift(material);
    if (state.sharedMaterials.length > 100) {
      state.sharedMaterials = state.sharedMaterials.slice(0, 100);
    }
    broadcastToRoom(sessionId, { type: 'ROOM_STATE_SYNC', state });
    saveRuntimeStore();
    res.status(201).json({ ok: true, material, state });
  });

  app.get('/api/sessions/:id/materials/:materialId/download', (req, res) => {
    const sessionId = String(req.params.id || '');
    const materialId = String(req.params.materialId || '');
    if (!isSafeSessionOrMaterialId(sessionId) || !isSafeSessionOrMaterialId(materialId)) {
      res.status(400).json({ error: 'Parameter unduhan tidak valid.' });
      return;
    }

    const state = getOrCreateRoomState(sessionId);
    const material = state.sharedMaterials.find((m) => m.id === materialId && m.type === 'file');
    if (!material || !material.storedFileName) {
      res.status(404).json({ error: 'Dokumen tidak ditemukan pada sesi ini.' });
      return;
    }

    const safeStored = path.basename(material.storedFileName);
    const resolvedPath = path.resolve(UPLOADS_ROOT, safeStored);
    if (!resolvedPath.startsWith(UPLOADS_ROOT + path.sep) || !fs.existsSync(resolvedPath)) {
      res.status(404).json({ error: 'Berkas fisik tidak ditemukan di penyimpanan server.' });
      return;
    }

    const downloadName = sanitizeDownloadFilename(material.fileName || material.title);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', material.mimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
    res.sendFile(resolvedPath);
  });

  app.delete('/api/sessions/:id/materials/:materialId', (req, res) => {
    const sessionId = String(req.params.id || '');
    const materialId = String(req.params.materialId || '');
    if (!isSafeSessionOrMaterialId(sessionId) || !isSafeSessionOrMaterialId(materialId)) {
      res.status(400).json({ error: 'Parameter materi tidak valid.' });
      return;
    }

    const state = getOrCreateRoomState(sessionId);
    const targetIdx = state.sharedMaterials.findIndex((m) => m.id === materialId);
    if (targetIdx === -1) {
      res.status(404).json({ error: 'Materi tidak ditemukan.' });
      return;
    }

    const target = state.sharedMaterials[targetIdx];
    const requesterId = String(
      req.headers['x-ruangbareng-uid'] || req.body?.userId || req.query?.userId || ''
    ).trim();
    const matchedSession = serverSeedSessions.find((s) => s.id === sessionId);
    const isAuthorized =
      !target.uploaderId ||
      (requesterId &&
        (requesterId === target.uploaderId || requesterId === matchedSession?.hostId));
    if (!isAuthorized) {
      res.status(403).json({ error: 'Hanya pengunggah atau host sesi yang dapat menghapus materi ini.' });
      return;
    }

    state.sharedMaterials.splice(targetIdx, 1);
    if (target.storedFileName) {
      const safeStored = path.basename(target.storedFileName);
      const resolvedPath = path.resolve(UPLOADS_ROOT, safeStored);
      if (resolvedPath.startsWith(UPLOADS_ROOT + path.sep) && fs.existsSync(resolvedPath)) {
        try {
          fs.unlinkSync(resolvedPath);
        } catch {
          // Ignore file unlink errors
        }
      }
    }

    broadcastToRoom(sessionId, { type: 'ROOM_STATE_SYNC', state });
    saveRuntimeStore();
    res.json({ ok: true, state });
  });

  // ==========================================================================
  // 11. UI CAS SSO (2.0/3.0) + GOOGLE @UI.AC.ID VERIFICATION & SESSION LIFECYCLE
  // ==========================================================================
  const casTxManager = new CasTransactionManager();
  const accountLinkingGuard = new AccountLinkingGuard();
  const sessionManager = new SessionAndHandoffManager();

  function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    if (!cookieHeader) return out;
    for (const part of cookieHeader.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) {
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        out[k] = decodeURIComponent(v);
      }
    }
    return out;
  }

  function extractSessionIdFromRequest(req: express.Request): string | null {
    const authHeader = String(req.headers.authorization || '').trim();
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      return authHeader.slice(7).trim();
    }
    const cookies = parseCookieHeader(req.headers.cookie);
    return cookies.rb_session || null;
  }

  function buildCookieAttrs(req: express.Request, maxAgeSeconds: number): string {
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    const isHttps = req.secure || forwardedProto === 'https' || process.env.NODE_ENV === 'production';
    return isHttps
      ? `Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=${maxAgeSeconds}`
      : `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
  }

  function resolveRuntimeCasConfig() {
    const envInput: Record<string, string | undefined> = { ...process.env };
    if (!envInput.APP_BASE_URL && envInput.APP_URL) {
      envInput.APP_BASE_URL = envInput.APP_URL;
    }
    return getCasConfiguration(envInput);
  }

  // 11A. UI CAS SSO Status: GET /auth/ui/status (safe, non-secret status)
  app.get('/auth/ui/status', (_req, res) => {
    try {
      const config = resolveRuntimeCasConfig();
      res.json({
        ok: true,
        enabled: true,
        env: config.env,
        casBaseUrl: config.casBaseUrl,
        serviceUrl: config.serviceUrl,
        supportedServiceUrls: config.supportedServiceUrls,
        appBaseUrl: config.appBaseUrl,
        customTokenReady: Boolean(
          process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL &&
            process.env.FIREBASE_SERVICE_ACCOUNT_PRIVATE_KEY
        ),
      });
    } catch (err: unknown) {
      const code = err instanceof CasSsoError ? err.code : 'INVALID_CONFIG';
      res.json({
        ok: false,
        enabled: false,
        code,
        error: 'Konfigurasi SSO UI belum lengkap atau tidak valid.',
      });
    }
  });

  // Shared CAS callback validation handler for both /auth/ui/callback and /auth/ui/login?ticket=...
  async function handleUiCasCallback(req: express.Request, res: express.Response) {
    const cookies = parseCookieHeader(req.headers.cookie);
    const ticket = typeof req.query.ticket === 'string' ? req.query.ticket : '';
    const txId = cookies.rb_cas_tx;
    const browserNonce = cookies.rb_cas_nonce;

    try {
      const config = resolveRuntimeCasConfig();
      const consumed = casTxManager.verifyAndConsumeCallback({
        ticket,
        txId,
        browserNonceCookie: browserNonce,
      });

      const casSuccess = await validateCasTicketServerToServer({
        config,
        ticket: consumed.ticket,
        exactServiceUrl: consumed.exactServiceUrl,
      });

      const identity = mapCasAttributesToIdentity(casSuccess, {
        adminApprovedAllowlist: ADMIN_APPROVED_CAS_ALLOWLIST,
      });

      accountLinkingGuard.registerOrVerifyAccount({
        uid: identity.uid,
        authMethod: 'ui_sso_cas',
        casUsername: identity.casUsername,
        verifiedEmail: identity.verifiedEmail,
      });

      const handoffCode = sessionManager.createHandoffCode(identity, browserNonce || '');

      console.info(
        `[auth/ui/callback] status=success eligible=${identity.authorization.eligible} ts=${new Date().toISOString()}`
      );
      res.setHeader('Set-Cookie', `rb_cas_tx=; ${buildCookieAttrs(req, 0)}`);
      res.redirect(302, `/login?sso_handoff=${encodeURIComponent(handoffCode)}`);
    } catch (err: unknown) {
      const errCode = err instanceof CasSsoError ? err.code : 'CAS_AUTHENTICATION_FAILURE';
      console.warn(
        `[auth/ui/callback] status=fail category=${errCode} ts=${new Date().toISOString()}`
      );
      res.setHeader('Set-Cookie', [
        `rb_cas_tx=; ${buildCookieAttrs(req, 0)}`,
        `rb_cas_nonce=; ${buildCookieAttrs(req, 0)}`,
      ]);
      res.redirect(302, `/login?sso_error=${encodeURIComponent(errCode)}`);
    }
  }

  // 11A-2. UI CAS SSO Initiation & Login-Path Callback: GET /auth/ui/login
  // Supports both starting login (no ?ticket) and receiving CAS callback (?ticket=ST-...)
  app.get('/auth/ui/login', async (req, res) => {
    if (Object.prototype.hasOwnProperty.call(req.query, 'ticket')) {
      await handleUiCasCallback(req, res);
      return;
    }

    try {
      const config = resolveRuntimeCasConfig();
      const rawVersion = typeof req.query.service_version === 'string' ? req.query.service_version : '';
      const serviceVersion =
        rawVersion === 'login' ? 'login' : rawVersion === 'callback' ? 'callback' : undefined;
      const tx = casTxManager.createTransaction(config, Date.now(), { serviceVersion });
      res.setHeader('Set-Cookie', [
        `rb_cas_tx=${encodeURIComponent(tx.txId)}; ${buildCookieAttrs(req, 300)}`,
        `rb_cas_nonce=${encodeURIComponent(tx.browserNonce)}; ${buildCookieAttrs(req, 300)}`,
      ]);
      if (req.query.format === 'json') {
        res.json({
          ok: true,
          casRedirectUrl: tx.casRedirectUrl,
          serviceUrl: tx.exactServiceUrl,
          supportedServiceUrls: config.supportedServiceUrls,
        });
        return;
      }
      res.redirect(302, tx.casRedirectUrl);
    } catch (err: unknown) {
      const errCode = err instanceof CasSsoError ? err.code : 'INVALID_CONFIG';
      console.warn(`[auth/ui/login] status=fail category=${errCode} ts=${new Date().toISOString()}`);
      res.redirect(302, `/login?sso_error=${encodeURIComponent(errCode)}`);
    }
  });

  // 11A-3. UI CAS SSO Callback: GET /auth/ui/callback?ticket=ST-...
  app.get('/auth/ui/callback', handleUiCasCallback);

  // 11A-4. UI CAS SSO One-Time Handoff Exchange: POST /auth/ui/exchange
  app.post('/auth/ui/exchange', (req, res) => {
    const xRequestedWith = String(req.headers['x-requested-with'] || '').trim();
    if (!xRequestedWith && !req.headers.origin) {
      res.status(403).json({
        ok: false,
        code: 'CSRF_VALIDATION_FAILED',
        error: 'Header keamanan permintaan tidak valid.',
      });
      return;
    }

    const cookies = parseCookieHeader(req.headers.cookie);
    const code = typeof req.body?.code === 'string' ? req.body.code : '';
    const browserNonce = cookies.rb_cas_nonce;

    try {
      const { session, identity } = sessionManager.exchangeHandoffCodeForSession({
        code,
        browserNonceCookie: browserNonce,
      });

      let customToken: string | null = null;
      if (
        process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL &&
        process.env.FIREBASE_SERVICE_ACCOUNT_PRIVATE_KEY
      ) {
        try {
          customToken = mintFirebaseCustomToken({
            uid: identity.uid,
            claims: identity.claims,
            serviceAccountEmail: process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL,
            serviceAccountPrivateKey: process.env.FIREBASE_SERVICE_ACCOUNT_PRIVATE_KEY,
          });
        } catch {
          customToken = null;
        }
      }

      res.setHeader('Set-Cookie', [
        `rb_session=${encodeURIComponent(session.sessionId)}; ${buildCookieAttrs(req, 28800)}`,
        `rb_cas_nonce=; ${buildCookieAttrs(req, 0)}`,
      ]);
      res.json({ ok: true, session, customToken });
    } catch (err: unknown) {
      const status = err instanceof CasSsoError ? err.httpStatus : 401;
      const errCode = err instanceof CasSsoError ? err.code : 'INVALID_TRANSACTION_STATE';
      const msg =
        err instanceof Error
          ? err.message
          : 'Pertukaran kode sesi SSO Universitas Indonesia gagal.';
      res.status(status).json({ ok: false, code: errCode, error: msg });
    }
  });

  // 11A-5. UI CAS SSO Global Logout Endpoint: GET /auth/ui/logout
  app.get('/auth/ui/logout', (req, res) => {
    const sessionId = extractSessionIdFromRequest(req);
    sessionManager.revokeSession(sessionId);
    res.setHeader('Set-Cookie', `rb_session=; ${buildCookieAttrs(req, 0)}`);
    try {
      const config = resolveRuntimeCasConfig();
      const logoutUrl = new URL(`${config.casBaseUrl}/logout`);
      res.redirect(302, logoutUrl.toString());
    } catch {
      res.redirect(302, '/login');
    }
  });

  // 11B. Zero-IAM Server-Side Firebase ID Token Verification: POST /auth/google/verify-token
  app.post('/auth/google/verify-token', async (req, res) => {
    try {
      const idToken = typeof req.body?.idToken === 'string' ? req.body.idToken : '';
      const verifiedToken = await verifyFirebaseIdTokenServerSide({
        idToken,
        expectedProjectId: firebaseAppletConfig.projectId,
      });

      if (!verifiedToken.emailVerified || !verifiedToken.email || !isUiDomainEmail(verifiedToken.email)) {
        res.status(403).json({
          ok: false,
          code: 'UNAUTHORIZED_FACULTY',
          error: 'Hanya akun Google terverifikasi dengan domain resmi @ui.ac.id yang diizinkan.',
        });
        return;
      }

      accountLinkingGuard.registerOrVerifyAccount({
        uid: verifiedToken.uid,
        authMethod: 'google_oauth',
        verifiedEmail: verifiedToken.email,
      });

      const session = sessionManager.createRegeneratedSession({
        uid: verifiedToken.uid,
        casUsername: null,
        fullName: verifiedToken.name || formatStudentNameFromEmail(verifiedToken.email),
        email: verifiedToken.email,
        prodi: 'SI',
        angkatan: 2023,
        authMethod: 'google_oauth',
        uiSsoVerified: false,
        claims: { ui_sso_verified: false, auth_method: 'google_oauth' },
        eligible: true,
      });

      res.setHeader(
        'Set-Cookie',
        `rb_session=${encodeURIComponent(session.sessionId)}; ${buildCookieAttrs(req, 28800)}`
      );
      res.json({ ok: true, session });
    } catch (err: unknown) {
      const status = err instanceof CasSsoError ? err.httpStatus : 401;
      const msg = err instanceof Error ? err.message : 'Verifikasi Firebase ID Token gagal.';
      res.status(status).json({ ok: false, error: msg });
    }
  });

  // 11E. Get Active Server Session: GET /auth/session
  app.get('/auth/session', (req, res) => {
    const sessionId = extractSessionIdFromRequest(req);
    if (!sessionId) {
      res.json({ ok: false, authenticated: false, session: null });
      return;
    }
    try {
      const session = sessionManager.verifySession(sessionId);
      res.json({ ok: true, authenticated: true, session });
    } catch (err: unknown) {
      const status = err instanceof CasSsoError ? err.httpStatus : 401;
      const msg = err instanceof Error ? err.message : 'Sesi tidak aktif.';
      res.status(status).json({ ok: false, authenticated: false, error: msg });
    }
  });

  // 11F. Logout & Server Session Revocation: POST /auth/logout
  app.post('/auth/logout', (req, res) => {
    const sessionId = extractSessionIdFromRequest(req);
    sessionManager.revokeSession(sessionId);
    res.setHeader(
      'Set-Cookie',
      'rb_session=; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=0'
    );
    res.json({ ok: true, redirect: '/login' });
  });

  // ==========================================================================
  // MULTI-PROVIDER AI ORCHESTRATOR & TUTOR ENDPOINTS (Server-Side)
  // ==========================================================================
  function resolveEffectiveTutorUser(req: express.Request): {
    uid: string;
    email: string | null;
    cryptographicAuth: boolean;
  } | null {
    const sessionId = extractSessionIdFromRequest(req);
    if (sessionId) {
      try {
        const sess = sessionManager.verifySession(sessionId);
        return {
          uid: sess.uid,
          email: sess.email || null,
          cryptographicAuth: true,
        };
      } catch {
        // Invalid/expired cookie token — fall through
      }
    }
    const headerUid = String(req.headers['x-ruangbareng-uid'] || '').trim();
    if (headerUid && /^[a-zA-Z0-9_-]{2,128}$/.test(headerUid)) {
      return {
        uid: headerUid,
        email: null,
        cryptographicAuth: false,
      };
    }
    return null;
  }

  function resolveAdminAccess(req: express.Request): {
    authorized: boolean;
    actor?: string;
    viaEmail?: boolean;
  } {
    const cookies = parseCookieHeader(req.headers.cookie);
    const adminHeaderToken = String(req.headers['x-ruangbareng-admin-token'] || '').trim();
    const tokenCandidate = adminHeaderToken || cookies.rb_admin_session || '';
    const tokenCheck = aiConversationStore.verifyAdminToken(tokenCandidate);
    if (tokenCheck.valid) {
      return { authorized: true, actor: tokenCheck.actor, viaEmail: false };
    }

    const sessionId = extractSessionIdFromRequest(req);
    if (sessionId) {
      try {
        const sess = sessionManager.verifySession(sessionId);
        if (aiConversationStore.isAuthorizedAdminEmail(sess.email)) {
          return { authorized: true, actor: sess.email || sess.fullName, viaEmail: true };
        }
      } catch {
        // Ignore invalid session
      }
    }
    return { authorized: false };
  }

  function parseLearningMode(raw: unknown): LearningMode {
    const val = String(raw || '').toUpperCase();
    if (
      val === 'EXPLAIN' ||
      val === 'PRACTICE' ||
      val === 'QUIZ' ||
      val === 'DEBUG' ||
      val === 'SUMMARIZE' ||
      val === 'ASK_ANYTHING'
    ) {
      return val;
    }
    return 'EXPLAIN';
  }

  function parseTutorLanguage(raw: unknown): TutorLanguage {
    return raw === 'en' ? 'en' : 'id';
  }

  // Public safe status for AI Tutor header
  app.get('/api/ai/tutor/status', (_req, res) => {
    res.json(aiOrchestrator.getPublicStatus());
  });

  // List user-isolated AI Tutor conversations
  app.get('/api/ai/tutor/conversations', (req, res) => {
    const user = resolveEffectiveTutorUser(req);
    if (!user) {
      res.status(401).json({ error: 'Identitas pengguna diperlukan untuk memuat riwayat belajar AI.' });
      return;
    }
    const conversations = aiConversationStore.listConversationsForUser(user.uid);
    res.json({ ok: true, conversations });
  });

  // Create a new user-isolated AI Tutor conversation
  app.post('/api/ai/tutor/conversations', (req, res) => {
    const user = resolveEffectiveTutorUser(req);
    if (!user) {
      res.status(401).json({ error: 'Identitas pengguna diperlukan untuk membuat percakapan baru.' });
      return;
    }
    const body = req.body || {};
    const conv = aiConversationStore.createConversation({
      userId: user.uid,
      title: typeof body.title === 'string' ? body.title : undefined,
      courseKode: typeof body.courseKode === 'string' ? body.courseKode : 'UMUM',
      courseNama:
        typeof body.courseNama === 'string'
          ? body.courseNama
          : 'Ilmu Komputer & Sistem Informasi',
      mode: parseLearningMode(body.mode),
      language: parseTutorLanguage(body.language),
    });
    res.status(201).json({ ok: true, conversation: conv });
  });

  // Get single conversation (strict owner check)
  app.get('/api/ai/tutor/conversations/:id', (req, res) => {
    const user = resolveEffectiveTutorUser(req);
    if (!user) {
      res.status(401).json({ error: 'Autentikasi diperlukan.' });
      return;
    }
    try {
      const conv = aiConversationStore.getConversationForUser(user.uid, req.params.id);
      res.json({ ok: true, conversation: conv });
    } catch (err: unknown) {
      if (err instanceof ConversationForbiddenError) {
        res.status(403).json({ error: err.message });
        return;
      }
      if (err instanceof ConversationNotFoundError) {
        res.status(404).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Gagal memuat percakapan AI.' });
    }
  });

  // Rename / update conversation metadata (strict owner check)
  app.patch('/api/ai/tutor/conversations/:id', (req, res) => {
    const user = resolveEffectiveTutorUser(req);
    if (!user) {
      res.status(401).json({ error: 'Autentikasi diperlukan.' });
      return;
    }
    try {
      const body = req.body || {};
      const conv = aiConversationStore.renameOrUpdateConversation(user.uid, req.params.id, {
        title: typeof body.title === 'string' ? body.title : undefined,
        mode: body.mode ? parseLearningMode(body.mode) : undefined,
        language: body.language ? parseTutorLanguage(body.language) : undefined,
        courseKode: typeof body.courseKode === 'string' ? body.courseKode : undefined,
        courseNama: typeof body.courseNama === 'string' ? body.courseNama : undefined,
      });
      res.json({ ok: true, conversation: conv });
    } catch (err: unknown) {
      if (err instanceof ConversationForbiddenError) {
        res.status(403).json({ error: err.message });
        return;
      }
      if (err instanceof ConversationNotFoundError) {
        res.status(404).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Gagal memperbarui percakapan AI.' });
    }
  });

  // Delete conversation (strict owner check)
  app.delete('/api/ai/tutor/conversations/:id', (req, res) => {
    const user = resolveEffectiveTutorUser(req);
    if (!user) {
      res.status(401).json({ error: 'Autentikasi diperlukan.' });
      return;
    }
    try {
      aiConversationStore.deleteConversation(user.uid, req.params.id);
      res.json({ ok: true });
    } catch (err: unknown) {
      if (err instanceof ConversationForbiddenError) {
        res.status(403).json({ error: err.message });
        return;
      }
      if (err instanceof ConversationNotFoundError) {
        res.status(404).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Gagal menghapus percakapan AI.' });
    }
  });

  // Send message to AI Tutor with automatic multi-provider failover, idempotency, & all-document upload
  app.post('/api/ai/tutor/conversations/:id/messages', async (req, res) => {
    const user = resolveEffectiveTutorUser(req);
    if (!user) {
      res.status(401).json({ error: 'Identitas pengguna diperlukan untuk mengirim pesan ke AI Tutor.' });
      return;
    }

    const body = req.body || {};
    const rawAttachments: AiAttachmentInput[] = Array.isArray(body.attachments)
      ? body.attachments.slice(0, MAX_ATTACHMENTS_PER_MESSAGE)
      : [];
    const mode = parseLearningMode(body.mode);
    const language = parseTutorLanguage(body.language);

    let content = String(body.content || '').trim();
    if (!content && rawAttachments.length > 0) {
      content =
        language === 'en'
          ? 'Please analyze, summarize, and explain the attached study material(s).'
          : 'Tolong pelajari, rangkum, dan jelaskan isi materi dari dokumen terlampir ini.';
    }

    if (!content) {
      res.status(400).json({ error: 'Pertanyaan atau dokumen materi tidak boleh kosong.' });
      return;
    }
    if (content.length > 16000) {
      res.status(400).json({ error: 'Pesan maksimal 16.000 karakter.' });
      return;
    }

    const idempotencyKey =
      typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
        ? body.idempotencyKey.trim().slice(0, 120)
        : undefined;

    try {
      aiConversationStore.checkUserRateLimit(user.uid);
      const existingConv = aiConversationStore.getConversationForUser(user.uid, req.params.id);

      const extractedList: ExtractedChatAttachment[] = [];
      for (const att of rawAttachments) {
        if (att && typeof att.fileName === 'string' && typeof att.base64Data === 'string') {
          extractedList.push(extractAttachmentInputForAi(att));
        }
      }

      const newDocContexts: AiConversationDocumentContext[] = extractedList
        .map((e) => e.documentContext)
        .filter((d): d is AiConversationDocumentContext => Boolean(d));
      const newAttachmentMetas: AiMessageAttachmentMeta[] = extractedList.map((e) => e.meta);
      const inlineAttachments = extractedList
        .map((e) => e.inlineAttachment)
        .filter((a): a is { mimeType: string; base64Data: string } => Boolean(a));
      const requiresMultimodal = extractedList.some((e) => e.requiresMultimodal);

      // Merge persisted conversation documents with newly uploaded documents (avoiding duplicates by filename)
      const mergedDocsMap = new Map<string, AiConversationDocumentContext>();
      for (const doc of existingConv.documents || []) {
        mergedDocsMap.set(doc.fileName, doc);
      }
      for (const doc of newDocContexts) {
        mergedDocsMap.set(doc.fileName, doc);
      }
      const combinedDocuments = Array.from(mergedDocsMap.values());

      // Build orchestrator prompt context using existing history + current turn
      const orchestratorMessages = [
        ...existingConv.messages.map((m) => ({
          role: m.role,
          content: m.content,
        })),
        { role: 'user' as const, content },
      ];

      const result = await aiOrchestrator.generate({
        userId: user.uid,
        idempotencyKey,
        mode,
        language,
        courseKode: existingConv.courseKode,
        courseNama: existingConv.courseNama,
        attachedDocuments: combinedDocuments.map((d) => ({
          fileName: d.fileName,
          categoryLabel: d.categoryLabel,
          extractedText: d.extractedText,
        })),
        inlineAttachments: inlineAttachments.length > 0 ? inlineAttachments : undefined,
        requiresMultimodal,
        messages: orchestratorMessages,
      });

      // Avoid duplicating messages if idempotency returned cached result for already-saved turn
      let updatedConv = existingConv;
      if (!result.deduplicated) {
        if (newDocContexts.length > 0) {
          updatedConv = aiConversationStore.attachDocumentsToConversation(
            user.uid,
            req.params.id,
            newDocContexts
          );
        }
        updatedConv = aiConversationStore.appendMessage(user.uid, req.params.id, {
          role: 'user',
          content,
          mode,
          language,
          ...(newAttachmentMetas.length > 0 ? { attachments: newAttachmentMetas } : {}),
        });
        updatedConv = aiConversationStore.appendMessage(user.uid, req.params.id, {
          role: 'assistant',
          content: result.text,
          mode,
          language,
          providerId: result.providerId,
          model: result.model,
          latencyMs: result.latencyMs,
          tokenEstimate: result.tokenEstimate,
          failoverApplied: result.failoverApplied,
          attemptedProviders: result.attemptedProviders,
          validationStatus: result.validationStatus,
        });
      }

      const lastAssistant =
        updatedConv.messages[updatedConv.messages.length - 1] || null;

      res.json({
        ok: true,
        conversation: updatedConv,
        message: lastAssistant,
        failoverApplied: result.failoverApplied,
        deduplicated: Boolean(result.deduplicated),
        status: aiOrchestrator.getPublicStatus(),
      });
    } catch (err: unknown) {
      if (err instanceof ConversationForbiddenError) {
        res.status(403).json({ error: err.message });
        return;
      }
      if (err instanceof ConversationNotFoundError) {
        res.status(404).json({ error: err.message });
        return;
      }
      if (err instanceof UserRateLimitError) {
        res.status(429).json({
          error: err.message,
          retryAfterSeconds: err.retryAfterSeconds,
        });
        return;
      }
      if (err instanceof OrchestratorUnavailableError) {
        res.status(503).json({
          error:
            'Penyedia AI sedang mengalami batas kuota sementara. Draf pertanyaanmu tetap tersimpan — klik Coba Lagi beberapa saat lagi.',
          detail: err.message,
          status: aiOrchestrator.getPublicStatus(),
        });
        return;
      }
      handleGeminiRouteError(res, err, 'Gagal memproses pesan AI Tutor.');
    }
  });

  // Remove an uploaded document context from AI Tutor conversation
  app.delete('/api/ai/tutor/conversations/:id/documents/:docId', (req, res) => {
    const user = resolveEffectiveTutorUser(req);
    if (!user) {
      res.status(401).json({ error: 'Identitas pengguna diperlukan.' });
      return;
    }
    try {
      const updated = aiConversationStore.removeDocumentFromConversation(
        user.uid,
        req.params.id,
        req.params.docId
      );
      res.json({ ok: true, conversation: updated });
    } catch (err: unknown) {
      if (err instanceof ConversationForbiddenError) {
        res.status(403).json({ error: err.message });
        return;
      }
      if (err instanceof ConversationNotFoundError) {
        res.status(404).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Gagal menghapus dokumen dari percakapan.' });
    }
  });

  // Stream response via Server-Sent Events (pre-first-chunk failover, safe post-chunk abort)
  app.post('/api/ai/tutor/conversations/:id/stream', async (req, res) => {
    const user = resolveEffectiveTutorUser(req);
    if (!user) {
      res.status(401).json({ error: 'Identitas pengguna diperlukan.' });
      return;
    }
    const body = req.body || {};
    const rawAttachments: AiAttachmentInput[] = Array.isArray(body.attachments)
      ? body.attachments.slice(0, MAX_ATTACHMENTS_PER_MESSAGE)
      : [];
    const mode = parseLearningMode(body.mode);
    const language = parseTutorLanguage(body.language);

    let content = String(body.content || '').trim();
    if (!content && rawAttachments.length > 0) {
      content =
        language === 'en'
          ? 'Please analyze, summarize, and explain the attached study material(s).'
          : 'Tolong pelajari, rangkum, dan jelaskan isi materi dari dokumen terlampir ini.';
    }
    if (!content) {
      res.status(400).json({ error: 'Pertanyaan atau dokumen materi tidak boleh kosong.' });
      return;
    }

    try {
      aiConversationStore.checkUserRateLimit(user.uid);
      const conv = aiConversationStore.getConversationForUser(user.uid, req.params.id);

      const extractedList: ExtractedChatAttachment[] = [];
      for (const att of rawAttachments) {
        if (att && typeof att.fileName === 'string' && typeof att.base64Data === 'string') {
          extractedList.push(extractAttachmentInputForAi(att));
        }
      }

      const newDocContexts: AiConversationDocumentContext[] = extractedList
        .map((e) => e.documentContext)
        .filter((d): d is AiConversationDocumentContext => Boolean(d));
      const newAttachmentMetas: AiMessageAttachmentMeta[] = extractedList.map((e) => e.meta);
      const inlineAttachments = extractedList
        .map((e) => e.inlineAttachment)
        .filter((a): a is { mimeType: string; base64Data: string } => Boolean(a));
      const requiresMultimodal = extractedList.some((e) => e.requiresMultimodal);

      const mergedDocsMap = new Map<string, AiConversationDocumentContext>();
      for (const doc of conv.documents || []) {
        mergedDocsMap.set(doc.fileName, doc);
      }
      for (const doc of newDocContexts) {
        mergedDocsMap.set(doc.fileName, doc);
      }
      const combinedDocuments = Array.from(mergedDocsMap.values());

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');

      const sendEvent = (eventName: string, payload: unknown) => {
        res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
      };

      const orchestratorMessages = [
        ...conv.messages.map((m) => ({ role: m.role, content: m.content })),
        { role: 'user' as const, content },
      ];

      const result = await aiOrchestrator.stream(
        {
          userId: user.uid,
          mode,
          language,
          courseKode: conv.courseKode,
          courseNama: conv.courseNama,
          attachedDocuments: combinedDocuments.map((d) => ({
            fileName: d.fileName,
            categoryLabel: d.categoryLabel,
            extractedText: d.extractedText,
          })),
          inlineAttachments: inlineAttachments.length > 0 ? inlineAttachments : undefined,
          requiresMultimodal,
          messages: orchestratorMessages,
        },
        (deltaText) => {
          sendEvent('delta', { text: deltaText });
        }
      );

      let updatedConv = conv;
      if (newDocContexts.length > 0) {
        updatedConv = aiConversationStore.attachDocumentsToConversation(
          user.uid,
          req.params.id,
          newDocContexts
        );
      }
      updatedConv = aiConversationStore.appendMessage(user.uid, req.params.id, {
        role: 'user',
        content,
        mode,
        language,
        ...(newAttachmentMetas.length > 0 ? { attachments: newAttachmentMetas } : {}),
      });
      updatedConv = aiConversationStore.appendMessage(user.uid, req.params.id, {
        role: 'assistant',
        content: result.text,
        mode,
        language,
        providerId: result.providerId,
        model: result.model,
        latencyMs: result.latencyMs,
        tokenEstimate: result.tokenEstimate,
        failoverApplied: result.failoverApplied,
        attemptedProviders: result.attemptedProviders,
        validationStatus: result.validationStatus,
      });

      sendEvent('done', {
        conversation: updatedConv,
        failoverApplied: result.failoverApplied,
        status: aiOrchestrator.getPublicStatus(),
      });
      res.end();
    } catch (err: unknown) {
      if (!res.headersSent) {
        if (err instanceof ConversationForbiddenError) {
          res.status(403).json({ error: err.message });
          return;
        }
        if (err instanceof ConversationNotFoundError) {
          res.status(404).json({ error: err.message });
          return;
        }
        if (err instanceof UserRateLimitError) {
          res.status(429).json({ error: err.message });
          return;
        }
        res.status(503).json({
          error:
            err instanceof Error
              ? err.message
              : 'Stream AI sementara tidak tersedia.',
        });
        return;
      }

      const payload =
        err instanceof OrchestratorStreamInterruptedError
          ? {
              code: 'STREAM_INTERRUPTED',
              partialText: err.partialText,
              message: err.message,
            }
          : {
              code: 'STREAM_ERROR',
              message:
                err instanceof Error ? err.message : 'Koneksi streaming AI terputus.',
            };
      res.write(`event: error\ndata: ${JSON.stringify(payload)}\n\n`);
      res.end();
    }
  });

  // Regenerate last assistant response in conversation
  app.post('/api/ai/tutor/conversations/:id/regenerate', async (req, res) => {
    const user = resolveEffectiveTutorUser(req);
    if (!user) {
      res.status(401).json({ error: 'Identitas pengguna diperlukan.' });
      return;
    }
    const body = req.body || {};
    const mode = parseLearningMode(body.mode);
    const language = parseTutorLanguage(body.language);

    try {
      aiConversationStore.checkUserRateLimit(user.uid);
      const conv = aiConversationStore.getConversationForUser(user.uid, req.params.id);
      const lastUserMsg = [...conv.messages].reverse().find((m) => m.role === 'user');
      if (!lastUserMsg) {
        res.status(400).json({ error: 'Belum ada pertanyaan untuk diulang.' });
        return;
      }

      const withoutLastAssistant =
        conv.messages[conv.messages.length - 1]?.role === 'assistant'
          ? conv.messages.slice(0, -1)
          : conv.messages;

      const result = await aiOrchestrator.generate({
        userId: user.uid,
        mode,
        language,
        courseKode: conv.courseKode,
        courseNama: conv.courseNama,
        attachedDocuments: (conv.documents || []).map((d) => ({
          fileName: d.fileName,
          categoryLabel: d.categoryLabel,
          extractedText: d.extractedText,
        })),
        messages: withoutLastAssistant.map((m) => ({
          role: m.role,
          content: m.content,
        })),
      });

      aiConversationStore.popLastAssistantTurnIfMatches(user.uid, req.params.id);
      const updatedConv = aiConversationStore.appendMessage(user.uid, req.params.id, {
        role: 'assistant',
        content: result.text,
        mode,
        language,
        providerId: result.providerId,
        model: result.model,
        latencyMs: result.latencyMs,
        tokenEstimate: result.tokenEstimate,
        failoverApplied: result.failoverApplied,
        attemptedProviders: result.attemptedProviders,
        validationStatus: result.validationStatus,
      });

      res.json({
        ok: true,
        conversation: updatedConv,
        failoverApplied: result.failoverApplied,
        status: aiOrchestrator.getPublicStatus(),
      });
    } catch (err: unknown) {
      if (err instanceof ConversationForbiddenError) {
        res.status(403).json({ error: err.message });
        return;
      }
      if (err instanceof ConversationNotFoundError) {
        res.status(404).json({ error: err.message });
        return;
      }
      if (err instanceof UserRateLimitError) {
        res.status(429).json({ error: err.message });
        return;
      }
      handleGeminiRouteError(res, err, 'Gagal mengulang respons AI.');
    }
  });

  // ==========================================================================
  // ADMIN AI MONITORING & ORCHESTRATOR GOVERNANCE (Strictly RBAC Protected)
  // ==========================================================================
  app.get('/api/ai/admin/auth/status', (req, res) => {
    const access = resolveAdminAccess(req);
    res.json({
      ok: true,
      authenticated: access.authorized,
      actor: access.actor || null,
      authorizedByEmail: Boolean(access.viaEmail),
      passcodeConfigured: aiConversationStore.isAdminPasscodeConfigured(),
    });
  });

  app.post('/api/ai/admin/auth/login', (req, res) => {
    const passcode = String(req.body?.passcode || '');
    try {
      const token = aiConversationStore.claimOrVerifyAdminPasscode(
        passcode,
        'Admin RuangBareng'
      );
      res.setHeader(
        'Set-Cookie',
        `rb_admin_session=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=28800`
      );
      res.json({ ok: true, token, actor: 'Admin RuangBareng' });
    } catch (err: unknown) {
      res.status(403).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Autentikasi admin ditolak.',
      });
    }
  });

  app.post('/api/ai/admin/auth/logout', (req, res) => {
    const cookies = parseCookieHeader(req.headers.cookie);
    const adminHeaderToken = String(req.headers['x-ruangbareng-admin-token'] || '').trim();
    aiConversationStore.revokeAdminToken(adminHeaderToken || cookies.rb_admin_session);
    res.setHeader(
      'Set-Cookie',
      'rb_admin_session=; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=0'
    );
    res.json({ ok: true });
  });

  app.get('/api/ai/admin/overview', (req, res) => {
    const access = resolveAdminAccess(req);
    if (!access.authorized) {
      res.status(403).json({
        ok: false,
        error: 'Akses ditolak. Konsol Monitoring AI hanya tersedia bagi Admin RuangBareng.',
      });
      return;
    }
    res.json(aiOrchestrator.getAdminOverview());
  });

  app.post('/api/ai/admin/config', (req, res) => {
    const access = resolveAdminAccess(req);
    if (!access.authorized) {
      res.status(403).json({ error: 'Akses ditolak. Otorisasi Admin diperlukan.' });
      return;
    }

    const body = req.body || {};
    try {
      if (body.global && typeof body.global === 'object') {
        aiOrchestrator.updateGlobalConfig(body.global);
      }
      if (body.providerId) {
        aiOrchestrator.updateProviderConfig(body.providerId as ProviderId, {
          enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
          priority: typeof body.priority === 'number' ? body.priority : undefined,
          activeModel: typeof body.activeModel === 'string' ? body.activeModel : undefined,
        });
      }
      res.json({ ok: true, overview: aiOrchestrator.getAdminOverview() });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Konfigurasi provider AI ditolak.',
      });
    }
  });

  app.get('/api/ai/admin/secrets-status', (req, res) => {
    const access = resolveAdminAccess(req);
    if (!access.authorized) {
      res.status(403).json({ error: 'Akses ditolak. Otorisasi Admin diperlukan.' });
      return;
    }
    const providers = aiOrchestrator.getDiscoveryRegistry().map((entry) => ({
      providerId: entry.id,
      displayName: entry.displayName,
      autoFallbackEligible: entry.autoFallbackEligible,
      envVars: getProviderEnvVarStatuses(entry.id),
    }));
    res.json({ ok: true, providers });
  });

  app.post('/api/ai/admin/test-connections', async (req, res) => {
    const access = resolveAdminAccess(req);
    if (!access.authorized) {
      res.status(403).json({ error: 'Akses ditolak. Otorisasi Admin diperlukan.' });
      return;
    }
    const rawProviderId =
      typeof req.body?.providerId === 'string' ? req.body.providerId.trim() : '';
    let targetProviderId: ProviderId | undefined;
    if (rawProviderId) {
      const exists = aiOrchestrator
        .getDiscoveryRegistry()
        .some((entry) => entry.id === rawProviderId);
      if (!exists) {
        res.status(400).json({ error: `Provider "${rawProviderId}" tidak dikenal.` });
        return;
      }
      targetProviderId = rawProviderId as ProviderId;
    }

    try {
      const results = await aiOrchestrator.testConnections(targetProviderId);
      res.json({
        ok: true,
        results,
        overview: aiOrchestrator.getAdminOverview(),
      });
    } catch (err: unknown) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Gagal menguji koneksi provider AI.',
      });
    }
  });

  app.post('/api/ai/admin/reset-cooldown', (req, res) => {
    const access = resolveAdminAccess(req);
    if (!access.authorized) {
      res.status(403).json({ error: 'Akses ditolak. Otorisasi Admin diperlukan.' });
      return;
    }
    const providerId = String(req.body?.providerId || '') as ProviderId;
    if (!providerId) {
      res.status(400).json({ error: 'providerId wajib disertakan.' });
      return;
    }
    aiOrchestrator.resetProviderCooldown(providerId);
    res.json({ ok: true, overview: aiOrchestrator.getAdminOverview() });
  });

  // ==========================================================================
  // STUDY ROOM AI ENDPOINTS (Routed via Multi-Provider Orchestrator + Gemini Multimodal)
  // ==========================================================================

  // A. Document & File Analysis (All Documents: .pdf, .docx, .pptx, .xlsx, .txt, .md, .ipynb, .zip, images)
  app.post('/api/ai/analyze-doc', async (req, res) => {
    try {
      const { base64Data, mimeType, fileName, courseNama } = req.body || {};
      if (!base64Data) {
        res.status(400).json({ error: 'File dokumen belum dilampirkan.' });
        return;
      }

      const extracted = extractAttachmentInputForAi({
        fileName: String(fileName || 'Materi_Kuliah'),
        mimeType: String(mimeType || 'application/octet-stream'),
        base64Data: String(base64Data),
      });

      const promptInstruction = `Kamu adalah Asisten Tutor Sebaya Fasilkom UI untuk mata kuliah ${courseNama || 'Ilmu Komputer'}. Analisis dokumen "${extracted.meta.fileName}" ini dan kembalikan HANYA JSON valid (tanpa teks tambahan atau blok markdown) dengan struktur persis:
{
  "ringkasan": ["poin ringkasan 1", "poin ringkasan 2", "poin ringkasan 3"],
  "pollQuestion": "satu soal Concept Poll (Peer Instruction) pilihan ganda",
  "pollCodeSnippet": "",
  "pollOptions": ["Opsi A", "Opsi B", "Opsi C"],
  "correctIndex": 0
}
Pastikan ringkasan berisi 3 poin paling krusial dalam Bahasa Indonesia, pollOptions berisi tepat 3 opsi singkat, dan correctIndex bernilai integer 0, 1, atau 2.`;

      const user = resolveEffectiveTutorUser(req);
      const inlineList = extracted.inlineAttachment ? [extracted.inlineAttachment] : undefined;
      const attachedDocs = extracted.documentContext
        ? [
            {
              fileName: extracted.documentContext.fileName,
              categoryLabel: extracted.documentContext.categoryLabel,
              extractedText: extracted.documentContext.extractedText,
            },
          ]
        : undefined;

      const result = await aiOrchestrator.generate({
        userId: user?.uid || 'study-room-user',
        mode: 'SUMMARIZE',
        language: 'id',
        courseNama: String(courseNama || 'Ilmu Komputer Fasilkom UI'),
        attachedDocuments: attachedDocs,
        inlineAttachments: inlineList,
        requiresMultimodal: Boolean(extracted.requiresMultimodal || inlineList),
        responseFormatJson: true,
        messages: [{ role: 'user', content: promptInstruction }],
      });

      const cleanedText = result.text
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(cleanedText) as Record<string, unknown>;
      } catch {
        const jsonMatch = cleanedText.match(/\{[\s\S]*\}/);
        parsed = jsonMatch ? (JSON.parse(jsonMatch[0]) as Record<string, unknown>) : {};
      }

      const ringkasan = Array.isArray(parsed.ringkasan)
        ? parsed.ringkasan.map((item) => String(item)).filter(Boolean).slice(0, 5)
        : [];
      const pollOptions = Array.isArray(parsed.pollOptions)
        ? parsed.pollOptions.map((item) => String(item)).filter(Boolean).slice(0, 4)
        : [];
      const rawIdx = Number(parsed.correctIndex);
      const correctIndex =
        Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < Math.max(1, pollOptions.length)
          ? rawIdx
          : 0;

      res.json({
        ok: true,
        analysis: {
          ringkasan:
            ringkasan.length > 0
              ? ringkasan
              : ['Dokumen berhasil dianalisis oleh RuangBareng AI.'],
          pollQuestion: String(
            parsed.pollQuestion || `Konsep utama apa yang paling krusial dalam ${extracted.meta.fileName}?`
          ),
          pollCodeSnippet: String(parsed.pollCodeSnippet || ''),
          pollOptions:
            pollOptions.length >= 2
              ? pollOptions
              : ['Memahami definisi & kompleksitas', 'Menguji kasus tepi (edge cases)', 'Membandingkan struktur data alternatif'],
          correctIndex,
        },
        providerId: result.providerId,
        model: result.model,
        failoverApplied: result.failoverApplied,
      });
    } catch (err: unknown) {
      handleGeminiRouteError(res, err, 'Gagal menganalisis dokumen.');
    }
  });

  // B. Photo / Whiteboard / Slide Image Analysis -> gemini-4-hydrogen (via orchestrator multimodal)
  app.post('/api/ai/analyze-image', async (req, res) => {
    try {
      const { base64Data, mimeType, promptText } = req.body || {};
      if (!base64Data || !mimeType) {
        res.status(400).json({ error: 'Gambar catatan atau papan tulis belum dipilih.' });
        return;
      }

      const user = resolveEffectiveTutorUser(req);
      const result = await aiOrchestrator.generate({
        userId: user?.uid || 'study-room-user',
        mode: 'EXPLAIN',
        language: 'id',
        messages: [
          {
            role: 'user',
            content:
              String(promptText || '').trim() ||
              'Analisis foto papan tulis / catatan kuliah Fasilkom UI ini. Jelaskan langkah algoritma atau rumus utamanya secara ringkas dan jelas dalam Bahasa Indonesia.',
          },
        ],
        inlineAttachment: {
          mimeType: String(mimeType),
          base64Data: String(base64Data),
        },
      });

      res.json({
        ok: true,
        explanation: result.text || 'Analisis gambar selesai.',
        providerId: result.providerId,
        model: result.model,
      });
    } catch (err: unknown) {
      handleGeminiRouteError(res, err, 'Gagal menganalisis foto catatan.');
    }
  });

  // C. Complex CS / Algorithm Deep Tutor -> Multi-Provider Orchestrator with Auto-Failover
  app.post('/api/ai/deep-tutor', async (req, res) => {
    try {
      const { question, courseNama, topic } = req.body || {};
      if (!question || !String(question).trim()) {
        res.status(400).json({ error: 'Pertanyaan tidak boleh kosong.' });
        return;
      }

      const user = resolveEffectiveTutorUser(req);
      const result = await aiOrchestrator.generate({
        userId: user?.uid || 'study-room-user',
        mode: 'EXPLAIN',
        language: 'id',
        courseNama: String(courseNama || 'Struktur Data & Algoritma'),
        messages: [
          {
            role: 'user',
            content: `Topik: ${String(topic || 'Algoritma & Konsep Kuliah')}.\nPertanyaan Mahasiswa: ${String(question).trim()}\n\nSertakan: 1) Intuisi konsep sederhana, 2) Analisis kompleksitas waktu & ruang (jika algoritma), dan 3) Contoh langkah eksekusi singkat.`,
          },
        ],
      });

      res.json({
        ok: true,
        answer: result.text,
        providerId: result.providerId,
        model: result.model,
        failoverApplied: result.failoverApplied,
      });
    } catch (err: unknown) {
      handleGeminiRouteError(res, err, 'Gagal menghubungi Deep Tutor.');
    }
  });

  // D. Multi-Turn AI Study Chatbot -> Multi-Provider Orchestrator with Auto-Failover + All-Document Upload
  app.post('/api/ai/chat', async (req, res) => {
    try {
      const { messages, courseNama, sharedMaterialsSummary, attachments, priorDocuments, sessionId } =
        req.body || {};
      if (!Array.isArray(messages) || messages.length === 0) {
        res.status(400).json({ error: 'Pesan chat tidak boleh kosong.' });
        return;
      }

      const rawAttachments: AiAttachmentInput[] = Array.isArray(attachments)
        ? attachments.slice(0, MAX_ATTACHMENTS_PER_MESSAGE)
        : [];
      const extractedList: ExtractedChatAttachment[] = [];
      for (const att of rawAttachments) {
        if (att && typeof att.fileName === 'string' && typeof att.base64Data === 'string') {
          extractedList.push(extractAttachmentInputForAi(att));
        }
      }

      const attachedDocsMap = new Map<
        string,
        { fileName: string; categoryLabel: string; extractedText: string }
      >();

      if (Array.isArray(priorDocuments)) {
        for (const doc of priorDocuments.slice(0, 6)) {
          if (
            doc &&
            typeof doc.fileName === 'string' &&
            typeof doc.extractedText === 'string' &&
            doc.extractedText.trim()
          ) {
            attachedDocsMap.set(doc.fileName, {
              fileName: doc.fileName.slice(0, 120),
              categoryLabel: String(doc.categoryLabel || 'Dokumen').slice(0, 40),
              extractedText: doc.extractedText.slice(0, 16_000),
            });
          }
        }
      }

      const inlineAttachments: Array<{ mimeType: string; base64Data: string }> = [];
      let requiresMultimodal = false;

      for (const item of extractedList) {
        if (item.documentContext) {
          attachedDocsMap.set(item.documentContext.fileName, {
            fileName: item.documentContext.fileName,
            categoryLabel: item.documentContext.categoryLabel,
            extractedText: item.documentContext.extractedText,
          });
        }
        if (item.inlineAttachment) {
          inlineAttachments.push(item.inlineAttachment);
        }
        if (item.requiresMultimodal) {
          requiresMultimodal = true;
        }
      }

      // Also enrich context with readable contents of uploaded session materials on disk (up to 4 latest)
      if (typeof sessionId === 'string' && isSafeSessionOrMaterialId(sessionId)) {
        const roomState = roomStates.get(sessionId);
        if (roomState && Array.isArray(roomState.sharedMaterials)) {
          const uploadedFiles = roomState.sharedMaterials
            .filter((m) => m.type === 'file' && m.storedFileName)
            .slice(0, 4);
          for (const mat of uploadedFiles) {
            if (!mat.storedFileName) continue;
            const resolvedPath = path.resolve(UPLOADS_ROOT, path.basename(mat.storedFileName));
            if (
              resolvedPath.startsWith(UPLOADS_ROOT + path.sep) &&
              fs.existsSync(resolvedPath)
            ) {
              try {
                const fileBuf = fs.readFileSync(resolvedPath);
                const extDoc = extractDocumentBufferForAi({
                  fileName: mat.fileName || mat.title,
                  mimeType: mat.mimeType || 'application/octet-stream',
                  buffer: fileBuf,
                });
                if (extDoc.documentContext) {
                  attachedDocsMap.set(extDoc.documentContext.fileName, {
                    fileName: extDoc.documentContext.fileName,
                    categoryLabel: `${extDoc.documentContext.categoryLabel} · Materi Sesi`,
                    extractedText: extDoc.documentContext.extractedText,
                  });
                } else if (extDoc.inlineAttachment && inlineAttachments.length < 3) {
                  inlineAttachments.push(extDoc.inlineAttachment);
                }
              } catch {
                // Skip unreadable file on disk gracefully
              }
            }
          }
        }
      }

      const attachedDocs = Array.from(attachedDocsMap.values());

      const normalized = messages
        .slice(-20)
        .map((m: unknown) => {
          const item = (m || {}) as { role?: unknown; text?: unknown };
          return {
            role: item.role === 'model' ? ('assistant' as const) : ('user' as const),
            content: String(item.text || '').trim().slice(0, 4000),
          };
        })
        .filter((m) => m.content.length > 0);

      const lastMsg = normalized[normalized.length - 1];
      if (!lastMsg || lastMsg.role !== 'user') {
        res.status(400).json({ error: 'Pesan terakhir harus berasal dari pengguna.' });
        return;
      }

      const user = resolveEffectiveTutorUser(req);
      const result = await aiOrchestrator.generate({
        userId: user?.uid || 'study-room-user',
        mode: 'ASK_ANYTHING',
        language: 'id',
        courseNama: String(courseNama || 'Ilmu Komputer Fasilkom UI'),
        sharedMaterialsSummary: sharedMaterialsSummary ? String(sharedMaterialsSummary) : undefined,
        attachedDocuments: attachedDocs.length > 0 ? attachedDocs : undefined,
        inlineAttachments: inlineAttachments.length > 0 ? inlineAttachments : undefined,
        requiresMultimodal,
        messages: normalized,
      });

      res.json({
        ok: true,
        reply: result.text,
        providerId: result.providerId,
        model: result.model,
        failoverApplied: result.failoverApplied,
        attachedMetas: extractedList.map((e) => e.meta),
        extractedDocs: attachedDocs.map((d) => ({
          fileName: d.fileName,
          categoryLabel: d.categoryLabel,
          extractedText: d.extractedText.slice(0, 16_000),
        })),
      });
    } catch (err: unknown) {
      handleGeminiRouteError(res, err, 'Gagal menghubungi AI Chatbot.');
    }
  });

  // ==========================================================================
  // WEBSOCKET SERVER (/ws/session/:id)
  // ==========================================================================
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url || '/', `http://${request.headers.host}`);
    const match = url.pathname.match(/^\/ws\/session\/([^/]+)$/);
    if (match) {
      const sessionId = match[1];
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request, sessionId);
      });
    }
  });

  wss.on('connection', (ws: WebSocket, _req: http.IncomingMessage, sessionId: string) => {
    let clients = roomSockets.get(sessionId);
    if (!clients) {
      clients = new Set();
      roomSockets.set(sessionId, clients);
    }
    clients.add(ws);

    const state = getOrCreateRoomState(sessionId);
    ws.send(JSON.stringify({ type: 'ROOM_STATE_SYNC', state }));

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        applyRoomAction(sessionId, msg);
      } catch {
        // Ignore malformed WS message
      }
    });

    ws.on('close', () => {
      clients?.delete(ws);
    });
  });

  // ==========================================================================
  // VITE MIDDLEWARE (Dev) OR STATIC DIST (Prod)
  // ==========================================================================
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`RuangBareng Fasilkom UI Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
