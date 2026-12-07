import {
  ALL_CURRICULUM_2024_COURSES,
  type CurriculumCourseEntity,
} from './curriculum2024.ts';

export type JurusanCode = 'SI' | 'IK' | 'AI';

export interface CourseItem {
  id: string;
  kode: string;
  nama: string;
  jurusan: JurusanCode;
  jurusanLabel: string;
  sks: number;
  kategori: 'Wajib Universitas' | 'Wajib Fakultas' | 'Wajib Prodi' | 'Wajib Rumpun KA' | 'Pilihan';
  groupCode?: string;
  groupLabel?: string;
  laboratories?: string[];
  semester?: number | null;
}

export const JURUSAN_MAP: Record<JurusanCode, string> = {
  SI: 'Sistem Informasi',
  IK: 'Ilmu Komputer',
  AI: 'Kecerdasan Artifisial',
};

function mapCurriculumEntityToCourseItem(entity: CurriculumCourseEntity): CourseItem {
  const jurusan: JurusanCode = entity.program_id === 'KA' ? 'AI' : entity.program_id;
  let kategori: CourseItem['kategori'] = 'Pilihan';
  if (entity.course_status === 'Wajib') {
    if (entity.course_group === 'MKWU') kategori = 'Wajib Universitas';
    else if (entity.course_group === 'MKWF') kategori = 'Wajib Fakultas';
    else if (entity.course_group === 'MKWPS') kategori = 'Wajib Prodi';
    else kategori = 'Wajib Rumpun KA';
  }

  // Known canonical Fasilkom UI course code for Struktur Data & Algoritma when used in session creation
  const canonicalCode =
    entity.course_code ||
    (entity.course_name === 'Struktur Data & Algoritma'
      ? 'CSGE602040'
      : entity.course_name === 'Basis Data'
      ? 'CSGE602070'
      : entity.course_name === 'Dasar-Dasar Pemrograman 1'
      ? 'CSGE601020'
      : entity.course_name === 'Dasar-Dasar Pemrograman 2'
      ? 'CSGE601021'
      : `${entity.program_id}-${entity.course_id.toUpperCase()}`);

  return {
    id: entity.course_id,
    kode: canonicalCode,
    nama: entity.course_name,
    jurusan,
    jurusanLabel: entity.program_name,
    sks: entity.credits ?? 3,
    kategori,
    groupCode: entity.course_group,
    groupLabel: entity.course_group_label,
    laboratories: entity.laboratories,
    semester: entity.semester,
  };
}

export const FASILKOM_COURSES: CourseItem[] = ALL_CURRICULUM_2024_COURSES.map(
  mapCurriculumEntityToCourseItem
);

export interface CampusSpotLocation {
  id: string;
  nama: string;
  gedung: string;
  deskripsi: string;
  lat: number;
  lng: number;
  kapasitasMeja: number;
  fasilitas: string[];
}

export const FASILKOM_CAMPUS_SPOTS: CampusSpotLocation[] = [
  {
    id: 'gedung-baru-fasilkom',
    nama: 'Gedung Baru Fasilkom UI',
    gedung: 'Kampus Fasilkom UI Depok',
    deskripsi: 'Area meja kolaborasi, ruang baca, dan ruang diskusi di Gedung Baru Fasilkom UI.',
    lat: -6.370312086661003,
    lng: 106.82706152254565,
    kapasitasMeja: 8,
    fasilitas: ['Stopkontak Lengkap', 'AC Dingin', 'Wi-Fi UI-Connect'],
  },
  {
    id: 'gedung-lama-fasilkom',
    nama: 'Gedung Lama Fasilkom UI',
    gedung: 'Kampus Fasilkom UI Depok',
    deskripsi: 'Area belajar dan selasar tenang di lingkungan Gedung Lama Fasilkom UI.',
    lat: -6.36445435415899,
    lng: 106.82873451735023,
    kapasitasMeja: 6,
    fasilitas: ['Zona Tenang', 'Wi-Fi UI-Connect', 'Stopkontak Meja'],
  },
  {
    id: 'perpustakaan-ui',
    nama: 'Perpustakaan UI',
    gedung: 'The Crystal of Knowledge UI',
    deskripsi: 'Area baca hening perpustakaan pusat UI, bilik fokus individu, dan ruang diskusi.',
    lat: -6.365012620895642,
    lng: 106.82934887966377,
    kapasitasMeja: 10,
    fasilitas: ['Zona Hening', 'Meja Belajar Luas', 'Stopkontak Meja'],
  },
  {
    id: 'kylau-common-space',
    nama: 'Kylau Common Space',
    gedung: 'Area Sekitar Kampus UI',
    deskripsi: 'Common space nyaman untuk kerja kelompok, ngoding bareng, dan diskusi santai.',
    lat: -6.368425867319048,
    lng: 106.81856399481192,
    kapasitasMeja: 6,
    fasilitas: ['Co-working Table', 'Wi-Fi Cepat', 'Boleh Diskusi'],
  },
  {
    id: 'pndar-all-day',
    nama: 'Pndar All Day',
    gedung: 'Area Sekitar Kampus UI',
    deskripsi: 'Kafe & ruang belajar kondusif untuk sesi fokus panjang maupun diskusi kelompok.',
    lat: -6.367541253906704,
    lng: 106.81891452549657,
    kapasitasMeja: 6,
    fasilitas: ['Stopkontak Lengkap', 'Kopi & Makanan', 'Wi-Fi Stabil'],
  },
];
