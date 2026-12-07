---
name: "RuangBareng — Sistem Desain"
description: "Sistem desain modern, hangat, dan akademis-santai untuk RuangBareng, platform belajar bersama mahasiswa Fasilkom UI."
---

## Overview

RuangBareng adalah platform pencarian teman belajar khusus mahasiswa Fakultas Ilmu Komputer Universitas Indonesia (Fasilkom UI). Identitas visualnya berkarakter **ceria, hangat, *playful*, dan berjiwa komunitas**—dirancang terasa seperti produk digital buatan tangan untuk mahasiswa, bukan templat SaaS atau dasbor administrasi yang kaku.

Desain memadukan ruang kosong yang lega di atas kanvas **Ivory** (`#FFFBF0`), elemen organik yang sederhana secukupnya, serta kombinasi warna **Navy** (`#3F49A5`), **Strawberry** (`#AB3730`), **Pale Shell** (`#B6C8DF`), dan **Dandelion** (`#EDBD60`) yang seimbang.

## Colors

Palet warna RuangBareng mengikuti lima warna identitas merek:

- **Ivory (`#FFFBF0`):** Warna latar belakang utama yang hangat dan nyaman dipandang.
- **Navy (`#3F49A5`):** Warna teks utama, judul, navigasi aktif, dan elemen struktural penting.
- **Strawberry (`#AB3730`):** Warna aksen, tombol aksi utama tertentu, dan penanda pilihan aktif.
- **Pale Shell (`#B6C8DF`):** Latar belakang sekunder, panel pendukung, dan batas halus.
- **Dandelion (`#EDBD60`):** Warna *highlight* hangat dan detail dekoratif kecil yang memberi karakter.
- **Soft Pink (`#F6DCE5` / `#F3D2DF`):** Warna variasi lembut untuk kartu sesi belajar agar terasa lebih *playful* dan hangat.
- **Semantic Status:** `success` (hijau untuk ≥ 3 tempat), `warning` (oranye untuk 1–2 tempat), dan `error` (merah untuk kapasitas penuh atau aksi pembatalan).

```yaml
colors:
  ivory: "#FFFBF0"
  navy: "#3F49A5"
  strawberry: "#AB3730"
  pale-shell: "#B6C8DF"
  dandelion: "#EDBD60"
  on-dandelion: "#1F2557"
  soft-pink: "#F6DCE5"
  soft-pink-deep: "#F3D2DF"
  on-soft-pink: "#4A1829"
  neutral-20: "#374151"
  neutral-30: "#4B5563"
  neutral-50: "#6B7280"
  neutral-80: "#D1D5DB"
  neutral-90: "#E5E7EB"
  light:
    primary: "#3F49A5"
    on-primary: "#FFFFFF"
    primary-container: "#B6C8DF"
    on-primary-container: "#161C4D"
    secondary: "#AB3730"
    on-secondary: "#FFFFFF"
    secondary-container: "#FBE5E3"
    on-secondary-container: "#691C18"
    tertiary: "#EDBD60"
    on-tertiary: "#1F2557"
    tertiary-container: "#FDF3D7"
    on-tertiary-container: "#4A3608"
    background: "#FFFBF0"
    on-background: "#1E2563"
    surface: "#FFFBF0"
    surface-dim: "#F3EDE0"
    surface-bright: "#FFFFFF"
    surface-container-lowest: "#FFFFFF"
    surface-container-low: "#FDF7E7"
    surface-container: "#F6EEDA"
    surface-container-high: "#EFE5CB"
    surface-container-highest: "#E5D9B8"
    on-surface: "#1E2563"
    surface-variant: "#B6C8DF"
    on-surface-variant: "#3D4675"
    outline: "#5D6994"
    outline-variant: "#B6C8DF"
    success: "#15803D"
    on-success: "#FFFFFF"
    success-container: "#DCFCE7"
    on-success-container: "#052E16"
    warning: "#B45309"
    on-warning: "#FFFFFF"
    warning-container: "#FEF3C7"
    on-warning-container: "#451A03"
    error: "#AB3730"
    on-error: "#FFFFFF"
    error-container: "#FBE5E3"
    on-error-container: "#691C18"
```

## Typography

Tipografi memadukan **Fredoka** (pengganti Google Fonts terdekat untuk karakter *rounded*, *playful*, dan sedikit retro seperti *Daily Peace*) pada judul dan subjudul (`display-*`, `headline-*`, `title-*`), **Plus Jakarta Sans** untuk teks pendukung, formulir, dan keterbacaan informasi sesi, serta **Spline Sans Mono** untuk angka kapasitas (`2/5`), jadwal, dan kode mata kuliah.

```yaml
typography:
  display-lg:
    fontFamily: "Fredoka"
    fontSize: 40px
    fontWeight: 600
    lineHeight: 48px
    letterSpacing: -0.3px
  display-lg-mobile:
    fontFamily: "Fredoka"
    fontSize: 28px
    fontWeight: 600
    lineHeight: 36px
    letterSpacing: -0.2px
  headline-lg:
    fontFamily: "Fredoka"
    fontSize: 32px
    fontWeight: 600
    lineHeight: 40px
    letterSpacing: -0.2px
  headline-md:
    fontFamily: "Fredoka"
    fontSize: 24px
    fontWeight: 600
    lineHeight: 32px
    letterSpacing: -0.1px
  headline-sm:
    fontFamily: "Fredoka"
    fontSize: 20px
    fontWeight: 600
    lineHeight: 28px
    letterSpacing: 0px
  title-lg:
    fontFamily: "Fredoka"
    fontSize: 18px
    fontWeight: 600
    lineHeight: 26px
    letterSpacing: 0px
  title-md:
    fontFamily: "Fredoka"
    fontSize: 16px
    fontWeight: 600
    lineHeight: 24px
    letterSpacing: 0px
  body-lg:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 16px
    fontWeight: 400
    lineHeight: 25px
    letterSpacing: 0px
  body-md:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 14px
    fontWeight: 400
    lineHeight: 21px
    letterSpacing: 0px
  label-lg:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 14px
    fontWeight: 600
    lineHeight: 20px
    letterSpacing: 0.1px
  label-md:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 12px
    fontWeight: 600
    lineHeight: 16px
    letterSpacing: 0.2px
  label-sm:
    fontFamily: "Plus Jakarta Sans"
    fontSize: 12px
    fontWeight: 600
    lineHeight: 16px
    letterSpacing: 0.2px
  mono-md:
    fontFamily: "Spline Sans Mono"
    fontSize: 13px
    fontWeight: 500
    lineHeight: 18px
    letterSpacing: 0px
```

## Layout & Spacing

Tata letak menggunakan **Fluid Grid** pada perangkat seluler (`390px`) dan **Fixed-Max-Width Grid** (`max-w-6xl` / `1200px`) pada desktop (`1280px`) dengan sidebar kiri pada desktop dan bilah navigasi bawah pada ponsel. Ruang kosong dimanfaatkan dengan lega agar tidak terasa padat.

```yaml
spacing:
  gutter-xs: 4px
  gutter-sm: 8px
  gutter-md: 16px
  gutter-lg: 24px
  gutter-xl: 32px
  section: 48px
  page-margin: 24px
```

## Elevation & Depth

Hierarki dibangun melalui kontras permukaan **Ivory** (`#FFFBF0`), panel putih (`#FFFFFF`), aksen lembut **Pale Shell** (`#B6C8DF`), dan garis tepi tegas berkarakter hangat tanpa bayangan berat atau *glassmorphism*.

## Shapes

Bentuk elemen menggunakan sudut membulat yang ramah namun rapi: kartu utama dan panel menggunakan `rounded-xl` (`16px`), tombol dan input menggunakan `rounded-lg` (`12px`), sedangkan lencana status dan chip menggunakan `rounded-full`.

```yaml
rounded:
  sm: 6px
  DEFAULT: 10px
  md: 12px
  lg: 16px
  xl: 20px
  full: 9999px
```

## Motion & Micro-interaction

Transisi bersifat cepat dan ringan untuk memberi umpan balik langsung saat memilih mode belajar, mengeklik tanggal pada kalender, atau memilih kartu vibes. Animasi hanya mengubah `transform`, `opacity`, dan warna—tanpa animasi berulang yang mengganggu fokus belajar.

```yaml
motion:
  state-change:
    duration: 120ms
    delay: 0ms
    timingFunction: ease-out
  surface-enter:
    duration: 220ms
    delay: 0ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
```

## Voice & Content Strategy

Seluruh antarmuka menggunakan **Bahasa Indonesia** yang hangat, jelas, dan akademis-santai—seperti teman satu angkatan yang mengajak belajar bareng di Fasilkom UI.

- **Nada suara:** Ramah, membantu, langsung ke inti, dan bebas jargon teknis yang kaku.
- **Kapitalisasi:** *Sentence case* untuk deskripsi dan label formulir; *Title Case* ringkas untuk judul halaman dan tombol aksi utama (`Buat Sesi`, `Cari Sesi`, `Masuk dengan Google`).
- **Terminologi konsisten:** Gunakan "Sesi Belajar", "Vibes Belajar", "Mode Online / Offline", "Kapasitas", dan nama gedung resmi Fasilkom UI (`Gedung Baru Baru (Gedbarbar)`, `Gedung Baru (Gedbar)`, `Gedung Lama (Gedlam)`).
- **Format angka & waktu:** Jam menggunakan format 24 jam (`13:00 WIB`), durasi dalam menit (`90 menit`), dan kapasitas menggunakan format pecahan (`2/5 peserta`).

## Components

Component implementations live as individual HTML sticker sheet files in
`components/`. Each file contains the canonical, styled HTML components with
`<!-- COMPONENT: name -->` comment markers. Read each file before use.

- **Badge** → `@components/badge.html` — `badge-numeric`, `badge-dot`
- **Button** → `@components/button.html` — `button-primary`, `button-icon`, `button-with-icon`
- **Card** → `@components/card.html` — `card-elevated`, `card-action`, `card-interactive`, `card-interactive-2`
- **Input Field** → `@components/input-field.html` — `input-field-text`, `input-field-icon`
- **Typography** → `@components/typography.html` — `typography-display`, `typography-body`, `typography-label`
