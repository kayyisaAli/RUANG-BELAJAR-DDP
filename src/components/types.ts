import type { JurusanCode } from '../data/courses';
import type { SessionMode, SharedMaterialRecord } from '../utils/studyLogic';

export type RoutePath =
  | '/login'
  | '/pilih-mode'
  | '/dashboard'
  | '/ai-tutor'
  | '/admin-ai'
  | '/kurikulum'
  | '/buat-sesi'
  | '/join-sesi'
  | '/sesi-saya'
  | '/profil'
  | `/sesi/${string}`;

export interface UserAccount {
  uid: string;
  nama: string;
  email: string;
  prodi: JurusanCode;
  angkatan: number;
  mode_terakhir: SessionMode;
  streak_hari: number;
  total_jam_belajar: number;
  helpful_count: number;
}

export interface GoalItem {
  id: string;
  userId: string;
  userName: string;
  teksTarget: string;
  isDone: boolean;
}

export interface FavoritePartnerItem {
  id: string;
  nama: string;
  initials: string;
  prodiLabel: string;
  matkulCocok: string;
  frekuensiBareng: number;
}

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
  sharedMaterials?: SharedMaterialRecord[];
}

export interface AppNotification {
  id: string;
  title: string;
  message: string;
  notificationType: string;
  relatedSessionId?: string;
  isRead: boolean;
  createdAt: string;
}

export function getUserInitials(nama: string): string {
  const parts = (nama || 'Mahasiswa')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return 'MF';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}
