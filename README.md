# Suwwara

Pemutar musik bebas iklan, ringan, dan smooth — PWA yang bisa dipasang di HP maupun desktop. Arsitektur hybrid: GCP (audio resolve/proxy via `yt-dlp`, akun, library, Jam) + Vercel (pencarian/metadata, stateless) + Postgres (akun & cache audio).

## Struktur proyek

```
suwwara/
├── src/            frontend — React 19 + Vite + TypeScript
│   ├── api/            klien REST (musicClient: search/audio, authClient: library/perangkat; auth/authApi+authStore: login & sesi)
│   ├── auth/            login (authStore, authApi) + id perangkat (deviceIdentity.ts)
│   ├── sync/            write-through sync library ⇄ server (src/sync/librarySync.ts)
│   ├── podcast/         tab Podcast: channel YouTube didengar sebagai audio (store, putar episode, halaman channel/seri, transkrip)
│   ├── import/          impor dari Spotify: baca ZIP/CSV Exportify di browser, pantau progres, masukkan playlist yang selesai ke library
│   ├── audio-engine/   AudioEngine singleton (Web Audio + crossfade di desktop; `<audio>` langsung di iOS/Android, lihat platform.ts)
│   ├── media-session/  integrasi lock-screen / notification media controls
│   ├── playback/       orkestrasi queue ⇄ AudioEngine ⇄ MediaSession
│   ├── jam/             client "Jam" (dengerin bareng) — SSE client, aksi antrean yang jam-aware
│   ├── stores/         Zustand stores (player, queue, library, history, settings, ui, jam)
│   ├── recommendation/ mesin rekomendasi & trending berbasis histori lokal
│   ├── video/           video musik (Lagu | Video): VideoSurface mengikuti audio, VideoTheater layar penuh
│   ├── recap/           Rekap Suwwara: banner Beranda + story bulanan layar penuh, gambar untuk dibagikan
│   ├── i18n/            dua bahasa (Indonesia bawaan + Inggris): t()/useT(), kamus Inggris di i18n/en/ (dimuat lazy)
│   ├── lyrics/         parser LRC, sinkronisasi + koreksi waktu lirik (data dari backend /api/lyrics)
│   ├── views/          layar: home, search, library, queue, now-playing, settings
│   ├── app-shell/      shell aplikasi: bottom nav, mini player (juga jadi remote saat musik diputar di perangkat lain)
│   ├── connect/        kanal real-time antar-perangkat (SSE), sesi pemutaran per akun, remote, penerima perintah
│   ├── diagnostics/    catatan waktu pemuatan lagu di perangkat ini (Pengaturan → Diagnostik) + laporan otomatis gangguan pemutaran di background ke admin
│   ├── components/     komponen reusable (sheet, toast, dll — termasuk JamSheet, JamIndicator)
│   ├── pwa/             registrasi service worker, prompt install, estimasi storage
│   └── sw.ts            service worker (Workbox, injectManifest)
├── server/          backend GCP — Express + TypeScript (audio, akun, library, Jam — butuh proses persisten)
│   └── src/
│       ├── routes/      /api/audio, /api/video (video musik, HLS adaptif 240p–1080p), /api/auth, /api/library, /api/jam (+ search/browse/details/similar/trending, dipertahankan sebagai fallback lokal — lihat nginx.conf)
│       ├── db/           koneksi Postgres + schema (accounts, devices, library_snapshots, audio_cache)
│       ├── auth/         sesi/cookie, sandi scrypt, pembatas login, audit, deviceAuth
│       ├── metrics/      pemakaian bandwidth per hari + statistik resolve (dashboard admin) + data Rekap Suwwara per lagu (recap.ts)
│       ├── diagnostics/  laporan gangguan pemutaran dari perangkat (in-memory, maks 200, tab admin Pemutaran)
│       ├── connect/      hub in-memory perangkat per akun (kontrol jarak jauh) + sesi pemutaran akun (Postgres)
│       ├── library/      penggabungan library dua akun
│       ├── podcast/      tab Podcast: cari channel/halaman/seri/RSS dari youtube.com (youtubeClient.ts) + bab & transkrip lewat yt-dlp (extras.ts)
│       ├── importer/     impor Spotify: pencocokan lagu Spotify → YT Music (spotifyMatch.ts, murni) + worker background (antre di Postgres)
│       ├── jam/          state room "Jam" in-memory + reducer antrean (mirror queueStore.ts)
│       └── youtube/     resolusi audio via yt-dlp (cache Postgres + memori, antrean prioritas maks 1 proses: high/low/idle) — `priorityLimiter.ts`; video musik di `video.ts`/`videoMatch.ts`/`videoPlaylist.ts`
│   ├── ytdlp-service/   Python FastAPI + yt-dlp (resolve lagu/video, akun cadangan, plugin token PO versi Rust di plugins/)
│   ├── innertube-service/ resolver Rust kecil (innertube-rs, klien visionos), jalur cepat sebelum yt-dlp bila INNERTUBE_ENABLED=true
│   └── bgutil-rs/       image server token PO versi Rust (pilihan lewat BGUTIL_IMAGE, pengganti bgutil Node)
├── discord-bot/     bot Discord opsional (container sendiri, profile `discord`): putar lagu di voice channel lewat backend sebagai akun biasa; sumber link di src/sources, pemutar+ffmpeg di src/player, kartu & perintah di src/discord
├── vercel/          proyek Vercel terpisah — search/browse/details/similar/trending (stateless, tanpa DB)
│   ├── api/             Vercel Functions (file-based routing)
│   └── lib/              logic YouTube Music, di-port apa adanya dari server/src/youtube/
├── PROGRESS.md      log progres pembangunan aplikasi (baca ini untuk status terkini)
├── Dockerfile       image frontend (build Vite → serve statis via nginx)
├── nginx.conf       nginx: serve static + split proxy (Vercel utk metadata, backend lokal utk sisanya)
├── docker-compose.yml   orkestrasi frontend+backend+postgres buat deploy (GCP e2-micro)
├── server/Dockerfile    image backend (Node saja; yt-dlp ada di ytdlp-service)
├── .env.example     template POSTGRES_PASSWORD (copy ke .env, gitignored)
└── public/icons/    ikon PWA
```

## Menjalankan secara lokal (development)

Proyek ini **hanya dijalankan lewat Docker Compose**, bukan `npm run dev` — backend butuh Postgres + `yt-dlp` yang gak dicoba disediakan lewat dev server terpisah lagi.

```bash
cp .env.example .env    # isi POSTGRES_PASSWORD
docker compose up -d --build
```

- Frontend: `http://localhost:8080` (nginx, serve build statis + proxy `/api/*`)
- Backend langsung: `http://localhost:8787` (dipublish juga ke host — berguna kalau mau expose audio streaming langsung tanpa lewat CDN/proxy di depan, lihat komentar di `docker-compose.yml`)
- Postgres: **tidak** dipublish ke host — hanya bisa diakses `backend` lewat jaringan Docker internal.

Selama development, path pencarian (`/api/search`, `/api/browse`, dst) di `nginx.conf` diarahkan ke Vercel — kalau belum deploy ke Vercel atau lagi kerja offline, ganti sementara ke `proxy_pass http://backend:8787;` (backend masih punya route yang sama sebagai fallback) lalu `docker compose up -d --build` ulang.

Backend image (`node:22-alpine` saja, tanpa Python/yt-dlp/ffmpeg karena backend hanya meneruskan byte, lihat komentar di `server/Dockerfile`). Frontend image (`nginx:alpine` + hasil build statis) ≈69MB. Postgres image (`postgres:16-alpine`) ≈245MB. Semua multi-stage build di mana relevan, jadi devDependencies/toolchain build gak ikut ke image final.

Untuk deploy ke GCP + Vercel beneran, lihat bagian **Deploy** di bawah.

## Skrip

| Perintah | Fungsi |
|---|---|
| `npm run build` | type-check (`tsc -b`) lalu build produksi frontend |
| `npm run lint` | jalankan Oxlint |
| `npm run test` | jalankan test suite (Vitest) |
| `npm --prefix server run build` | type-check backend |
| `npm --prefix vercel run build` (via `npx tsc --noEmit`) | type-check Vercel functions |

## Stack

- **Frontend**: React 19, TypeScript, Vite, Zustand (state), hls.js light (video musik adaptif di Chrome/Android, dimuat hanya saat video dibuka; Safari/iPhone pakai HLS bawaan), Workbox (service worker via `vite-plugin-pwa`, strategi `injectManifest`)
- **Backend (GCP)**: Express, `yt-dlp` (resolusi & proxy audio, cache di Postgres, dibatasi `p-limit` maks 3 proses bersamaan), `postgres` (klien DB, tanpa ORM), `ytmusic-api`/`youtube-sr` (fallback lokal untuk pencarian & metadata)
- **Search/metadata (Vercel)**: Vercel Functions (Node runtime), `ytmusic-api`/`youtube-sr` — stateless, tanpa akses Postgres
- **Database**: Postgres 16 (akun/device, snapshot library, cache resolve audio) — self-hosted di kontainer yang sama dengan backend, tidak pernah diekspos publik
- **Akun**: login wajib (nama pengguna + kata sandi, dibuat admin); sesi = cookie HttpOnly; kata sandi scrypt bawaan Node (lihat `server/src/auth/`, ARCHITECTURE.md §4). Deploy: lihat [DEPLOY.md](./DEPLOY.md)
- **Audio**: dua `<audio>` element paralel; di desktop lewat Web Audio API untuk crossfade, di iOS/Android diputar langsung supaya stabil di background
- **Lirik**: backend mencari di LRCLIB lalu YouTube Music (cache Postgres), parser LRC sendiri

## Deploy

Lihat [PROGRESS.md](./PROGRESS.md) (entri 2026-09-07) untuk alasan arsitektur ini, atau langsung ke panduan langkah-demi-langkah (Vercel + edit VM GCP) yang diberikan di percakapan yang menghasilkan perubahan ini.

## Status pembangunan

Lihat [PROGRESS.md](./PROGRESS.md) untuk log fitur yang sudah selesai, sedang dikerjakan, dan known issues. File itu di-update setiap ada perubahan signifikan pada aplikasi.
