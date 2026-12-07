import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithCustomToken,
  signInWithPopup,
  signOut as firebaseSignOut,
} from 'firebase/auth';
import {
  getFirestore,
  doc,
  getDoc,
  getDocFromServer,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  serverTimestamp,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import {
  buildSessionIsoTimes,
  type SharedMaterialRecord,
  type StudySessionRecord,
} from '../utils/studyLogic';

// Initialize Firebase SDK with provisioned configuration
const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
const databaseId =
  (firebaseConfig as { firestoreDatabaseId?: string }).firestoreDatabaseId ||
  'ai-studio-dd7133d7-9331-44fb-8034-ba347b908b01';
export const db = getFirestore(app, databaseId);

// In-memory Google OAuth access token cache for Google Workspace Calendar API
let cachedGoogleAccessToken: string | null = null;
let tokenExpiresAtMs = 0;

export function getCachedGoogleAccessToken(): string | null {
  if (cachedGoogleAccessToken && Date.now() < tokenExpiresAtMs) {
    return cachedGoogleAccessToken;
  }
  return null;
}

export async function requestGoogleCalendarToken(): Promise<string> {
  const existing = getCachedGoogleAccessToken();
  if (existing) return existing;
  throw new Error('Menggunakan tautan kalender universal untuk akun terverifikasi.');
}

export interface VerifiedClientSession {
  sessionToken: string;
  csrfToken: string;
  uid: string;
  casUsername: string | null;
  nama: string;
  email: string | null;
  prodi: 'SI' | 'IK' | 'AI';
  angkatan: number;
  authMethod: 'ui_sso_cas' | 'google_oauth';
  uiSsoVerified: boolean;
  eligible: boolean;
  firebaseCustomTokenAuthenticated: boolean;
}

// In-memory session token & CSRF token store (NEVER stored in localStorage!)
let activeMemorySession: VerifiedClientSession | null = null;

export function getActiveMemorySession(): VerifiedClientSession | null {
  return activeMemorySession;
}

export function setActiveMemorySession(session: VerifiedClientSession | null): void {
  activeMemorySession = session;
}

export function buildAuthenticatedHeaders(
  extraHeaders: Record<string, string> = {}
): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Requested-With': 'RuangBareng-Client',
    ...extraHeaders,
  };
  if (activeMemorySession) {
    headers.Authorization = `Bearer ${activeMemorySession.sessionToken}`;
    headers['X-CSRF-Token'] = activeMemorySession.csrfToken;
  }
  return headers;
}

/**
 * Checks whether an active HttpOnly cookie session already exists on the backend.
 */
export async function fetchActiveServerSession(): Promise<VerifiedClientSession | null> {
  try {
    const res = await fetch('/auth/session', {
      method: 'GET',
      headers: {
        'X-Requested-With': 'RuangBareng-Auth',
        ...(activeMemorySession
          ? { Authorization: `Bearer ${activeMemorySession.sessionToken}` }
          : {}),
      },
      credentials: 'include',
    });
    if (!res.ok) {
      setActiveMemorySession(null);
      return null;
    }
    const data = await res.json();
    if (!data?.ok || !data?.session) {
      setActiveMemorySession(null);
      return null;
    }
    const verifiedSession: VerifiedClientSession = {
      sessionToken: data.session.sessionId,
      csrfToken: data.session.csrfToken,
      uid: data.session.uid,
      casUsername: data.session.casUsername || null,
      nama: data.session.fullName,
      email: data.session.email || null,
      prodi: data.session.prodi || 'IK',
      angkatan: data.session.angkatan || 2023,
      authMethod: data.session.authMethod,
      uiSsoVerified: Boolean(data.session.uiSsoVerified),
      eligible: Boolean(data.session.eligible),
      firebaseCustomTokenAuthenticated: Boolean(auth.currentUser),
    };
    setActiveMemorySession(verifiedSession);
    return verifiedSession;
  } catch {
    return null;
  }
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId: string | undefined;
    email: string | null | undefined;
    emailVerified: boolean | undefined;
    isAnonymous: boolean | undefined;
    tenantId: string | null | undefined;
    providerInfo: {
      providerId: string;
      displayName: string | null;
      email: string | null;
      photoUrl: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): FirestoreErrorInfo {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData.map((provider) => ({
          providerId: provider.providerId,
          displayName: provider.displayName,
          email: provider.email,
          photoUrl: provider.photoURL,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  return errInfo;
}

// Connection verification per firebase-integration-rpc guidelines
export async function testFirestoreConnection(): Promise<void> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

testFirestoreConnection();

/**
 * Primary Provider: Google OAuth Popup (@ui.ac.id restricted).
 * Obtains a real Firebase ID Token JWT (`user.getIdToken()`) and submits it to
 * `/auth/google/verify-token` for server-side RSA-SHA256 verification.
 */
export async function signInWithSecondaryGoogleOAuth(): Promise<VerifiedClientSession> {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({
    prompt: 'select_account',
  });

  const result = await signInWithPopup(auth, provider);
  const credential = GoogleAuthProvider.credentialFromResult(result);
  if (credential?.accessToken) {
    cachedGoogleAccessToken = credential.accessToken;
    tokenExpiresAtMs = Date.now() + 50 * 60 * 1000;
  }

  const idToken = await result.user.getIdToken(true);

  const response = await fetch('/auth/google/verify-token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'RuangBareng-Auth',
    },
    credentials: 'include',
    body: JSON.stringify({ idToken }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.ok || !data.session) {
    await firebaseSignOut(auth).catch(() => {});
    throw new Error(
      data.error ||
        'Verifikasi akun Google ditolak. Gunakan email resmi Universitas Indonesia (@ui.ac.id).'
    );
  }

  const verifiedSession: VerifiedClientSession = {
    sessionToken: data.session.sessionId,
    csrfToken: data.session.csrfToken,
    uid: data.session.uid,
    casUsername: null,
    nama: data.session.fullName,
    email: data.session.email || null,
    prodi: data.session.prodi || 'SI',
    angkatan: data.session.angkatan || 2023,
    authMethod: 'google_oauth',
    uiSsoVerified: false,
    eligible: Boolean(data.session.eligible),
    firebaseCustomTokenAuthenticated: true,
  };

  setActiveMemorySession(verifiedSession);
  return verifiedSession;
}

/**
 * Exchanges a one-time UI CAS SSO handoff code for an HttpOnly server session
 * (and optional Firebase Custom Token when IAM signing is configured).
 */
export async function exchangeUiSsoHandoffCode(
  code: string
): Promise<VerifiedClientSession> {
  const response = await fetch('/auth/ui/exchange', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'RuangBareng-Auth',
    },
    credentials: 'include',
    body: JSON.stringify({ code }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.ok || !data.session) {
    throw new Error(
      data.error ||
        'Gagal menukar kode sesi SSO Universitas Indonesia. Silakan ulangi login.'
    );
  }

  let customTokenAuthenticated = false;
  if (typeof data.customToken === 'string' && data.customToken.length > 0) {
    try {
      await signInWithCustomToken(auth, data.customToken);
      customTokenAuthenticated = true;
    } catch {
      customTokenAuthenticated = false;
    }
  }

  const verifiedSession: VerifiedClientSession = {
    sessionToken: data.session.sessionId,
    csrfToken: data.session.csrfToken,
    uid: data.session.uid,
    casUsername: data.session.casUsername || null,
    nama: data.session.fullName,
    email:
      data.session.email ||
      (data.session.casUsername ? `${data.session.casUsername}@ui.ac.id` : null),
    prodi: data.session.prodi || 'IK',
    angkatan: data.session.angkatan || 2023,
    authMethod: 'ui_sso_cas',
    uiSsoVerified: true,
    eligible: Boolean(data.session.eligible),
    firebaseCustomTokenAuthenticated: customTokenAuthenticated,
  };

  setActiveMemorySession(verifiedSession);
  return verifiedSession;
}

/**
 * Update student profile (Nama, Jurusan/Prodi, Angkatan, Mode Terakhir) in Firestore
 * following strict firestore.rules create/update field whitelist.
 */
export async function updateUserProfileInFirestore(profile: {
  nama: string;
  prodi: 'SI' | 'IK' | 'AI';
  angkatan: number;
  mode_terakhir: 'online' | 'offline';
  streak_hari: number;
  total_jam_belajar: number;
  helpful_count: number;
}): Promise<void> {
  if (!auth.currentUser) return;
  const userRef = doc(db, 'users', auth.currentUser.uid);
  const safeNama = (profile.nama || 'Mahasiswa Fasilkom UI').trim().slice(0, 100);
  const safeEmail = (
    auth.currentUser.email ||
    auth.currentUser.providerData?.find((p) => p?.email)?.email ||
    ''
  )
    .trim()
    .toLowerCase();

  if (!safeEmail) return;

  try {
    const existingSnap = await getDoc(userRef);
    if (!existingSnap.exists()) {
      await setDoc(userRef, {
        uid: auth.currentUser.uid,
        email: safeEmail,
        nama: safeNama,
        prodi: profile.prodi,
        angkatan: profile.angkatan,
        mode_terakhir: profile.mode_terakhir,
        streak_hari: profile.streak_hari,
        total_jam_belajar: profile.total_jam_belajar,
        helpful_count: profile.helpful_count,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(userRef, {
        nama: safeNama,
        prodi: profile.prodi,
        angkatan: profile.angkatan,
        mode_terakhir: profile.mode_terakhir,
        streak_hari: profile.streak_hari,
        total_jam_belajar: profile.total_jam_belajar,
        helpful_count: profile.helpful_count,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `users/${auth.currentUser.uid}`);
  }
}

/**
 * Persist a newly created study session to Firestore when signed in
 */
export async function saveStudySessionToFirestore(session: StudySessionRecord): Promise<void> {
  if (!auth.currentUser) return;
  const sessionRef = doc(collection(db, 'sessions'), session.id);
  try {
    await setDoc(sessionRef, {
      hostId: auth.currentUser.uid,
      hostNama: session.hostNama,
      courseKode: session.courseKode,
      courseNama: session.courseNama,
      jurusan: session.jurusan,
      mode: session.mode,
      tanggal: session.tanggal,
      jamMulai: session.jamMulai,
      durasiMenit: session.durasiMenit,
      kapasitasMax: session.kapasitasMax,
      pesertaCount: session.pesertaCount,
      deskripsi: session.deskripsi,
      vibes: session.vibes,
      lokasi: session.lokasi,
      tagAkademik: session.tagAkademik,
      isDropIn: session.isDropIn,
      status: session.status,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `sessions/${session.id}`);
  }
}

/**
 * Mirror shared session material metadata (file metadata or external link) to Firestore when signed in.
 */
export async function saveSessionMaterialToFirestore(
  material: SharedMaterialRecord
): Promise<void> {
  if (!auth.currentUser) return;
  const matRef = doc(db, 'sessions', material.sessionId, 'materials', material.id);
  const payload: Record<string, unknown> = {
    id: material.id,
    sessionId: material.sessionId,
    uploaderId: auth.currentUser.uid,
    uploaderName: (material.uploaderName || 'Mahasiswa Fasilkom UI').slice(0, 100),
    type: material.type,
    category: material.category,
    title: material.title.slice(0, 200),
    createdAt: serverTimestamp(),
  };
  if (material.fileName) payload.fileName = material.fileName.slice(0, 160);
  if (material.mimeType) payload.mimeType = material.mimeType.slice(0, 120);
  if (typeof material.fileSizeBytes === 'number') {
    payload.fileSizeBytes = Math.max(0, Math.min(15728640, Math.round(material.fileSizeBytes)));
  }
  if (material.downloadUrl) payload.downloadUrl = material.downloadUrl.slice(0, 500);
  if (material.externalUrl) payload.externalUrl = material.externalUrl.slice(0, 500);

  try {
    await setDoc(matRef, payload);
  } catch (err) {
    handleFirestoreError(
      err,
      OperationType.CREATE,
      `sessions/${material.sessionId}/materials/${material.id}`
    );
  }
}

export async function deleteSessionMaterialFromFirestore(
  sessionId: string,
  materialId: string
): Promise<void> {
  if (!auth.currentUser) return;
  const matRef = doc(db, 'sessions', sessionId, 'materials', materialId);
  try {
    await deleteDoc(matRef);
  } catch (err) {
    handleFirestoreError(
      err,
      OperationType.DELETE,
      `sessions/${sessionId}/materials/${materialId}`
    );
  }
}

/**
 * Create an event directly in the user's primary Google Calendar using the OAuth Bearer token
 */
export async function createGoogleCalendarEventDirect(
  session: StudySessionRecord,
  accessToken: string
): Promise<{ htmlLink?: string; id?: string }> {
  const { startIso, endIso } = buildSessionIsoTimes(
    session.tanggal,
    session.jamMulai,
    session.durasiMenit
  );

  const response = await fetch(
    'https://www.googleapis.com/calendar/v3/calendars/primary/events',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        summary: `[RuangBareng Fasilkom UI] ${session.courseNama} (${session.courseKode})`,
        location: session.lokasi,
        description: `${session.deskripsi}\n\nHost: ${session.hostNama}\nTag Akademik: ${session.tagAkademik}\nVibes Belajar: ${session.vibes}`,
        start: {
          dateTime: startIso,
          timeZone: 'Asia/Jakarta',
        },
        end: {
          dateTime: endIso,
          timeZone: 'Asia/Jakarta',
        },
      }),
    }
  );

  if (!response.ok) {
    const errBody = await response.json().catch(() => ({}));
    throw new Error(
      errBody?.error?.message || `Gagal menyimpan ke Google Calendar (HTTP ${response.status})`
    );
  }
  return response.json();
}

