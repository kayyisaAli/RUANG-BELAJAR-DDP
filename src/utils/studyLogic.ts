import { FASILKOM_COURSES, FASILKOM_CAMPUS_SPOTS, type CourseItem, type JurusanCode } from '../data/courses.ts';
import { isEmailStringSufficientForAuth, isUiEmailSyntaxOnly } from '../data/allowedEmails.ts';

export type SessionMode = 'online' | 'offline';
export type SessionVibe = 'lagu' | 'mute' | 'diskusi';
export type AcademicTag = 'Persiapan Quiz' | 'Praktikum' | 'TP' | 'UTS/UAS' | 'Review Materi';
export type SessionStatus = 'aktif' | 'selesai' | 'dibatalkan';
export type PairRole = 'driver' | 'navigator' | null;

export interface StudySessionRecord {
  id: string;
  hostId: string;
  hostNama: string;
  courseKode: string;
  courseNama: string;
  jurusan: JurusanCode;
  mode: SessionMode;
  tanggal: string; // YYYY-MM-DD
  jamMulai: string; // HH:mm
  durasiMenit: number;
  kapasitasMax: number;
  pesertaCount: number;
  pesertaIds?: string[];
  deskripsi: string;
  vibes: SessionVibe;
  lokasi: string;
  lokasiLat?: number;
  lokasiLng?: number;
  lokasiMapsUrl?: string;
  tagAkademik: AcademicTag;
  isDropIn: boolean;
  status: SessionStatus;
}

export interface StudyLogRecord {
  id: string;
  userId: string;
  courseKode: string;
  courseNama: string;
  topik: string;
  tanggal: string; // YYYY-MM-DD
  menitFokus: number;
}

export interface SpotDensityInfo {
  spotId: string;
  nama: string;
  gedung: string;
  lat: number;
  lng: number;
  activeSessionCount: number;
  activeStudentCount: number;
  statusLabel: 'Lega' | 'Tenang' | 'Ramai';
  badgeType: 'success' | 'primary' | 'warning';
}

export interface SpacedReviewItem {
  logId: string;
  courseKode: string;
  courseNama: string;
  topik: string;
  tanggalBelajar: string;
  daysAgo: number;
  intervalLabel: 'H+1' | 'H+3' | 'H+7';
}

/**
 * 1. Security Invariant: An unverified email string is NEVER sufficient for authentication.
 * Always returns false unless verified through backend CAS SSO UI ticket validation.
 */
export function isValidUiEmail(email: string): boolean {
  return isEmailStringSufficientForAuth(email);
}

export { isUiEmailSyntaxOnly };

/**
 * 2. Filter Courses by Jurusan and Search Query
 */
export function filterFasilkomCourses(
  jurusan: 'ALL' | JurusanCode,
  query: string,
  courses: CourseItem[] = FASILKOM_COURSES
): CourseItem[] {
  const normalizedQuery = query.trim().toLowerCase();
  const seen = new Set<string>();
  const results: CourseItem[] = [];

  for (const c of courses) {
    if (jurusan !== 'ALL' && c.jurusan !== jurusan) continue;
    const matchText = `${c.kode} ${c.nama} ${c.jurusanLabel}`.toLowerCase();
    if (normalizedQuery && !matchText.includes(normalizedQuery)) continue;

    // Deduplicate common faculty courses when viewing ALL
    const dedupKey = jurusan === 'ALL' ? `${c.kode}-${c.nama}` : c.id;
    if (!seen.has(dedupKey)) {
      seen.add(dedupKey);
      results.push(c);
    }
  }
  return results;
}

export function matchesCampusSpot(lokasi: string, spotId: string): boolean {
  const loc = (lokasi || '').toLowerCase();
  switch (spotId) {
    case 'gedung-baru-fasilkom':
      return loc.includes('gedung baru fasilkom') || loc.includes('gedung baru');
    case 'gedung-lama-fasilkom':
      return loc.includes('gedung lama fasilkom') || loc.includes('gedung lama');
    case 'perpustakaan-ui':
      return (
        loc.includes('perpustakaan ui') ||
        loc.includes('perpus ui') ||
        loc.includes('perpustakaan')
      );
    case 'kylau-common-space':
      return loc.includes('kylau');
    case 'pndar-all-day':
      return loc.includes('pndar');
    default:
      return loc.includes(spotId.toLowerCase());
  }
}

/**
 * 3. Calculate Live Campus Spot Crowd Status from Active Offline Sessions
 */
export function calculateCampusSpotStatus(sessions: StudySessionRecord[]): SpotDensityInfo[] {
  const activeOffline = sessions.filter((s) => s.status === 'aktif' && s.mode === 'offline');

  return FASILKOM_CAMPUS_SPOTS.map((spot) => {
    const matching = activeOffline.filter((s) => matchesCampusSpot(s.lokasi, spot.id));

    const activeSessionCount = matching.length;
    const activeStudentCount = matching.reduce((acc, s) => acc + s.pesertaCount, 0);

    let statusLabel: 'Lega' | 'Tenang' | 'Ramai' = 'Lega';
    let badgeType: 'success' | 'primary' | 'warning' = 'success';

    if (spot.id === 'perpustakaan-ui' && activeSessionCount <= 2) {
      statusLabel = 'Tenang';
      badgeType = 'primary';
    } else if (activeSessionCount >= 3 || activeStudentCount >= 10) {
      statusLabel = 'Ramai';
      badgeType = 'warning';
    } else if (activeSessionCount >= 2) {
      statusLabel = 'Tenang';
      badgeType = 'primary';
    } else {
      statusLabel = 'Lega';
      badgeType = 'success';
    }

    return {
      spotId: spot.id,
      nama: spot.nama,
      gedung: spot.gedung,
      lat: spot.lat,
      lng: spot.lng,
      activeSessionCount,
      activeStudentCount,
      statusLabel,
      badgeType,
    };
  });
}

/**
 * 4. Calculate Session Capacity Badge & Join Eligibility
 */
export function getCapacityStatus(pesertaCount: number, kapasitasMax: number): {
  isFull: boolean;
  remainingSlots: number;
  label: string;
  badgeVariant: 'success' | 'warning' | 'danger';
} {
  const remaining = Math.max(0, kapasitasMax - pesertaCount);
  if (remaining === 0) {
    return {
      isFull: true,
      remainingSlots: 0,
      label: 'Penuh',
      badgeVariant: 'danger',
    };
  }
  if (remaining <= 2) {
    return {
      isFull: false,
      remainingSlots: remaining,
      label: `Sisa ${remaining} slot`,
      badgeVariant: 'warning',
    };
  }
  return {
    isFull: false,
    remainingSlots: remaining,
    label: `Tersedia ${remaining} slot`,
    badgeVariant: 'success',
  };
}

/**
 * 5. Detect Spaced Repetition Review Candidates (H+1, H+3, H+7)
 */
export function detectSpacedReviewCandidates(
  logs: StudyLogRecord[],
  referenceDateStr: string
): SpacedReviewItem[] {
  const refTime = new Date(`${referenceDateStr}T00:00:00Z`).getTime();
  if (Number.isNaN(refTime)) return [];

  const candidates: SpacedReviewItem[] = [];
  for (const log of logs) {
    const logTime = new Date(`${log.tanggal}T00:00:00Z`).getTime();
    if (Number.isNaN(logTime)) continue;

    const diffDays = Math.round((refTime - logTime) / (1000 * 60 * 60 * 24));
    if (diffDays === 1 || diffDays === 3 || diffDays === 7) {
      candidates.push({
        logId: log.id,
        courseKode: log.courseKode,
        courseNama: log.courseNama,
        topik: log.topik,
        tanggalBelajar: log.tanggal,
        daysAgo: diffDays,
        intervalLabel: `H+${diffDays}` as 'H+1' | 'H+3' | 'H+7',
      });
    }
  }
  return candidates;
}

/**
 * 6. Pomodoro Timer Formatting & Pair Programming Role Rotation
 */
export function formatPomodoroTime(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function swapDriverNavigator(current: { driver: string; navigator: string }): {
  driver: string;
  navigator: string;
} {
  return {
    driver: current.navigator,
    navigator: current.driver,
  };
}

/**
 * 7. Concept Poll Live Vote Percentage Calculation
 */
export function calculatePollPercentages(
  votesByUser: Record<string, number>,
  optionCount: number
): { counts: number[]; percentages: number[]; totalVotes: number } {
  const counts = Array.from({ length: optionCount }, () => 0);
  const values = Object.values(votesByUser);
  for (const choiceIdx of values) {
    if (choiceIdx >= 0 && choiceIdx < optionCount) {
      counts[choiceIdx] += 1;
    }
  }
  const totalVotes = counts.reduce((a, b) => a + b, 0);
  const percentages = counts.map((count) =>
    totalVotes === 0 ? 0 : Math.round((count / totalVotes) * 100)
  );
  return { counts, percentages, totalVotes };
}

/**
 * 8. Weekly Course Study Hours Breakdown & 14-Day Consistency Heatmap
 */
export function calculateCourseHoursBreakdown(logs: StudyLogRecord[]): Array<{
  courseKode: string;
  courseNama: string;
  totalMinutes: number;
  totalHours: number;
  percentageOfMax: number;
}> {
  const byCourse = new Map<string, { courseKode: string; courseNama: string; totalMinutes: number }>();

  for (const log of logs) {
    const existing = byCourse.get(log.courseKode);
    if (existing) {
      existing.totalMinutes += log.menitFokus;
    } else {
      byCourse.set(log.courseKode, {
        courseKode: log.courseKode,
        courseNama: log.courseNama,
        totalMinutes: log.menitFokus,
      });
    }
  }

  const list = Array.from(byCourse.values()).sort((a, b) => b.totalMinutes - a.totalMinutes);
  const maxMinutes = list.length > 0 ? Math.max(...list.map((i) => i.totalMinutes), 60) : 60;

  return list.map((item) => ({
    courseKode: item.courseKode,
    courseNama: item.courseNama,
    totalMinutes: item.totalMinutes,
    totalHours: Number((item.totalMinutes / 60).toFixed(1)),
    percentageOfMax: Math.min(100, Math.round((item.totalMinutes / maxMinutes) * 100)),
  }));
}

/**
 * 9. Generate Google Calendar Event URL & RFC 5545 .ics Payload
 */
export function buildSessionIsoTimes(tanggal: string, jamMulai: string, durasiMenit: number): {
  startIso: string;
  endIso: string;
  compactStart: string;
  compactEnd: string;
} {
  const cleanHour = jamMulai.replace(' WIB', '').trim();
  const [hh = '13', mm = '00'] = cleanHour.split(':');
  // Use Asia/Jakarta (+07:00)
  const startDate = new Date(`${tanggal}T${hh.padStart(2, '0')}:${mm.padStart(2, '0')}:00+07:00`);
  const validStart = Number.isNaN(startDate.getTime()) ? new Date() : startDate;
  const endDate = new Date(validStart.getTime() + durasiMenit * 60 * 1000);

  const toCompactUtc = (d: Date) =>
    d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

  return {
    startIso: validStart.toISOString(),
    endIso: endDate.toISOString(),
    compactStart: toCompactUtc(validStart),
    compactEnd: toCompactUtc(endDate),
  };
}

export function generateGoogleCalendarUrl(session: StudySessionRecord): string {
  const { compactStart, compactEnd } = buildSessionIsoTimes(
    session.tanggal,
    session.jamMulai,
    session.durasiMenit
  );
  const title = encodeURIComponent(`[RuangBareng Fasilkom UI] ${session.courseNama} (${session.courseKode})`);
  const details = encodeURIComponent(
    `${session.deskripsi}\nHost: ${session.hostNama}\nTag: ${session.tagAkademik}\nVibes: ${session.vibes}`
  );
  const location = encodeURIComponent(session.lokasi);
  return `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${title}&dates=${compactStart}/${compactEnd}&details=${details}&location=${location}`;
}

export function generateIcsContent(session: StudySessionRecord): string {
  const { compactStart, compactEnd } = buildSessionIsoTimes(
    session.tanggal,
    session.jamMulai,
    session.durasiMenit
  );
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//RuangBareng Fasilkom UI//ID',
    'BEGIN:VEVENT',
    `UID:ruangbareng-${session.id}@ui.ac.id`,
    `DTSTAMP:${compactStart}`,
    `DTSTART:${compactStart}`,
    `DTEND:${compactEnd}`,
    `SUMMARY:[RuangBareng] ${session.courseNama} (${session.courseKode})`,
    `DESCRIPTION:${session.deskripsi.replace(/\n/g, '\\n')} (Host: ${session.hostNama})`,
    `LOCATION:${session.lokasi}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
}

/**
 * 10. Resolve Offline Campus Spot Coordinates & Google Maps Navigation URL
 */
export function resolveSpotCoordinates(spotLabel: string): { lat: number; lng: number } {
  const normalized = (spotLabel || '').toLowerCase();
  const matched = FASILKOM_CAMPUS_SPOTS.find((spot) => {
    const spotKey = spot.nama.toLowerCase();
    const idKey = spot.id.toLowerCase();
    return (
      normalized.includes(spotKey) ||
      normalized.includes(idKey) ||
      matchesCampusSpot(normalized, spot.id)
    );
  });

  if (matched) {
    return { lat: matched.lat, lng: matched.lng };
  }
  // Default Gedung Baru Fasilkom UI Depok
  return { lat: -6.370312086661003, lng: 106.82706152254565 };
}

export function buildOfflineSessionMapsUrl(session: {
  lokasi: string;
  lokasiLat?: number;
  lokasiLng?: number;
  lokasiMapsUrl?: string;
}): string {
  const customUrl = (session.lokasiMapsUrl || '').trim();
  if (
    customUrl &&
    (customUrl.startsWith('https://www.google.com/maps') ||
      customUrl.startsWith('https://maps.google.com') ||
      customUrl.startsWith('https://maps.app.goo.gl') ||
      customUrl.startsWith('https://goo.gl/maps'))
  ) {
    return customUrl;
  }

  if (
    typeof session.lokasiLat === 'number' &&
    typeof session.lokasiLng === 'number' &&
    !Number.isNaN(session.lokasiLat) &&
    !Number.isNaN(session.lokasiLng)
  ) {
    return `https://www.google.com/maps/search/?api=1&query=${session.lokasiLat.toFixed(6)},${session.lokasiLng.toFixed(6)}`;
  }

  const resolved = resolveSpotCoordinates(session.lokasi);
  return `https://www.google.com/maps/search/?api=1&query=${resolved.lat.toFixed(6)},${resolved.lng.toFixed(6)}`;
}

/**
 * 11. Sanitize Online Meeting URL (Strict HTTP/HTTPS Scheme Validation)
 * Prevents javascript:, data:, or vbscript: URI injection in online session links.
 */
export function sanitizeOnlineMeetingUrl(rawUrl: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) {
    return 'https://meet.google.com';
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    // Fall through to safe default
  }
  return 'https://meet.google.com';
}

/**
 * 12. Monthly Calendar & Date Formatting Utilities (Stitch Join Sesi Calendar)
 */
export const INDONESIAN_MONTHS = [
  'Januari',
  'Februari',
  'Maret',
  'April',
  'Mei',
  'Juni',
  'Juli',
  'Agustus',
  'September',
  'Oktober',
  'November',
  'Desember',
] as const;

export const INDONESIAN_SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'Mei',
  'Jun',
  'Jul',
  'Agu',
  'Sep',
  'Okt',
  'Nov',
  'Des',
] as const;

export function formatIndonesianDate(dateStr: string, shortMonth = false): string {
  const parts = (dateStr || '').split('-');
  if (parts.length !== 3) return dateStr;
  const year = Number(parts[0]);
  const monthIdx = Number(parts[1]) - 1;
  const day = Number(parts[2]);
  if (Number.isNaN(year) || Number.isNaN(monthIdx) || Number.isNaN(day) || monthIdx < 0 || monthIdx > 11) {
    return dateStr;
  }
  const monthName = shortMonth
    ? INDONESIAN_SHORT_MONTHS[monthIdx]
    : INDONESIAN_MONTHS[monthIdx];
  return `${day} ${monthName} ${year}`;
}

export interface CalendarCell {
  key: string;
  dayNumber: number | null;
  dateStr: string | null;
  sessionCount: number;
}

export function buildCalendarDaysGrid(
  year: number,
  monthZeroIndexed: number,
  sessions: StudySessionRecord[]
): CalendarCell[] {
  const countsByDate = new Map<string, number>();
  for (const s of sessions) {
    if (s.status !== 'dibatalkan' && !s.isDropIn && s.tanggal) {
      countsByDate.set(s.tanggal, (countsByDate.get(s.tanggal) || 0) + 1);
    }
  }

  const firstDay = new Date(year, monthZeroIndexed, 1).getDay();
  const daysInMonth = new Date(year, monthZeroIndexed + 1, 0).getDate();
  const cells: CalendarCell[] = [];

  for (let i = 0; i < firstDay; i++) {
    cells.push({
      key: `empty-${year}-${monthZeroIndexed}-${i}`,
      dayNumber: null,
      dateStr: null,
      sessionCount: 0,
    });
  }

  for (let d = 1; d <= daysInMonth; d++) {
    const mm = String(monthZeroIndexed + 1).padStart(2, '0');
    const dd = String(d).padStart(2, '0');
    const dateStr = `${year}-${mm}-${dd}`;
    cells.push({
      key: dateStr,
      dayNumber: d,
      dateStr,
      sessionCount: countsByDate.get(dateStr) || 0,
    });
  }

  return cells;
}

/**
 * 13. WIB (Asia/Jakarta) Date Helpers & Real 14-Day Study Consistency Heatmap
 */
export function getTodayWibDateString(now: Date = new Date()): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(now);
}

export function getCurrentWibYearMonth(now: Date = new Date()): {
  year: number;
  monthZeroIndexed: number;
} {
  const todayStr = getTodayWibDateString(now);
  const [y, m] = todayStr.split('-').map(Number);
  return {
    year: y || now.getFullYear(),
    monthZeroIndexed: typeof m === 'number' && !Number.isNaN(m) ? m - 1 : now.getMonth(),
  };
}

export interface HeatmapDayCell {
  dateStr: string;
  totalMinutes: number;
  intensity: 0 | 1 | 2 | 3;
}

export function buildHeatmap14Days(
  logs: StudyLogRecord[],
  referenceDateStr: string = getTodayWibDateString()
): HeatmapDayCell[] {
  const minutesByDate = new Map<string, number>();
  for (const log of logs) {
    if (log.tanggal) {
      minutesByDate.set(
        log.tanggal,
        (minutesByDate.get(log.tanggal) || 0) + Math.max(0, log.menitFokus || 0)
      );
    }
  }

  const refDate = new Date(`${referenceDateStr}T00:00:00Z`);
  if (Number.isNaN(refDate.getTime())) {
    return [];
  }

  const result: HeatmapDayCell[] = [];
  for (let offset = 13; offset >= 0; offset--) {
    const d = new Date(refDate.getTime() - offset * 24 * 60 * 60 * 1000);
    const dateStr = d.toISOString().slice(0, 10);
    const totalMinutes = minutesByDate.get(dateStr) || 0;
    let intensity: 0 | 1 | 2 | 3 = 0;
    if (totalMinutes >= 120) intensity = 3;
    else if (totalMinutes >= 50) intensity = 2;
    else if (totalMinutes > 0) intensity = 1;
    result.push({ dateStr, totalMinutes, intensity });
  }
  return result;
}

/**
 * 14. Shared Study Materials & Resource Hub Utilities (Files + Links: SCELE, GitHub, YouTube, Docs)
 */
export type SharedMaterialType = 'file' | 'link';
export type SharedMaterialCategory =
  | 'pdf'
  | 'docs'
  | 'slide'
  | 'spreadsheet'
  | 'image'
  | 'code'
  | 'archive'
  | 'scele'
  | 'github'
  | 'youtube'
  | 'gdocs'
  | 'other';

export interface SharedMaterialRecord {
  id: string;
  sessionId: string;
  type: SharedMaterialType;
  category: SharedMaterialCategory;
  title: string;
  fileName?: string;
  storedFileName?: string;
  mimeType?: string;
  fileSizeBytes?: number;
  downloadUrl?: string;
  externalUrl?: string;
  uploaderId: string;
  uploaderName: string;
  createdAt: string;
}

export function sanitizeMaterialUrl(rawUrl: string): string | null {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed || trimmed.length > 500) return null;

  // Block dangerous schemes explicitly before normalization
  if (/^(javascript|data|vbscript|file|blob):/i.test(trimmed)) {
    return null;
  }

  const normalized = /^[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;

  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (!parsed.hostname || !parsed.hostname.includes('.')) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function detectMaterialLinkCategory(urlStr: string): {
  category: SharedMaterialCategory;
  sourceLabel: string;
} {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    if (host === 'scele.cs.ui.ac.id' || host.endsWith('.ui.ac.id')) {
      return { category: 'scele', sourceLabel: 'SCELE / UI' };
    }
    if (host === 'github.com' || host.endsWith('.github.com') || host === 'gist.github.com') {
      return { category: 'github', sourceLabel: 'GitHub' };
    }
    if (
      host === 'youtube.com' ||
      host === 'www.youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'youtu.be'
    ) {
      return { category: 'youtube', sourceLabel: 'YouTube' };
    }
    if (
      host === 'docs.google.com' ||
      host === 'drive.google.com' ||
      host === 'sheets.google.com' ||
      host === 'slides.google.com' ||
      host === 'notion.so' ||
      host === 'www.notion.so'
    ) {
      return { category: 'gdocs', sourceLabel: 'Google Docs / Drive' };
    }
  } catch {
    // Ignore parse failure
  }
  return { category: 'other', sourceLabel: 'Tautan Materi' };
}

export function detectFileCategory(
  fileName: string,
  mimeType = ''
): { category: SharedMaterialCategory; label: string } {
  const lower = (fileName || '').toLowerCase();
  const mime = (mimeType || '').toLowerCase();

  if (lower.endsWith('.pdf') || mime === 'application/pdf') {
    return { category: 'pdf', label: 'PDF' };
  }
  if (
    lower.endsWith('.ppt') ||
    lower.endsWith('.pptx') ||
    mime.includes('presentation') ||
    mime.includes('powerpoint')
  ) {
    return { category: 'slide', label: 'Slide' };
  }
  if (
    lower.endsWith('.xls') ||
    lower.endsWith('.xlsx') ||
    lower.endsWith('.csv') ||
    mime.includes('spreadsheet') ||
    mime.includes('excel')
  ) {
    return { category: 'spreadsheet', label: 'Spreadsheet' };
  }
  if (
    lower.endsWith('.doc') ||
    lower.endsWith('.docx') ||
    lower.endsWith('.txt') ||
    lower.endsWith('.md') ||
    lower.endsWith('.rtf') ||
    mime.includes('wordprocessing') ||
    mime === 'text/plain' ||
    mime === 'text/markdown'
  ) {
    return { category: 'docs', label: 'Dokumen' };
  }
  if (
    lower.endsWith('.png') ||
    lower.endsWith('.jpg') ||
    lower.endsWith('.jpeg') ||
    lower.endsWith('.webp') ||
    lower.endsWith('.gif') ||
    mime.startsWith('image/')
  ) {
    return { category: 'image', label: 'Gambar' };
  }
  if (
    lower.endsWith('.py') ||
    lower.endsWith('.java') ||
    lower.endsWith('.ts') ||
    lower.endsWith('.tsx') ||
    lower.endsWith('.js') ||
    lower.endsWith('.jsx') ||
    lower.endsWith('.c') ||
    lower.endsWith('.cpp') ||
    lower.endsWith('.sql') ||
    lower.endsWith('.ipynb') ||
    lower.endsWith('.json')
  ) {
    return { category: 'code', label: 'Kode' };
  }
  if (
    lower.endsWith('.zip') ||
    lower.endsWith('.rar') ||
    lower.endsWith('.7z') ||
    lower.endsWith('.tar') ||
    lower.endsWith('.gz')
  ) {
    return { category: 'archive', label: 'Arsip' };
  }
  return { category: 'other', label: 'Dokumen' };
}

export function sanitizeDownloadFilename(fileName: string): string {
  const base = (fileName || '').split(/[/\\]/).pop() || '';
  const cleaned = base
    .replace(/[^\w.\- ()]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'materi-ruangbareng';
  }
  return cleaned;
}

export function formatFileSize(bytes?: number): string {
  if (typeof bytes !== 'number' || Number.isNaN(bytes) || bytes <= 0) {
    return '0 B';
  }
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface CurriculumCreateSessionGuardResult {
  allowed: boolean;
  notificationMessage: string | null;
  redirectRoute: '/buat-sesi' | null;
}

/**
 * Pure access guard for creating a study session from the Curriculum Explorer.
 * Unauthenticated visitors previewing the curriculum must be blocked immediately
 * with a clear notification telling them to sign in first.
 */
export function evaluateCurriculumCreateSessionAccess(params: {
  isAuthenticated: boolean;
}): CurriculumCreateSessionGuardResult {
  if (!params.isAuthenticated) {
    return {
      allowed: false,
      notificationMessage:
        'Anda harus login terlebih dahulu untuk membuat sesi belajar.',
      redirectRoute: null,
    };
  }
  return {
    allowed: true,
    notificationMessage: null,
    redirectRoute: '/buat-sesi',
  };
}

/**
 * Maps CAS SSO error codes (returned via query param after callback failure)
 * to safe, user-friendly Indonesian messages without exposing internal details or tickets.
 */
export function formatSsoErrorMessage(errorCode: string | null | undefined): string {
  const code = (errorCode || '').trim().toUpperCase();
  switch (code) {
    case 'MISSING_TICKET':
      return 'Ticket autentikasi SSO UI tidak ditemukan. Silakan ulangi proses masuk.';
    case 'INVALID_TICKET':
    case 'EXPIRED_TICKET':
    case 'REPLAYED_TICKET':
    case 'CAS_AUTHENTICATION_FAILURE':
      return 'Ticket autentikasi SSO UI tidak valid atau telah kedaluwarsa. Silakan login kembali.';
    case 'CAS_TIMEOUT':
    case 'CAS_SERVER_UNAVAILABLE':
      return 'Server SSO Universitas Indonesia sedang tidak dapat dihubungi. Coba lagi beberapa saat atau gunakan Google (@ui.ac.id).';
    case 'SERVICE_MISMATCH':
    case 'INVALID_CONFIG':
      return 'Konfigurasi Service URL SSO UI belum diotorisasi atau tidak cocok. Silakan gunakan Google (@ui.ac.id) atau hubungi pengelola.';
    case 'UNAUTHORIZED_FACULTY':
      return 'Akses ditolak: akun SSO UI yang terverifikasi bukan merupakan mahasiswa Fasilkom UI.';
    case 'UNAUTHORIZED_USER_ROLE':
      return 'Akses ditolak: platform RuangBareng dikhususkan bagi mahasiswa aktif Fasilkom UI.';
    case 'MISSING_PROFILE_ATTRIBUTES':
      return 'Atribut fakultas/peran dari SSO UI tidak tersedia untuk akun ini.';
    case 'ACCOUNT_LINKING_CONFLICT':
      return 'Email UI ini sudah terhubung ke metode masuk lain. Gunakan metode masuk awal atau hubungi pengelola.';
    case 'INVALID_TRANSACTION_STATE':
    case 'EXPIRED_TRANSACTION_STATE':
    case 'REPLAYED_TRANSACTION_STATE':
    case 'BROWSER_BINDING_MISMATCH':
      return 'Sesi transaksi login SSO UI tidak valid atau kedaluwarsa. Silakan klik Masuk dengan SSO UI kembali.';
    default:
      return 'Autentikasi SSO Universitas Indonesia gagal diproses. Silakan coba lagi.';
  }
}
