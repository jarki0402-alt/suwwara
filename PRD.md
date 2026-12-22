# PRD.md · Suwwara

> Dokumen ini memetakan fitur yang **sudah ada di kode saat ini** (bukan wishlist), rencana pengembangan, dan keputusan yang sengaja **tidak** diambil. Untuk log historis "kenapa" tiap keputusan diambil, lihat [PROGRESS.md](./PROGRESS.md). Untuk detail teknis alur data, lihat [ARCHITECTURE.md](./ARCHITECTURE.md). Terakhir ditinjau ulang terhadap kode: 2026-11-11.

## Produk dalam satu kalimat

Pemutar musik dan podcast pribadi bebas iklan (PWA, dipasang di HP/tablet/desktop) yang meresolusi audio dari YouTube lewat `yt-dlp` di VM 1GB sendiri, untuk lingkaran tertutup (keluarga/teman, target ~50 orang, akun dibuat admin), gratis 100%, dengan dengar bareng (Jam), pindah perangkat ala Spotify Connect, video musik, dan dua bahasa.

---

## Fitur yang sudah ada

### Playback inti
- Dua elemen `<audio>` bergantian ([src/audio-engine/AudioEngine.ts](./src/audio-engine/AudioEngine.ts)): lagu berikutnya di-preload di elemen cadangan, jadi pergantian lagu nyaris tanpa jeda.
- **Desktop**: dialirkan lewat Web Audio (crossfade 0,35 dtk dan fade saat jeda). **iPhone/iPad dan Android (HP + tablet)**: `<audio>` polos tanpa Web Audio ([platform.ts](./src/audio-engine/platform.ts) `usesPlainMediaElements`), karena WebKit membisukan audio di background dan Chrome Android menangguhkan `AudioContext` saat layar mati. Harganya: potongan langsung tanpa crossfade di perangkat itu.
- Deteksi selesai-lagu dari `currentTime` vs durasi asli metadata (bukan event `'ended'`): WebKit iOS bisa salah hitung durasi file streaming (pernah tepat 2×).
- Watchdog macet di tengah lagu, watchdog "silent playback", batas 3× gagal beruntun supaya tidak menge-skip seluruh antrean saat internet mati.
- Android: pertahanan 5 detik melawan jeda dari sistem saat app ditinggal, tombol Back tidak lagi menutup PWA (yang mematikan musik).
- Fallback ke kualitas rendah saat rebuffer di tengah lagu.

### Kualitas audio & hemat data
- **Normal: AAC 128 kbps (m4a, itag 140)**, kira-kira setara Spotify Free. **Data Saver**: m4a bitrate terendah. Episode podcast selalu bitrate rendah (~49 kbps, ~22MB/jam).
- Pemilihan format di [server/ytdlp-service/main.py](./server/ytdlp-service/main.py) (`format_selector`): m4a dulu, karena klien `visionos` (~1,8 dtk per resolve) hanya memberi m4a, dan m4a aman di semua perangkat termasuk iPhone di background.
- **Simpan lagu di perangkat** (bawaan On) dan **Unduhan** manual, satu wadah "Tersimpan Offline" ([AudioCache.ts](./src/audio-engine/AudioCache.ts)). Salinan lama berisi file video otomatis dibuang ([videoTrack.ts](./src/audio-engine/videoTrack.ts)).

### Antrean (queue)
- Shuffle, repeat (off/all/one), next/previous, drag-to-reorder, menu ⋯ seragam (sukai, putar selanjutnya, tambah ke playlist, hapus).
- Hanya lagu yang sedang main + yang belum diputar yang tampil.
- Auto-extend di background saat antrean mepet ujung, dedup lagu (lock in-flight bersama), cooldown 3 jam berbasis riwayat.

### Now Playing
- Latar immersive dari cover yang diburamkan. Desktop: panel kanan gaya Spotify + layar penuh dengan tab **Lirik · Video · Antrean · Jam**. HP: sheet layar penuh dengan gestur tarik-tutup.
- **Lirik tersinkron** (backend `/api/lyrics/:videoId`: LRCLIB lalu YouTube Music, cache Postgres, koreksi waktu per lagu, klik baris untuk lompat), dibatasi 30fps dan berhenti saat tab tersembunyi. Episode podcast: transkrip.
- **HP: layar lirik penuh ala Spotify**: judul dan artis di tengah atas tanpa cover, lirik memakai seluruh tinggi, seek bar + 3 tombol di bawah.
- Antrean di panel Now Playing ikut berwarna lagu yang diputar.
- Kontrol volume (desktop), kartu "Berikutnya" untuk episode (juga di layar penuh).

### Video musik
- Tombol **Lagu | Video** untuk MV resmi yang sinkron (lanjut di detik yang sama). MV versi beda jadi tombol terpisah **"Tonton MV"** (dari awal, suaranya sendiri).
- Pencocokan MV mengecek judul & channel asli lewat oEmbed YouTube supaya tidak mengambil video lirik dari channel lain ([video.ts](./server/src/youtube/video.ts)).
- Kualitas adaptif ala YouTube (HLS dari byte range file asli, 240p sampai 1080p, tanpa remux), menu Kualitas video, mode teater.
- Bisa dimatikan seluruhnya dengan `VIDEO_ENABLED=false`.

### Podcast
- Tab ke-5: cari channel/episode YouTube, halaman channel (banner utuh, foto, subscriber, Terbaru/Populer/Seri), "Episode baru" dari RSS, Lanjutkan dengar.
- Didengar **sebagai audio saja** (hemat bandwidth), tetap jalan di background. Shorts, live, dan video khusus member disaring.
- Safari/iPhone: episode diputar lewat playlist HLS dari indeks file itu sendiri, mulai ~3 dtk (sebelumnya 15–25 dtk).
- Posisi tersimpan di server dan **lanjut lintas perangkat** (HP ↔ laptop, toast "Lanjut dari ...").
- Judul episode selalu bahasa aslinya (`hl=id`), hanya keterangan kecil (views, "2 hari lalu") yang diterjemahkan saat app berbahasa Inggris. Tanggal dengan nama bulan.
- Nama channel bisa diklik dari mana pun (kartu, baris, antrean, banner Lanjutkan).
- **Jalan terus seperti lagu** (2026-11): episode yang habis lanjut ke antrean podcast, kalau kosong ke bagian berikutnya dari acara yang sama (diputar dari halaman channel/seri), selain itu ke "Berikutnya" YouTube untuk episode itu (horor lanjut horor) ([pickUpNext](./src/podcast/playEpisode.ts)). Dipilih selagi episode berjalan, jadi peralihan tidak menunggu request saat layar mati. Menutup kartu "Berikutnya" = berhenti setelah episode ini; timer tidur punya pilihan **Akhir episode ini**.

### Koleksi & personalisasi
- Lagu Disukai (halaman sendiri ala Liked Songs), playlist, riwayat putar, "baru diputar". Playlist dibuka di atas menu yang sedang aktif.
- **Impor dari Spotify** lewat file Exportify (ZIP/CSV dibaca di browser, dicocokkan ke YT Music di background) ([src/import/](./src/import/)).
- Rekomendasi lokal dari riwayat ([src/recommendation/](./src/recommendation/)), Mix artis/genre, "Dibuat Untukmu": **Temuan Mingguan** dan **Lagi Viral di Indonesia** ([trendingId.ts](./server/src/youtube/trendingId.ts)).
- Halaman Artis & Album ala Spotify (angka pemutaran riil, bio Wikipedia), nama artis bisa diklik di mana-mana.
- **Rekap Suwwara** (2026-12): rekap bulanan pribadi gaya story, lihat "Rencana detail: Rekap Suwwara" ([src/recap/](./src/recap/)).

### Pencarian & jelajah
- Hasil dari backend (`ytmusic-api`/`youtube-sr`), autocomplete, riwayat pencarian client-side, cari artis.
- Grid jelajah genre/mood dengan hasil nyata dari backend, trending global.

### Radio otomatis ("up next radio")
- Klik satu lagu dari mana pun langsung mengisi antrean dengan lagu yang benar-benar mirip (sinyal YT Music, blend 2–3 seed, filter koherensi genre/bahasa).

### Jam · dengar bareng
- Room kode 6 karakter, state in-memory di backend ([roomManager.ts](./server/src/jam/roomManager.ts)), sinkron lewat SSE.
- Kontrol simetris (tidak ada host eksklusif), dedup `advance-on-ended`, toleransi drift ~1,5 dtk.
- Tahan sinyal putus sebentar (maks. 3 stream per perangkat), auto-bubar 5 menit tanpa anggota aktif.

### Akun, Connect & sinkron lintas perangkat
- **Login wajib** (nama pengguna + kata sandi, akun dibuat admin, sesi cookie HttpOnly, pembatas percobaan login [loginLimiter.ts](./server/src/auth/loginLimiter.ts)). Lihat [ARCHITECTURE.md](./ARCHITECTURE.md) §4.
- **Connect ala Spotify**: satu sesi pemutaran per akun. HP, laptop, tablet melihat lagu yang sama, bisa jadi remote penuh, atau melanjutkan di perangkat lain ([src/connect/](./src/connect/)).
- Playlist, lagu disukai, riwayat, dan mix sinkron ke server dengan versi. Data dua perangkat **digabung**, tidak ada yang dibuang ([server/src/library/merge.ts](./server/src/library/merge.ts)).

### Konsol admin
- Berdiri sendiri (admin mengelola, tidak mendengarkan), bahasa Indonesia saja ([src/views/admin/](./src/views/admin/)).
- Kelola akun, laporan pemutaran dari perangkat.
- **Data keluar VM** ([metrics/egress.ts](./server/src/metrics/egress.ts)), menggantikan perkiraan tagihan sejak lepas dari proxy Cloudflare (data keluar langsung dari VM masuk jatah gratis Google 200 GiB/bulan, VM/disk/IP free tier): total dari penghitung kartu jaringan VM (`/sys` host di-mount read-only, `net_hourly` 400 hari, tahan restart backend/reboot VM), dibandingkan jatah gratis (bar persen, perkiraan akhir bulan dari laju 7 hari), rincian lagu/podcast/video/lain-lain (API, file aplikasi, TLS), hari ini vs kemarin, 14 hari, data masuk, peringatan kalau awan oranye Cloudflare terdeteksi (header `CF-Ray`), cek syarat free tier. Bulan dipotong waktu Pacific seperti Google.
- **Pemakaian rinci, angka saja (tanpa judul lagu)**: per jam dan per jenis **lagu / podcast / video** (`usage_hourly`, 90 hari; `usage_daily` 400 hari). Waktu dengar dan lagu dimulai/selesai/di-skip dihitung **HP** ([listeningStats.ts](./src/stats/listeningStats.ts), hanya membaca status pemutar, kirim tiap 5 menit) karena lagu dari simpanan HP tak lewat server; MB dihitung server, termasuk berapa yang dari cache disk. Tampil sebagai grafik per hari, heatmap hari × jam, tabel per pengguna (bisa diurutkan, CSV), halaman **detail per pengguna** (48 jam terakhir, perangkat, laporan masalah), tab **Laporan** bulanan (vs bulan lalu, CSV, cetak/PDF), statistik di tab Podcast.
- **Sistem**: kondisi VM tiap 5 menit tersimpan 14 hari (`system_samples`): RAM, CPU, lama resolve, cache lagu, disk, data keluar/masuk VM; plus isi cache lagu di disk saat ini.
- Data contoh untuk laptop: `scripts/admin-demo-seed.sql` (menolak jalan tanpa `-v i_am_local=1`) dan `scripts/admin-demo-clear.sql`.

### Tampilan
- 6 palet + **Bara** (bawaan), terang/gelap/sistem, font Figtree. **Liquid Glass** opsional (bawaan Mati).
- **Halaman berwarna dari gambarnya** ala Apple Music: artis, album, playlist, mix, Lagu Disukai, channel podcast ([useImageTint.ts](./src/hooks/useImageTint.ts)). Dihitung di perangkat dari salinan 64px di kanvas 24×24, tanpa kerja server, teks putih tetap kontras ≥ ~5:1. Hero dan banner dari tepi ke tepi, tombol dan search box kaca.
- Desktop menyesuaikan lebar layar: di jendela sempit dan browser TV (sering 960 px di layar 1080p) kolom bar pemutar dan bar atas menyempit, bukan terpotong; di layar lebar ukurannya tetap.
- Desktop: scrollbar panel melayang di atas halaman ([PanelScrollbar.tsx](./src/app-shell/PanelScrollbar.tsx)) supaya warna dan banner sampai ke tepi, sidebar bisa diciutkan jadi ikon, layar penuh sungguhan, pintasan keyboard, bar atas Beranda simetris.
- Notifikasi gaya Dynamic Island (HP: turun dari bawah status bar; desktop: pojok kanan atas), strip status internet di tepi bawah.
- **iPhone (PWA terpasang)**: pita polos setinggi status bar berwarna halaman, jadi blur status bar iOS 26 tidak lagi mengaburkan konten. Sudah dicek di iPhone asli (2026-11-11).

### Bahasa
- Indonesia + Inggris, sistem sendiri tanpa library ([src/i18n/i18n.ts](./src/i18n/i18n.ts)): teks Indonesia sebagai kunci, kamus Inggris jadi chunk terpisah yang hanya diunduh pengguna bahasa Inggris. Dijaga test (tak ada teks JSX mentah, tak ada kunci tanpa Inggris).
- Tanpa em dash di teks aplikasi, dijaga test ([tests/text/noEmDash.test.ts](./tests/text/noEmDash.test.ts)).

### PWA
- **PWA saja, tanpa pembungkus native** (Capacitor/iOS dicabut 2026-09-20). Halaman publik `/install` dengan panduan per perangkat/browser.
- Service worker Workbox (`injectManifest`). Audio **sengaja tidak** di-cache Service Worker.
- Pembaruan: dicek saat app dibuka lagi dan tiap jam. Dipasang otomatis kalau tidak ada yang diputar (saat mulai, atau setelah ditinggal 30+ menit), kalau tidak muncul notifikasi "Update". Manual: Pengaturan → Cek pembaruan.

### Media Session API
- Metadata & kontrol layar kunci/notifikasi (play/pause/next/prev/seek), status tidak berkedip saat ganti lagu.
- Elemen `<audio>` di-"prime" di awal supaya next/prev dari layar kunci bisa memicu `.play()` (batasan iOS).

### Backend & infrastruktur
- Audio proxy dengan Range request penuh lewat *chunk-stitching* 256KB, `chunkCache` ber-batas (40MB) ([audio.ts](./server/src/routes/audio.ts)).
- Resolusi audio di-cache di Postgres, cache file audio di disk (maks. `AUDIO_CACHE_MAX_MB`, bawaan 6GB, LRU) ([diskCache.ts](./server/src/youtube/diskCache.ts)), pemanas resolve untuk lagu yang sering diputar.
- `yt-dlp` sebagai microservice Python (FastAPI) yang selalu hidup, klien `visionos` → `web` → `android/ios`, `PriorityLimiter(1)` dengan lane high/low, timeout 25 dtk.
- `bgutil-provider` (headless Chrome, token PO) dikunci versi sama dengan plugin pip.
- **Penolakan YouTube dibedakan dan diingat** ([refusals.ts](./server/src/youtube/refusals.ts)): `gone` (privat/dihapus/khusus member, 24 jam), `account` (batas usia/wajib masuk, 1 jam), `limited` ("not a bot", 2 menit). Selama diingat, permintaan lagu itu dijawab langsung (410 / 503) tanpa antre yt-dlp dan tanpa ke YouTube; tidak dihitung sebagai kerusakan oleh pemutus sirkuit. Pemutar menanyakan alasannya (`/api/audio/:id/playability`): lagu yang tak bisa diputar langsung dilewati tanpa "Coba lagi" dan tanpa percobaan ulang di background.
- **Akun YouTube cadangan (opsional)**: cookies akun khusus di `youtube-account/cookies.txt` (gitignored, mount read-only). Jalurnya dipilih otomatis per request: tanpa akun dulu; video yang baru ditolak tanpa akun → akun dulu 6 jam (batas usia 7 hari); "not a bot" di 3 video berbeda dalam 10 menit → semua lewat akun dulu sampai satu resolve tanpa akun berhasil lagi (uji coba tiap 5 menit). Maks. 200 resolve/jam lewat akun; warmer tidak pernah memakainya; akun yang ditolak diistirahatkan 10 menit dan admin memberi peringatan. Lihat [DEPLOY.md](./DEPLOY.md) §15.
- 5 service Docker Compose (`frontend`, `backend`, `ytdlp-service`, `bgutil-provider`, `postgres`), log Docker dibatasi 10MB × 3 per service.
- HTTPS + domain lewat **Cloudflare Tunnel** (koneksi keluar saja, port aplikasi tidak dibuka ke internet). Lihat [DEPLOY.md](./DEPLOY.md).

---

## Enhancement Plan (rencana pengembangan)

Urutan bukan prioritas mutlak, silakan didiskusikan ulang sesuai kebutuhan riil.

### Sudah selesai (dari rencana lama)
- ~~Timeout eksplisit `fetch()` ke `ytdlp-service`~~ + antrean prioritas high/low (2026-09-19).
- ~~Monitoring RAM sederhana~~ → tab Sistem di konsol admin.
- ~~Merge library, bukan cuma hydrate kalau kosong~~ → sinkron berversi + merge di server.
- ~~Log rotation~~ → `max-size: 10m`, `max-file: 3` di semua service.
- ~~HTTPS + domain~~ → Cloudflare Tunnel.
- ~~`fullBufferCache` tanpa hard cap~~ → `MAX_FULL_BUFFER_CACHE_ENTRIES = 20`.

### Masih terbuka, kecil
1. **Hapus baris kedaluwarsa di `audio_cache`**. Saat ini hanya difilter saat dibaca (`expires_at > now()`) dan dihapus per video saat link mati. Lagu yang lama tak diputar meninggalkan satu baris kecil selamanya. Tumbuh sangat pelan untuk ~50 orang (perkiraan beberapa MB per tahun), tidak mendesak. Usulan: hapus yang sudah mati > 7 hari, menumpang di timer yang sudah ada, tanpa proses baru.
2. **Rate limit di pencarian dan `/api/audio`**. Sekarang hanya login, Connect, dan laporan diagnostik yang dibatasi. Risiko kecil selama pengguna hanya orang yang dikenal (login wajib). Baru perlu kalau Suwwara dibuka lebih luas.
3. **Test coverage AudioEngine, Media Session, komponen player**. Sudah ada test untuk platform, bitrate resolver, cache policy, video track, Connect, Jam guards, antrean, rekomendasi, lirik, podcast, dan server; yang belum adalah mesin audionya sendiri (paling cocok dites di perangkat asli).
4. **Dedup toast error dobel** saat loading awal (`AudioEngine` dan `usePlaybackController` bisa sama-sama menulis error untuk kegagalan yang sama). Perlu dicek ulang apakah masih terjadi.

### Nice-to-have / masih didiskusikan
5. **Prefetch untuk hasil pencarian yang baru terlihat**: mempercepat klik dari pencarian, tapi menambah beban `yt-dlp` untuk lagu yang belum tentu diputar.
6. **Evaluasi ulang `bgutil-provider`** kalau tekanan RAM makin terasa: komponen terberat di stack. Kalau BotGuard makin ketat, pertimbangkan provider yang lebih ringan atau VM terpisah.

### Direncanakan, belum dikerjakan
7. **Bot Discord Suwwara** (dibahas dan dibangun 2026-12-01, menunggu uji dengan Discord asli): putar lagu di voice channel Discord dari link apa pun (YouTube, Spotify, Apple Music, Deezer, SoundCloud, dll.) atau judul, dengan `/mulai` `/ganti` `/diem` `/bebas`. Publik dengan persetujuan server di konsol admin, plus tab monitor bot. Rencana lengkap di [Rencana detail: Bot Discord](#rencana-detail-bot-discord).

---

## Rencana detail: Bot Discord

> Status (2026-12-01): **kode ada di [discord-bot/](./discord-bot/)**, 93 test lulus, image Docker terbangun (ffmpeg + libopus, DAVE), belum dites dengan Discord asli. Jalan di profile compose `discord`, jadi `docker compose up -d` biasa tidak menyalakannya. Langkah pasang: [DEPLOY.md](./DEPLOY.md) §16. Ubah bagian ini kalau keputusan berubah, jangan buat dokumen baru.
>
> Penyesuaian saat dibangun: link SoundCloud set (playlist) belum didukung (pesan jelas); Tidal/Amazon/dll. lewat Odesli hanya lagu tunggal; playlist Apple Music dibaca dari data halaman (upaya terbaik); teks di channel `#lagu` selalu diperlakukan seperti `/mulai`; statistik 24 jam di `/status` di memori (hilang saat bot restart).

### Tujuan & batasan yang disepakati
- Dengar bareng di voice channel Discord (sambil ngobrol/main game), pelengkap PWA, bukan pengganti. Untuk kualitas terbaik tetap PWA; untuk dengar bareng dengan kualitas penuh di aplikasi Suwwara sendiri tetap ada Jam.
- **Publik dengan persetujuan, tidak komersial** (diputuskan 2026-12-01): "Public Bot" dinyalakan supaya teman bisa mengundang bot ke server mereka sendiri, tapi bot **hanya bekerja di server yang disetujui pemilik di konsol admin**. Server baru berstatus "menunggu": bot menyapa "Menunggu persetujuan pemilik Suwwara", tidak memutar apa pun, dan keluar sendiri setelah 24 jam bila tidak disetujui. Ditolak = bot keluar dan langsung keluar lagi kalau diundang ulang. Tidak didaftarkan ke direktori bot (top.gg, dll.), link undangan hanya dibagikan ke orang yang dikenal, maks. 20 server disetujui (jauh di bawah 100, batas wajib verifikasi Discord). Konteks risiko: Groovy dan Rythm (bot musik YouTube terbesar) ditutup 2021 setelah surat dari Google/YouTube, jadi gerbang persetujuan inilah yang menjaga bot tetap di profil "lingkaran tertutup, gratis" seperti Suwwara.
- **Kode pemutar HP/desktop (`src/` di luar admin) dan kode backend yang ada tidak disentuh.** Pemutaran memakai backend sebagai pengguna biasa (akun `bot`). Dengan monitor pilihan B (di Discord, usulan), satu-satunya perubahan di luar folder bot adalah blok service + jaringan di `docker-compose.yml`, dokumentasi, dan cakupan test em dash. Pilihan A (tab admin) menambah route, tabel, tab admin, dan blokir nginx (lihat [Monitor bot](#monitor-bot)).
- Teks bot berbahasa Indonesia saja (seperti konsol admin), tanpa em dash (aturan #11).

### Kualitas audio
- Discord memakai Opus 48kHz. Bitrate dibatasi setelan voice channel: bawaan **64 kbps**, bisa dinaikkan ke **96 kbps tanpa boost** (Edit Channel → Bitrate), 128/256/384 butuh Boost Level 1/2/3.
- Sumber tetap AAC 128 (itag 140, klien `visionos`), di-encode ke Opus **sekali** oleh ffmpeg, mode `audio` (bukan `voip`), bitrate mengikuti channel (dibaca otomatis). Tanpa olah volume di bot: pendengar memakai User Volume Discord, supaya tidak ada decode/encode tambahan.
- Perkiraan: 96 kbps hampir tak bisa dibedakan dari PWA kecuali dengan headphone bagus; 64 kbps tetap penuh (fullband sampai ~20 kHz, lebih baik dari Hemat Data Suwwara ~48 kbps), jauh dari "suara telepon". Bot yang terdengar seperti telepon biasanya karena encoder mode `voip`, encode berulang, sumber yang sudah jelek, atau packet loss karena kelebihan beban.
- Opus asli YouTube (itag 251, bisa diteruskan tanpa encode ulang) **tidak** dipakai: hanya lewat `web_music` (~3 dtk per resolve, ~300MB untuk JS challenge). Sama dengan keputusan "Audio Opus" di tabel di bawah.

### Perintah

| Perintah | Fungsi |
|---|---|
| `/mulai <link atau judul>` | Masuk ke voice channel pemanggil lalu langsung memutar; kalau sedang memutar, masuk antrean |
| `/ganti` | Lagu berikutnya |
| `/ganti <judul atau link>` | Langsung putar itu, menyerobot antrean |
| `/diem` | Berhenti, antrean dikosongkan, keluar dari voice |
| `/bebas` | Saklar autoplay senada (lihat di bawah); bot menyebut status nyala/mati |
| `/antrean` | Daftar lagu berikutnya |
| `/lagu` | Lagu yang sedang diputar, dengan tombol Jeda, Lewati, Berhenti, Bebas, Lirik |
| `/lirik` | Sama dengan tombol Lirik: lirik berjalan lagu yang sedang diputar, hanya terlihat oleh yang meminta (lihat Tampilan) |

### Tampilan di chat
Desain: kanvas [Kartu Bot Suwwara](https://claude.ai/artifact/7zth9zkSE5L9dVYPnpwhsp) (4 kartu: sedang diputar, playlist ditambahkan, antrean, khusus pemilik). Angka dan lagu di sana contoh.

**Tanpa emoji di tampilan bot** (kartu, tombol, status): emoji hanya untuk obrolan orang di chat. Tombol memakai label teks, ditambah ikon garis monokrom yang diunggah sebagai *application emoji* milik bot (Discord hanya mengizinkan gambar kecil di tombol lewat emoji kustom; tanpa itu, tombol cukup teks). Warna tombol: abu-abu biasa, hijau untuk Setujui, merah untuk aksi yang menghentikan/menghapus.

Kartu (embed) Discord, bukan teks polos. Semua gambar adalah sampul asli dari sumbernya (YouTube, Spotify, Apple Music, Deezer); **tidak** membuat gambar sendiri (kolase sampul butuh `sharp`/`canvas`, library native yang berat di RAM).

- **Kartu "Sedang diputar"**: sampul besar, judul (tertaut ke YouTube), artis, durasi, "Diminta oleh @nama" (tanpa ping), asal link ("dari Spotify"), lagu berikutnya, tombol Jeda/Lanjut, Lewati, Berhenti, Bebas (menyala oranye saat aktif), Lirik. Waktu selesai memakai timestamp Discord `<t:…:R>` ("selesai 2 menit lagi") yang diperbarui sendiri oleh aplikasi Discord, jadi kartu tidak perlu diedit tiap detik (Discord membatasi edit pesan). Setiap lagu dapat kartunya (riwayat tetap ada), tapi hanya lagu yang dimulai seseorang (dari diam, atau `/ganti`) yang memberi notifikasi; antrean yang jalan sendiri, Lewati, dan `/bebas` dikirim silent (lonceng zZ), jadi sesi panjang tidak memberi notifikasi per lagu. Saat lagu ganti, tombol di kartu lama dicabut supaya chat tidak penuh tombol mati.
- **Kartu "Playlist ditambahkan"**: sampul playlist, nama, pembuat, "87 lagu · 5 jam 12 menit", 5 lagu pertama, "Cocok di YouTube Music: Mencocokkan 40 dari 87" yang diperbarui **sekali** saat selesai menjadi "85 dari 87" plus daftar lagu yang dilewati, tombol Lihat antrean dan Batalkan playlist (menghapus lagu-lagu playlist itu dari antrean, untuk salah tempel).
- **Lirik berjalan** (tombol Lirik / `/lirik`): balasan *ephemeral* (hanya terlihat oleh yang menekan, chat tidak penuh) berisi jendela 5 baris: 2 baris sebelumnya kecil (`-#`), baris yang sedang dinyanyikan **tebal**, 2 baris berikutnya biasa. Pesan itu diedit setiap ganti baris memakai waktu dari `/api/lyrics/:videoId` yang sudah ada (LRCLIB/YT Music, sudah dengan koreksi waktu per lagu). Posisi lagu diketahui pasti karena bot sendiri yang mengirim audio. Batasan dan penjaganya: ini "karaoke kasar", bukan semulus Suwwara (tidak ada animasi gulir, telat ~0,3–1 dtk karena jeda jaringan Discord); edit dikumpulkan maks. ~1 per 1,5 dtk per pesan supaya tidak kena batas edit Discord (baris rap yang cepat bisa terlompati); token interaksi ephemeral hanya bisa diedit 15 menit, cukup untuk satu lagu, lagu berikutnya otomatis memakai pesan baru selama penonton masih mengikuti; maks. 5 penonton lirik berjalan per server; berhenti sendiri saat bot berhenti atau penonton menekan Tutup. Lagu tanpa lirik bersinkron: lirik penuh statis, dipecah per halaman (batas 4096 karakter per kartu). Lagu tanpa lirik: "Lirik belum tersedia untuk lagu ini".
- **Lirik semulus Suwwara di dalam Discord** hanya mungkin lewat Discord Activity (aplikasi web di dalam voice channel). Itu proyek terpisah yang jauh lebih besar (SDK sendiri, OAuth, URL publik), jadi bukan bagian rencana ini; dicatat sebagai kemungkinan di masa depan.
- **`/antrean`**: 10 lagu per halaman, tombol Sebelumnya / Berikutnya, total durasi, siapa yang meminta tiap lagu; lagu tambahan `/bebas` diberi label "bebas" dan patokannya disebut di kaki kartu.
- **Khusus pemilik**: DM persetujuan (kuning = menunggu, hijau = disetujui, merah = ditolak) dan `/status` yang hanya terlihat oleh pemilik, dengan pilihan server + tombol Hentikan pemutaran / Keluarkan bot.
- **Warna kartu** per sumber (hijau Spotify, merah YouTube, dst.), bukan warna dari sampul (perlu decode gambar).
- **Keamanan teks**: judul dan nama dari luar di-escape markdown-nya, supaya judul seperti `[klik](https://…)` tidak bisa menyamar jadi link palsu di kartu.

- Opsional: **channel khusus** (mis. `#lagu`): link/judul yang ditempel di sana langsung masuk antrean tanpa perintah. Butuh Message Content Intent. Pesan dari bot lain diabaikan.
- `/ganti`, `/diem`, dan tombol hanya untuk orang yang berada **di voice channel yang sama** dengan bot.
- Bot keluar sendiri setelah voice channel kosong 3 menit, atau 3 menit tanpa lagu yang diputar, dengan satu pesan silent yang menyebut alasannya.

### Sumber link
Prinsip: YouTube/YT Music diputar langsung. Sumber lain hanya dibaca metadatanya (judul, artis, durasi), lalu dicocokkan ke lagu YT Music. Audio Spotify/Apple Music/Deezer/Tidal ber-DRM dan tidak pernah diambil.

| Sumber | Lagu | Album | Playlist | Artis | Cara baca metadata |
|---|---|---|---|---|---|
| YouTube / YT Music | ✅ | ✅ | ✅ | ✅ | Langsung. Mix/Radio diambil 50 lagu pertama |
| Spotify | ✅ | ✅ | ⚠️ | ✅ | Halaman embed `open.spotify.com/embed/...`, **tanpa** Web API (aplikasi baru wajib pemilik Premium, lihat tabel di bawah). Perlu diverifikasi berapa lagu yang dimuat halaman embed playlist panjang dan apakah playlist editorial Spotify ikut terbaca |
| Apple Music | ✅ | ✅ | ⚠️ | ✅ | iTunes Lookup API (publik, tanpa kunci) untuk lagu/album/artis; playlist dari data halaman web, upaya terbaik |
| Deezer | ✅ | ✅ | ✅ | ✅ | API publik `api.deezer.com`, tanpa kunci |
| SoundCloud | ✅ | | ⚠️ | | oEmbed/halaman publik lalu dicocokkan ke YT Music; remix yang hanya ada di SoundCloud tidak ketemu |
| Tidal, Amazon Music, lainnya | ✅ | ⚠️ | ❌ | | Odesli/song.link API (gratis, ~10 permintaan/menit), lagu tunggal |
| Judul/artis biasa | ✅ | | | ✅ | `/api/search` (bagian lagu YT Music, jadi audio resmi, bukan MV) |

✅ bisa · ⚠️ upaya terbaik · ❌ tidak

- **Pencocokan** memakai ulang [spotifyMatch.ts](./server/src/importer/spotifyMatch.ts) (fungsi murni, tanpa network): judul + artis + durasi, terukur 92/94 benar. YT Music **tidak** punya pencarian ISRC publik, jadi ISRC dari Spotify/Apple/Deezer tidak bisa dipakai untuk mencari langsung. File itu diimpor langsung dari build bot (build context = root repo), bukan disalin dan bukan lewat endpoint baru.
- Cocok yang meragukan dilewati dan dilaporkan ("Tidak ditemukan, dilewati: ..."), tidak memutar lagu yang salah.
- Batas: 100 lagu per playlist/album, 300 lagu per antrean server. Playlist hanya dicatat; tiap lagu di-resolve tepat sebelum diputar (antrean resolve hanya 1 jalur, aturan #3).

### `/bebas` (autoplay senada)
- Antrean tinggal < 2 lagu → tambah dari `/api/similar/:videoId` (sinyal "up next radio" YT Music yang sudah dipakai PWA).
- **Patokan = 3 lagu terakhir yang diminta manusia**, bukan lagu pilihan autoplay. Tanpa ini genre melantur bertahap (dangdut → koplo → pop Jawa → pop → ...). Patokan direset setiap ada `/mulai` atau `/ganti <judul>`.
- Saring: sudah diputar di server itu dalam 3 jam terakhir (meniru cooldown PWA), sudah ada di antrean, versi lain dari judul yang sama, melebihi batas durasi.

### Arsitektur

```
Discord (slash command / channel #lagu)
  │  WebSocket keluar ke gateway Discord, bot tidak membuka port
  ▼
discord-bot (container baru, Node + ffmpeg)
  ├─ sumber link → metadata → cocokkan ke videoId YT Music
  ├─ GET /api/audio/:videoId (lagu diputar: high) · /api/audio/:videoId/resolve?priority=low (lagu berikutnya)
  ├─ ffmpeg: pipe:0 (AAC) → Opus 48kHz, -application audio, bitrate channel → @discordjs/voice
  ▼
backend Suwwara (TIDAK DIUBAH): cache disk 6GB → yt-dlp → YouTube
```

- Login sebagai akun `bot` lewat alur sesi biasa (cookie sesi + `Authorization: Bearer <deviceId>` milik bot sendiri, lihat [deviceAuth.ts](./server/src/auth/deviceAuth.ts)). Login ulang otomatis saat 401.
- Audio backend → bot lewat jaringan Docker internal, jadi tidak dihitung "data keluar" VM. Yang keluar hanya aliran ke Discord: satu aliran per server, tidak bergantung jumlah pendengar (~30MB/jam di 64 kbps, ~45MB/jam di 96 kbps).
- Bot tidak memakai Connect/`playback_sessions`, jadi tidak mengganggu sesi akun mana pun. Pemakaiannya tampil di statistik admin sebagai akun `bot`.
- **Tidak pakai Lavalink/LavaSrc** (yang umum dipakai bot lain): Java ~300–500MB RAM, terlalu besar untuk VM ini.
- Pilihan A saja: bot mengirim status ke backend tiap 15 dtk dan menerima daftar server yang disetujui serta perintah admin di balasannya. Bot tetap tidak membuka port.

### Monitor bot
Isi monitor sama untuk kedua pilihan; yang berbeda tempatnya.

| | **A · Tab di konsol admin Suwwara** | **B · Di Discord, khusus pemilik (usulan)** |
|---|---|---|
| Tempat | Tab Bot Discord di konsol admin web | DM ke pemilik + `/status` yang hanya bisa dipakai dan dilihat pemilik (ephemeral) |
| Persetujuan server | Tombol di tab admin | DM ke pemilik saat bot diundang: nama, ikon, anggota, pemilik server, tombol **Setujui** / **Tolak**. Bisa dari HP |
| Data persetujuan & statistik | Tabel `discord_guilds` di Postgres | File JSON kecil di volume bot `discord-bot-data` (ditulis atomik temp+rename, dibatasi: 20 disetujui + 200 ditolak terakhir, statistik 7 hari) |
| Perubahan di Suwwara | Route backend, tabel, tab admin, blokir nginx. Admin di-lazy-load ([App.tsx](./src/App.tsx)) jadi tidak dimuat pengguna biasa, tapi build frontend baru tetap memicu pembaruan otomatis di semua perangkat | **Tidak ada** |
| Kekurangan | Menyentuh backend & frontend | Tidak ada di web admin; riwayat terbatas 7 hari |

Usulan **B**, sesuai prinsip "yang sudah optimal dibiarkan". A bisa ditambahkan belakangan tanpa membuang B.

**Yang terlihat**
- Status bot: online/mati (mati = tidak ada laporan > 60 dtk, admin memberi peringatan), lama hidup, RAM container, latensi ke Discord.
- Ringkasan: jumlah server disetujui / menunggu / ditolak, sedang memutar X dari maks. 3, total pendengar saat ini.
- Per server: nama dan ikon, jumlah anggota, pemilik server, status, tanggal bot masuk, **sedang memutar** (voice channel, lagu, jumlah pendengar, sejak kapan), panjang antrean, `/bebas` nyala/mati, bitrate channel, jumlah lagu dan jam putar 24 jam / 7 hari.
- Kesehatan: resolve oleh bot per jam, lagu tidak ditemukan per sumber (Spotify, Apple Music, ...), 20 error terakhir.

**Aksi**: setujui / tolak server, keluarkan bot dari server, hentikan pemutaran di server tertentu.

**Mekanisme pilihan B**: `BOT_OWNER_ID` (ID akun Discord pemilik) di `.env`; perintah pemilik ditolak untuk orang lain ("Perintah ini khusus pemilik") dan balasannya ephemeral; aksi lewat tombol di DM/`/status`, berlaku langsung.

**Mekanisme pilihan A**
- Bot → `POST /api/internal/bot/status` tiap 15 dtk, berisi daftar server dan keadaan pemutaran. Balasannya: daftar server yang disetujui/ditolak + antrean aksi admin. Bot tidak membuka port, jadi aksi admin dijalankan paling lambat 15 dtk kemudian.
- Backend: tabel `discord_guilds` (id, nama, status, masuk, diputuskan, penghitung putar) sebagai sumber kebenaran persetujuan; keadaan "sedang memutar" hanya di memori dengan batas jumlah server (aturan #1). Konsol admin membaca lewat `GET /api/admin/bot` di balik login admin yang sudah ada.
- Keamanan route internal: wajib header `BOT_INTERNAL_TOKEN` (rahasia bersama di `.env`, dibandingkan timing-safe) **dan** `/api/internal/` diblokir di `nginx.conf`, jadi hanya terjangkau dari jaringan Docker. Token tetap wajib karena port 8787 backend juga dipublish ke host.
- Backend mati: bot memakai daftar persetujuan terakhir yang diketahui dan menolak server baru sampai backend kembali.

Struktur folder:
```
discord-bot/
├── Dockerfile, package.json, package-lock.json, tsconfig.json
├── src/
│   ├── index.ts            boot, daftar putih server, shutdown rapi
│   ├── config.ts           validasi env, gagal cepat kalau ada yang kosong
│   ├── commands/           mulai, ganti, diem, bebas, antrean, lagu, lirik, register
│   ├── player/             GuildPlayer (antrean + voice per server), audioPipe (backend → ffmpeg → Opus), batas server aktif
│   ├── suwwara/client.ts   login, cookie, deviceId, fetch ber-timeout
│   ├── sources/            detect, youtube, spotify, appleMusic, deezer, soundcloud, odesli, search, match
│   ├── security/           urlGuard, rateLimit, safeReply
│   └── autoplay/bebas.ts
└── tests/                  urlGuard, detect, match, rateLimit, batas antrean, patokan /bebas
```

Blok compose yang direncanakan:
```yaml
discord-bot:
  build: { context: ., dockerfile: discord-bot/Dockerfile }
  restart: unless-stopped
  depends_on: [backend]
  networks: [bot]          # backend ikut jaringan ini; postgres tidak
  mem_limit: 256m
  pids_limit: 64
  read_only: true
  tmpfs: [/tmp]
  cap_drop: [ALL]
  security_opt: ["no-new-privileges:true"]
  logging: { options: { max-size: 10m, max-file: "3" } }
```
`backend` perlu `networks: [default, bot]`, sehingga di-recreate **sekali** saat deploy pertama (putus beberapa detik). Kode backend tidak berubah.

### Keamanan
Gerbang persetujuan mengurangi paparan tapi tidak otomatis aman. Tiga pintu masuk: **token bot**, **input dari orang di server** (termasuk akun anggota yang dibajak dan bot lain), dan **route internal status bot** di backend.

| Ancaman | Penjaga |
|---|---|
| Diserang dari internet | Tidak ada port yang dibuka; bot hanya koneksi keluar ke Discord |
| Token bocor | Hanya di `.env` (gitignored), tidak pernah di-log. Bocor → Reset Token di Developer Portal, token lama langsung mati |
| Bot diundang ke server asing | Gerbang persetujuan: server baru "menunggu" dan tidak bisa memutar; tidak disetujui 24 jam = ditinggalkan; ditolak = langsung ditinggalkan setiap kali diundang ulang; maks. 20 server disetujui |
| Route status bot dipalsukan dari internet | `BOT_INTERNAL_TOKEN` + `/api/internal/` diblokir di nginx; isi laporan divalidasi dan dibatasi ukurannya |
| Izin berlebihan | Hanya View Channel, Send Messages, Embed Links, Connect, Speak. Tanpa Administrator/kick/ban/hapus pesan |
| **SSRF** (link diarahkan ke `http://postgres:5432`, admin backend, metadata GCP `169.254.169.254`) | Daftar putih domain musik; hanya `https`; redirect link pendek (spotify.link, deezer.page.link, on.soundcloud.com) diikuti manual dan tiap lompatan dicek ulang; link lain ditolak. Tidak ada fitur "putar URL bebas"/radio stream |
| ffmpeg disuruh membaca file lokal/URL | ffmpeg hanya menerima `pipe:0` dengan `-protocol_whitelist pipe` |
| Injeksi perintah | Proses di-spawn dengan daftar argumen, tanpa shell |
| Ping massal lewat judul/nama playlist (`@everyone`) | `allowedMentions: { parse: [] }` di semua balasan |
| Spam/iseng | 5 perintah per 10 dtk per orang, durasi lagu maks. 15 menit, batas playlist/antrean di atas, maks. 3 server memutar bersamaan |
| Bot dibobol | Akun `bot` pengguna biasa (bukan admin); jaringan Docker sendiri tanpa akses Postgres; container non-root, read-only, tanpa capability |
| Hang / respons raksasa | Timeout di setiap `fetch()` keluar (aturan #8) dan batas ukuran respons metadata |
| Supply chain | Dependency seminimal mungkin, versi dikunci di `package-lock.json`, `npm audit` sebelum deploy |

### Dampak ke VM 1GB

| | Perkiraan |
|---|---|
| RAM proses bot | ~80–120MB, dipagari `mem_limit` 256MB (yang mati bot, bukan Suwwara) |
| RAM per server yang sedang memutar | +~20–30MB (ffmpeg) |
| CPU | Encode Opus audio: beberapa persen satu vCPU per aliran |
| Antrean resolve | Lagu yang diminta = high, lagu berikutnya = low. Lagu yang sudah ada di cache disk tidak perlu resolve |
| Akun YouTube cadangan | Resolve bot ikut memakai kuota 200/jam bila jalur akun aktif |
| Risiko yang tidak bisa dipagari | Lebih banyak resolve dari IP VM sedikit menaikkan risiko YouTube membatasi IP, yang berdampak ke semua pengguna. Kecil selama jumlah server dijaga gerbang persetujuan |

ffmpeg di container bot adalah pengecualian sadar dari aturan #7: aturan itu untuk image backend. Satu proses ffmpeg per server yang sedang memutar, dimatikan saat lagu ganti/berhenti, dibatasi `pids_limit`.

### Tahap pengerjaan
Perkiraan 3–4 sesi kerja. Link undangan baru dibagikan ke teman setelah Tahap 6.

**Tahap 0 · Verifikasi sebelum menulis kode**
- Alur login non-browser (cookie sesi + deviceId) jalan; apakah akun baru dipaksa ganti sandi saat pertama masuk.
- Satu akun boleh mengalirkan beberapa lagu bersamaan (3 server) tanpa batas per akun.
- Endpoint backend untuk isi playlist/album YouTube (`browse`/`details`). Kalau tidak ada, bot memakai library `ytmusic-api` yang sama dengan backend.
- Isi halaman embed Spotify untuk playlist panjang dan playlist editorial.
- Versi `@discordjs/voice` yang mendukung enkripsi voice DAVE yang kini diwajibkan Discord.

**Tahap 1 · Kerangka & keamanan**: folder `discord-bot/`, Dockerfile (node:22-alpine + ffmpeg, user non-root), blok compose + jaringan `bot`, `config.ts`, login akun bot, gerbang server (sementara dari `DISCORD_BOOTSTRAP_GUILDS`, pindah ke admin di Tahap 5), `urlGuard`, `rateLimit`, `safeReply`, registrasi slash command, test keamanan. Selesai bila: bot online di server uji, tidak memutar di server yang belum disetujui, semua test lulus.

**Tahap 2 · Pemutaran inti**: `GuildPlayer`, `audioPipe`, `/mulai` `/ganti` `/diem` `/antrean` `/lagu` + tombol, YouTube + pencarian judul, bitrate ikut channel, keluar otomatis, batas 3 server aktif. Selesai bila: lagu diputar jernih di 64 dan 96 kbps, ganti lagu mulus, RAM sesuai perkiraan.

**Tahap 3 · Semua sumber link**: Spotify (embed), Apple Music (iTunes Lookup), Deezer, SoundCloud, Odesli, pencocokan lewat `spotifyMatch.ts`, laporan lagu tak ditemukan. Selesai bila: tiap sumber di tabel diuji dengan link asli (lagu, album, playlist, artis, link pendek).

**Tahap 4 · `/bebas`, channel `#lagu`, `/lirik`**. Selesai bila: autoplay 30+ lagu tetap senada dengan patokan.

**Tahap 5 · Monitor & persetujuan server**. Pilihan B: DM persetujuan dengan tombol, `/status` khusus pemilik, file JSON di volume bot. Pilihan A: tabel `discord_guilds`, `POST /api/internal/bot/status`, `GET /api/admin/bot` + aksi, blokir `/api/internal/` di `nginx.conf`, tab Bot Discord (dites lewat `npm --prefix server run build`, `npm run build`, `npm run test`, lalu Docker). Selesai bila: server baru "menunggu" dan pemilik diberi tahu, setuju/tolak/keluarkan/hentikan berjalan, data persetujuan bertahan setelah container di-restart, orang selain pemilik tidak bisa memakai perintah pemilik.

**Tahap 6 · Uji & deploy**: server Discord uji (bukan server utama), banding langsung dengan Jockie di channel yang sama, uji di VM sambil memantau tab Sistem dan tab Bot Discord, baru link undangan dibagikan ke teman.

**Tahap 7 · Dokumentasi**: PROGRESS.md, README.md (struktur + service ke-6), DEPLOY.md (langkah Developer Portal + `.env` + deploy), CLAUDE.md (tabel env, jumlah service), ARCHITECTURE.md (alur status bot), `.env.example`, cakupan [noEmDash.test.ts](./tests/text/noEmDash.test.ts) diperluas ke `discord-bot/src`.

### Yang disiapkan pemilik (tidak bisa dikerjakan dari kode)
1. **Discord Developer Portal**: New Application "Suwwara" → tab Bot: Reset Token dan salin, **Public Bot nyala**, nyalakan Message Content Intent (hanya kalau pakai channel `#lagu`) → tab OAuth2: link undangan dengan scope `bot` + `applications.commands` dan izin minimal di atas → buka link, pilih server (perlu izin Manage Server di server itu).
2. **Server teman**: teman membuka link undangan yang sama untuk server mereka sendiri, lalu pemilik menyetujuinya di tab Bot Discord. Tidak ada kunci Spotify/Spotify for Developers yang dibutuhkan (Spotify dibaca dari halaman embed).
3. **Konsol admin Suwwara**: buat akun `bot`.
4. **`.env` di VM**: `DISCORD_TOKEN`, `DISCORD_APP_ID`, `DISCORD_BOOTSTRAP_GUILDS` (server pemilik, otomatis disetujui), `BOT_OWNER_ID` (pilihan B), `BOT_INTERNAL_TOKEN` (pilihan A, string acak panjang, dipakai bot dan backend), `DISCORD_MUSIC_CHANNELS` (opsional), `SUWWARA_BOT_USERNAME`, `SUWWARA_BOT_PASSWORD`, `BOT_MAX_ACTIVE_GUILDS` (bawaan 3), `BOT_MAX_APPROVED_GUILDS` (bawaan 20), `BOT_MAX_TRACK_MINUTES` (bawaan 15). Tidak perlu kunci Spotify.
5. **Deploy**: `git pull` lalu `docker compose up -d --build discord-bot` (deploy pertama: `docker compose up -d` agar backend ikut jaringan `bot`). Matikan kapan saja: `docker compose stop discord-bot`.
6. Opsional: bitrate voice channel ke 96 kbps.

### Rilis ke publik (rencana 2026-12-01, setelah uji lokal berhasil)
"Publik" di sini = jalan 24 jam di VM produksi dan teman bisa mengundang sendiri, dengan gerbang persetujuan tetap aktif. **Bukan** didaftarkan ke direktori bot (top.gg, discord.bots.gg, App Directory Discord): itu membawa orang asing dalam jumlah tak terbatas, memaksa verifikasi Discord di 100 server (Discord menolak bot yang memutar YouTube), dan mengulang jalan Groovy/Rythm yang ditutup setelah surat Google. Batas 20 server disetujui tetap.

1. **Dua aplikasi Discord**: "Suwwara" untuk VM (produksi), "Suwwara Dev" untuk laptop. Satu token tidak boleh jalan di dua tempat sekaligus: dua bot dengan token sama menjawab perintah dua kali dan saling merebut voice.
2. **Developer Portal aplikasi produksi**: Public Bot nyala; Installation: Install Link = Discord Provided Link, hanya Guild Install (User Install mati), scope `bot` + `applications.commands`, izin View Channels, Send Messages, Embed Links, Read Message History, Connect, Speak. Dengan ini profil bot punya tombol **Add App**. Isi deskripsi singkat dan logo.
3. **VM**: commit + push kode, `git pull`, buat akun `bot` di Suwwara produksi (pengguna biasa), isi `.env` VM, `docker compose up -d` (backend ikut jaringan `bot`, putus beberapa detik), `docker compose --profile discord up -d --build discord-bot`. Langkah persis di [DEPLOY.md](./DEPLOY.md) §16.
4. **Cek RAM sebelum dan sesudah** di tab Sistem admin: bot dibatasi 256MB. Kalau VM mepet, `BOT_MAX_ACTIVE_GUILDS=2`.
5. **Persetujuan**: teman mengundang lewat Add App atau link undangan → pemilik menerima DM berisi tombol Setujui/Tolak. Syarat DM sampai: pemilik ada di satu server yang sama dengan bot dan menerima DM dari anggota server.
6. **Pantau minggu pertama**: `/status`, `docker compose logs discord-bot`, pemakaian akun `bot` di admin Suwwara, data keluar (~45MB per jam per server di 96 kbps).

### Keputusan yang masih terbuka
| Pertanyaan | Usulan bawaan |
|---|---|
| Pakai channel khusus `#lagu` (drop link tanpa perintah)? | Ya, satu channel per server |
| Durasi lagu maksimal? | 15 menit (podcast panjang tidak bisa) |
| Monitor di mana? | B · di Discord, khusus pemilik (Suwwara tidak disentuh) |
| Batas server yang disetujui? | 20 |
| Server "menunggu" ditinggalkan setelah? | 24 jam |

---

## Rencana detail: Rekap Suwwara

**Status:** dikerjakan 2026-12-03 di branch `feat/recap`, diuji lokal (Chrome desktop + WebKit iPhone). Nama: "Rekap Suwwara" (Inggris "Suwwara Recap"), bukan "Wrapped": konsep rekap gaya story umum dipakai, tapi nama dan tampilan khas Spotify bukan milik kita.

### Data
- Sebelumnya server sengaja tidak tahu lagu apa yang didengar (hanya menit/jumlah per jam untuk admin). Rekap butuh per lagu, jadi tabel baru `recap_plays` (akun, hari WIB, lagu, judul, artis, cover, putar, selesai, detik dengar). Dibaca **hanya oleh akun itu sendiri**, tidak ada tampilan admin. Disimpan 400 hari.
- Sumbernya laporan dengar yang sudah ada ([listeningStats.ts](./src/stats/listeningStats.ts), tiap 5 menit / saat app ditutup), ditambah daftar `songs`: tanpa request baru. Maks 60 lagu per kiriman (batas 64KB `keepalive`), 300 tertahan offline. Server menampung di memori lalu menulis sekali semenit, peta pending dibatasi 5000 ([metrics/recap.ts](./server/src/metrics/recap.ts)).
- Menit total & grafik jam diambil dari `usage_hourly` (sudah tercatat sejak sebelum rekap ada, 90 hari), jadi Desember 2026 tetap punya total menit walau per lagu baru mulai 3 Desember.

### Kapan muncul (diatur admin)
- Konsol admin → tab **Rekap** ([RecapPanel.tsx](./src/views/admin/RecapPanel.tsx), tabel `recap_settings`, aturan murni di [recapSchedule.ts](./server/src/metrics/recapSchedule.ts)):
  - **Nyala/Mati**: mati = banner hilang dan rekap tidak bisa dibuka; lagu tetap dicatat.
  - **Tanggal tampil** (dari, sampai; kalender WIB). "Dari" lebih besar dari "sampai" berarti melewati akhir bulan: 28 sampai 7 = tanggal 28 sampai akhir bulan, lalu 1 sampai 7 bulan berikutnya. Tanggal 28 karena Februari tidak punya tanggal 30.
  - **Isi rekap**: otomatis (bulan yang sedang berakhir, lalu yang baru lewat), bulan sebelumnya, atau bulan berjalan.
  - **Rekap bulan** (centang Jan sampai Des): rekap bulan apa saja yang muncul, dihitung dari bulan yang direkap, bukan bulan saat banner tampil.
  - **Tampilkan sekarang**: muncul di luar jadwal sampai dimatikan.
  - Ringkasan hari ini: tampil atau tidak, bulan yang ditampilkan, berapa pendengar yang rekapnya siap (hitungan saja).
- Bawaan: nyala, semua bulan, tanggal 28 sampai 7, otomatis. Mulai tanggal 28 orang melihat "bulan ini" yang hampir genap, dan sampai tanggal 7 bulan berikutnya rekap yang sudah lengkap.
- Banner di Beranda muncul hanya saat jadwal terbuka dan rekap si pendengar siap (min. 3 lagu dan 15 menit). Bulan sebelumnya bisa dipilih di kartu pembuka. Perubahan jadwal sampai ke HP dalam 10 menit (cache banner).

### Isi (kartu story layar penuh)
Pembuka (nama bulan besar) → total menit (angka menghitung naik) + jumlah putar/lagu/artis → artis nomor satu (foto potret dari pencarian artis, cache 7 hari) → 5 artis teratas → lagu paling sering diputar → 5 lagu teratas → jam favorit + julukan (Si Pagi Cerah, Teman Siang, Penikmat Senja, Anak Malam, Burung Hantu) dengan grafik 24 jam → hari aktif, rekor beruntun, hari paling seru → menit podcast (kalau ≥ 10) → ringkasan + **Bagikan** (gambar 1080×1920 digambar di HP, lewat lembar berbagi sistem atau diunduh).

### Tampilan berganti tiap bulan
- Warna: satu set palet kartu (Desember 2026, yang pertama dibuat) diputar di roda warna dengan sudut berbeda tiap bulan (bulan berurutan berjarak minimal 60°), jadi kontras dan harmoni tiap kartu tetap terjaga. Warna aksen dijaga cukup terang agar terbaca ([recapTheme.ts](./src/recap/recapTheme.ts)).
- Gerakan latar: satu dari empat (melayang, berputar, berdenyut, menyapu) dan satu dari tiga tata letak cahaya, bergiliran mulai Desember 2026. Banner Beranda dan gambar bagikan ikut warna bulannya.
- Tetap hanya animasi transform, dan hanya kartu yang sedang tampil yang bergerak.

### Lagu pengiring
- Lagu teratas si pendengar sendiri diputar di belakang kartu, mulai detik 45 (bukan intro), berganti di beberapa kartu dengan fade: pembuka/menit = lagu #3, kartu artis = lagu teratas artis nomor satu, kartu lagu & ringkasan = lagu #1, jam/hari/podcast = lagu #2 ([recapSoundtrack.ts](./src/recap/recapSoundtrack.ts)).
- Elemen `<audio>` sendiri, dibuat di dalam ketukan banner (syarat iPhone). Pemutar utama dijeda selama rekap dan dilanjutkan saat ditutup kalau tadinya main; antrean, lock screen, dan hitungan dengar tidak tersentuh (soundtrack tidak ikut terhitung ke rekap). Tombol bisu di pojok kanan atas. Tidak berbunyi saat Jam atau saat HP jadi remote.
- iPhone tidak mengizinkan halaman mengatur volume, jadi di sana pergantian lagu berupa potongan bersih, bukan fade.

### Interaksi & performa
- Geser (scroll-snap, satu kartu per layar) atau ketuk seperti story (sepertiga kiri mundur, sisanya maju), panah/Spasi di keyboard, Escape/Back menutup. Bilah progres di atas.
- Latar tiap kartu: 3 gradien besar yang hanya bergeser (transform, tanpa filter blur) + grain statis; hanya kartu yang tampil yang beranimasi. `prefers-reduced-motion` dihormati.
- Story dimuat sebagai chunk terpisah saat pertama dibuka; banner meminta data sekali per 10 menit.

### Tahap berikut (belum)
- Rekap tahunan (Desember 2027, setelah datanya setahun).
- "Hapus riwayat" di Pengaturan ikut menghapus data rekap.
- Ketuk lagu di kartu untuk langsung memutarnya.

## Rencana detail: Resolve tahan banting saat YouTube mencurigai IP VM (disetujui 2026-12-20)

**Kejadian 2026-12-19/20.** Satu resolve macet lebih dari 45 dtk, ytdlp-service keluar sendiri (pengaman `HUNG_AFTER_S`), lalu Docker gagal menyalakannya (`failed to create task: AlreadyExists`): semua lagu baru gagal ±17 jam. Setelah dipulihkan, YouTube menolak banyak lagu populer di `visionos` ("not a bot"), sehingga lagu-lagu itu lewat `web_music` (Node pemecah tantangan JavaScript, ±300MB, CPU penuh). Rantai yang membuat VM tumbang:
1. Backend menunggu resolve hanya 15 dtk (`RESOLVE_TIMEOUT_MS`); di VM yang sesak jalur Node bisa 20–40 dtk. Backend menyerah, slot antrean lepas, tapi ytdlp-service tetap bekerja; percobaan ulang pemutar mengirim resolve kedua untuk lagu yang sama, jadi dua Node berjalan bersamaan (terlihat dua `MainThread` di `top`).
2. CPU dan swap penuh, resolve lewat 45 dtk, ytdlp-service dibunuh. Hasil yang hampir selesai hilang, dan ingatan "video ini lewat akun dulu" (di memori) ikut hilang.
3. Link dari jalur tanpa akun yang lolos resolve kadang ditolak 403 saat audionya diambil. Backend resolve ulang ke jalur yang sama (akun tidak pernah dicoba di sini), 403 lagi, menyerah, lalu pemutar mencoba lagi dari awal. Tidak ada rem.

**Perbaikan** (hanya aktif di jalur bermasalah; lagu yang lolos `visionos` tidak berubah):
1. **403 saat streaming → resolve ulang lewat akun.** Backend memberi tanda `forbidden` pada resolve ulang setelah 403; ytdlp-service lalu mencatat video itu "lewat akun dulu" dan mencoba akun lebih dulu.
2. **Rem per lagu.** Lagu yang tetap 403 setelah resolve ulang, atau yang resolve-nya dua kali berakhir dengan ytdlp-service mati/timeout, ditandai **tidak bisa diputar selama 10 menit** (backend, `refusals.ts`, alasan baru `stuck`). Pemutar sudah bisa membaca ini (`playability: unplayable` → pesan + lewati), jadi tidak ada perubahan aplikasi. Kegagalan karena ytdlp-service memang mati (koneksi ditolak) tidak dihitung, supaya pemadaman tidak menandai semua lagu.
3. **Ingatan ytdlp-service disimpan ke file** di volume `suwwara-ytdlp-cache` (sudah ada): daftar "lewat akun dulu" dan "klien yang berhasil" per video. Dimuat saat start, ditulis saat berubah, tetap dibatasi 500 entri masing-masing.
4. **Pengaman macet lebih longgar untuk jalur Node.** Batas tetap 45 dtk, tapi resolve yang sedang di `web_music` (tanpa atau dengan akun) diberi 120 dtk sejak langkah itu dimulai. Backend menunggu sampai 130 dtk (di atas batas itu), sehingga hasil yang lambat tetap terpakai dan tersimpan di cache, bukan dibuang lalu diulang.
5. **Penjaga container di VM** (`deploy/host-watchdog/`, systemd timer tiap 2 menit, skrip pendek tanpa proses menetap): container Suwwara yang berhenti karena gagal (kode keluar bukan 0 atau ada `State.Error`) lebih dari 2 menit dibuang lalu dibuat ulang (`docker compose rm -sf` + `up -d --no-build`). Container yang dihentikan dengan sengaja (kode 0/143) tidak disentuh.
6. **Satu Node dalam satu waktu.** ytdlp-service menggabungkan resolve yang sama yang datang bersamaan (menunggu hasil yang pertama), dan jalur `web_music` dijaga semaphore 1.
7. **Klien yang berhasil per video diingat lintas restart** (bagian dari nomor 3): resolve ulang lagu populer langsung ke jalur yang terbukti, tanpa membayar penolakan `visionos` dulu.
8. **yt-dlp diperbarui otomatis tiap minggu di GitHub Actions** (jadwal Senin pagi WIB, hanya `ytdlp-service`, tanpa cache). VM tetap memasangnya manual (`pull` + `up -d`), jadi tidak ada pembaruan diam-diam.

**Tidak berubah:** satu slot resolve di backend (`PriorityLimiter(1)`), urutan klien, batas akun 200/jam, perilaku lagu biasa. Tidak ada dependency atau proses menetap baru.

**Tambahan (disetujui 2026-12-20, setelah deploy): `web_music` istirahat saat linknya ditolak di tengah lagu.** Log VM: lagu yang ditolak `visionos` mendapat link `web_music` yang lolos cek 1MB, berbunyi beberapa detik, lalu 403; setiap pengulangan menyalakan Node lagi (`LztS3R1PZQA`: 6 kali dalam 2 menit, beban 5,5, lagu tetap tidak berbunyi). Perbaikan, hanya di `main.py`:
- ytdlp-service mengingat link terakhir tiap video datang dari jalur mana (`_last_way`: akun, atau nama klien tanpa akun).
- 403 pada link `web_music` (dengan atau tanpa akun) → `web_music` dan akun dijauhkan dari video itu 30 menit; resolve ulang langsung ke android/ios, atau gagal sekali dengan cepat lalu dilewati pemutar.
- Dua video berbeda dalam 30 menit → `web_music` istirahat untuk semua lagu 30 menit. Setelah itu lagu berikutnya yang butuh `web_music` jadi ujinya; kalau ditolak lagi, langsung istirahat lagi.
- Berlaku juga untuk warmer dan `/extras` podcast. Lagu yang lolos `visionos` tidak berubah.
- `visionos` selalu dicoba pertama, juga untuk video yang pernah ditolaknya: penolakan "not a bot" hanya beberapa jam, dan ingatan klien per video (disimpan ke file) dulu membuat video itu tidak pernah kembali ke `visionos`.

## Halaman login berwarna dan bergerak seperti Rekap (disetujui 2026-12-20)

- Latar halaman masuk: tiga bola cahaya besar yang bergerak terus (dua mengorbit sudutnya berlawanan arah, satu melintas di tengah), memakai lima palet Rekap tanpa oranye. Palet berganti setiap 8 dtk dengan memudar 3 dtk; judul "ke mana pun" dan tombol Masuk ikut warnanya.
- Ringan di HP: gradasi radial yang hanya digeser (`transform`) dan dua set bola yang bergantian memudar (`opacity`), keduanya dikerjakan GPU; tanpa `filter: blur` dan tanpa kaca buram (`backdrop-filter`) di atas bola yang bergerak. Diam untuk "kurangi gerakan", tidak berganti palet saat tab tersembunyi.
- Selalu gelap seperti Rekap, apa pun tema aplikasinya. Logo tetap oranye. Tombol: gradasi warna utama → warna terang dengan teks gelap, kontras minimal 4,5:1 di kelima palet.
- Hanya `LandingPage.tsx` + `AuthScreens.module.css` (kelas `.landing`); layar ganti sandi tidak berubah. Server tidak terpengaruh.
- Revisi 2026-12-20: logo = ikon aplikasi (ungu); tiga kartu fitur dihapus; kartu login "ala kaca" tanpa blur; set bola kedua hanya ada saat pergantian warna; mode ringan untuk HP lemah (satu palet, tanpa bintik).

## Rencana detail: Resolve lebih ringan dari eksperimen Rust (disetujui 2026-12-22)

Dasar: eksperimen E1–E6 di worktree `experiment/rust` (`~/Documents/vibe/suwwara-rust/experiments/*/RESULTS.md`). Semua diukur dari IP rumah, jadi angka sukses di VM bisa lebih rendah; semua bagian baru punya jalan balik ke perilaku lama.

**Temuan yang menggerakkan rencana ini**
- Link `visionos` gagal per *sesi*: semua link dari satu sesi baik, atau semuanya 403 mulai ±1,1MB (±70 dtk lagu). Sekitar 1 dari 3–6 sesi jelek. Cek "lewat 1MB" yang ada tetap lolos untuk link jelek; yang menangkapnya adalah cek 1KB terakhir. `visionos` saat ini tidak dicek sama sekali.
- `web_music` di VM praktis tidak pernah memberi link utuh (E5: 0/40), tapi tiap percobaannya menyalakan Node ±390MB dan ±2,9 dtk CPU.
- bgutil versi Rust (0.8.1): 4,7MB diam vs 160MB, 45–70MB saat membuat token vs 230–270MB, CPU ±15x lebih kecil. Tokennya membuat `web_music` utuh 12/12 (Node: 0/12).
- `innertube-rs` klien VISIONOS: ±100ms, ±7ms CPU, ±5MB, dan dengan cek ujung + sesi baru 151/152 link utuh.

**Tahap 1 (langsung aktif)**
1. Cek 1KB terakhir untuk setiap link dari yt-dlp, `visionos` juga (menggantikan cek 1MB). `visionos` yang linknya 403 di ujung dicoba lagi dengan sesi baru, maksimal 3 sesi, baru pindah ke klien berikutnya.
2. `web_music` (dan akun cadangan, yang hanya memakai `web_music`) mati secara bawaan: `WEB_MUSIC_ENABLED=true` di `.env` menyalakannya lagi. Urutan menjadi `visionos` → android/ios.
3. Postgres hemat: `shared_buffers=16MB`, `max_connections=12`, `work_mem=2MB`, `maintenance_work_mem=16MB`, `temp_buffers=2MB`, `jit=off`, 1 autovacuum worker, tanpa worker paralel (E2: hemat ±10MB, tanpa penurunan kecepatan). Backend menutup koneksi Postgres yang diam 60 dtk (`idle_timeout`).

**Tahap 1,5 (disiapkan, dinyalakan lewat `.env`)**
4. bgutil versi Rust sebagai image sendiri (`suwwara-bgutil-rs`, dibangun di CI). Dipilih dengan `BGUTIL_IMAGE` di `.env`; bawaan tetap bgutil Node 2.0.2. Plugin di `ytdlp-service` diganti ke plugin rilis Rust 0.8.1 (bekerja dengan kedua server; plugin 2.0.2 menolak server Rust karena nomor versinya). Aturan #6 CLAUDE.md diperbarui.

**Tahap 2 kecil (disiapkan, dinyalakan lewat `.env`)**
5. Service baru `innertube` (Rust, `innertube-rs`, klien VISIONOS saja, ±5MB): satu sesi disimpan dan dipakai ulang selama linknya lolos cek ujung, diganti kalau 403 (maksimal 3 sesi per lagu). Hanya audio m4a. `ytdlp-service` memanggilnya lebih dulu kalau `INNERTUBE_ENABLED=true`. Kalau gagal, ditolak, lambat (timeout), atau linknya 403 saat diputar, lagu itu kembali ke yt-dlp seperti sekarang. Video musik dan podcast tetap lewat yt-dlp.

**Tidak berubah:** backend (selain `idle_timeout`), satu slot resolve (`PriorityLimiter(1)`), batas waktu 130 dtk, aplikasi.

**Perkiraan:** RAM saat diam ±250–310MB → ±150MB (dengan bgutil Rust). Saat sibuk ±770–800MB → ±270–300MB (tanpa Node `web_music`). Resolve dengan `innertube` ±240ms CPU → ±7ms.

**Cara menyalakan di VM:** deploy (Tahap 1 aktif), putar beberapa lagu, lalu `BGUTIL_IMAGE` (bgutil Rust), lalu `INNERTUBE_ENABLED=true`, dengan jeda beberapa jam di antaranya.

## Sengaja tidak dikerjakan (dan alasannya)

Dicatat supaya tidak dibahas ulang dari nol.

| Ide | Keputusan | Alasan |
|---|---|---|
| Aplikasi native iOS (Capacitor) | Dicabut 2026-09-20 | Apple ID gratis kedaluwarsa tiap 7 hari. Lambatnya start ternyata antrean server, bukan platformnya. |
| Aplikasi Google TV | Tidak (2026-11) | PWA tidak bisa dipasang seperti app di Google TV, perlu APK/TWA terpisah. Tidak sebanding. |
| Dynamic Island / notch di Mac | Tidak di Suwwara | Halaman web tidak bisa menggambar di area notch. Aplikasi notch pihak ketiga yang membaca "Now Playing" macOS sudah bisa menampilkan Suwwara tanpa perubahan kode. |
| Efek audio (slowed, reverb, 8D, bass boost) | Tidak (2026-11) | Manfaat kecil. Slowed aman, tapi reverb/8D butuh Web Audio, yang justru dimatikan di iPhone/Android demi pemutaran di background. Tidak membebani server sama sekali, risikonya di stabilitas pemutaran. |
| Audio Opus (itag 251) | Tetap AAC 128 (2026-11) | Peningkatan tipis. Klien `visionos` (cepat) hanya memberi m4a; Opus kemungkinan butuh klien `web` (4–6 dtk per resolve), WebM/Opus rawan di iPhone, cache jadi dua format, bandwidth +10–25%. Bisa dievaluasi lagi kalau `visionos` ternyata juga menawarkan 251. |
| AAC 256 (itag 141) | Tidak | Hanya untuk akun YouTube Music Premium lewat cookie, risiko akun di-flag/ban. |
| FLAC / lossless | Tidak mungkin dari YouTube | YouTube tidak punya lossless. Sumber lain (Tidal/Qobuz/Deezer) berbayar dan melanggar ketentuan. Bandwidth 6–8× (≈400–600MB/jam vs ≈60MB/jam). |
| Login Spotify langsung | Tidak | App baru wajib pemilik Premium, maks. 5 user terdaftar manual, tak bisa membaca isi playlist buatan Spotify. Diganti impor file Exportify. Bot Discord (rencana) juga membaca link Spotify lewat halaman embed, bukan Web API. |
| Proses audio di server (ffmpeg, remux, transcode) | Tidak | Berat untuk VM 1GB (CLAUDE.md aturan #7). Backend hanya meneruskan byte. Pengecualian yang direncanakan: ffmpeg di container bot Discord saja, lihat [Rencana detail: Bot Discord](#rencana-detail-bot-discord). |

---

## Potensi hang / RAM · analisis singkat

Rincian lengkap di [ARCHITECTURE.md](./ARCHITECTURE.md#potensi-memory-leak--proses-menggantung). Ringkasnya:

- **Tidak ada proses `yt-dlp`/ffmpeg yang di-spawn dari Node**: resolusi berjalan di proses Python (`ytdlp-service`) yang memanggil library `yt_dlp` langsung, jadi tidak ada risiko zombie child process.
- **Hang tanpa timeout**: sudah ditambal (timeout 25 dtk ke `ytdlp-service`, timeout di fetch eksternal baru seperti oEmbed 4 dtk, progress podcast 4 dtk). Pola wajib untuk fetch baru: CLAUDE.md aturan #8.
- **Semua cache in-memory punya batas**: `chunkCache`, `fullBufferCache`, `hotCache`, cache podcast, cache tint di klien (120 URL), dll. Cache disk audio juga dibatasi (LRU).
- **Komponen paling boros RAM adalah `bgutil-provider` (headless Chrome)**, bukan bug kode aplikasi. Ini trade-off arsitektur untuk lolos BotGuard YouTube. Pantau lewat tab Sistem di konsol admin.
