# DEPLOY.md — Deploy Suwwara ke VPS (Docker Compose + Cloudflare Tunnel)

Panduan ini untuk deploy pertama versi **dengan login wajib** (dan untuk deploy biasa sesudahnya). Semua perintah dijalankan di VPS lewat SSH, di folder project, kecuali disebut lain.

> Ringkas: cadangkan database → `git pull` → isi `.env` → build → recreate → periksa → Cloudflare → masuk pertama kali.

---

## 0. Sebelum mulai (2 menit)

```bash
cd ~/suwwara              # ganti dengan folder project-mu
git status                # harus bersih (tidak ada perubahan lokal yang belum di-commit)
df -h /                   # sisa disk minimal ±3 GB (build Docker butuh ruang)
free -h                   # catat RAM/swap
docker compose ps         # semua service Up
```

Kalau `git status` menunjukkan perubahan yang tidak kamu kenali, jangan lanjut — simpan dulu (`git stash`) atau tanya.

## 1. Cadangkan database (WAJIB, sekali sebelum deploy ini)

Deploy ini menambah tabel baru (aman, tidak menghapus apa pun), tapi cadangan murah dan menyelamatkan kalau ada yang salah.

```bash
mkdir -p ~/backup-sebelum-login
docker compose exec -T postgres pg_dump -U suwwara suwwara | gzip > ~/backup-sebelum-login/suwwara-$(date +%F-%H%M).sql.gz
ls -lh ~/backup-sebelum-login/            # ukurannya harus > 0 (biasanya ratusan KB)
gzip -t ~/backup-sebelum-login/*.sql.gz && echo "cadangan valid"
```

## 2. Ambil kode terbaru

```bash
git pull
git log --oneline -3      # commit teratas harus "feat(playback): opening or refreshing the app no longer..." atau yang lebih baru
```

## 3. Atur admin di `.env`

Login wajib untuk semua, jadi harus ada admin pertama. **Akun admin hanya untuk mengelola aplikasi** (konsol admin: pengguna, bandwidth, server, keamanan) — ia **tidak memutar musik**. Untuk mendengarkan, kamu akan membuat akun pengguna biasa sendiri di langkah 8. Buka `.env`:

```bash
nano .env
```

Tambahkan dua baris (ganti nilainya):

```
ADMIN_USERNAME=admin
ADMIN_PASSWORD=isi-sandi-kuat-minimal-12-karakter
```

Aturan penulisan supaya tidak salah tafsir oleh Docker Compose:
- Tanpa spasi di sekitar `=`, tanpa tanda kutip.
- Sandi admin **minimal 12 karakter** (kalau lebih pendek, diabaikan dan sandi acak dicetak di log). Hindari karakter `$`, `#`, `"`, `'`, `\` (pakai huruf, angka, `-`, `_`, `.`).
- Nama pengguna: 3–32 karakter, huruf kecil/angka/`.`/`-`/`_`.

Boleh juga **mengosongkan** `ADMIN_PASSWORD=`: sandi acak dibuat dan dicetak **sekali** di log (langkah 6), lalu wajib diganti (12+ karakter) saat pertama masuk.

Simpan: `Ctrl+O`, `Enter`, `Ctrl+X`. Admin hanya dibuat **sekali**, saat boot pertama ketika belum ada pengguna; mengubah dua baris ini setelahnya tidak membuat admin baru. Akun admin dibuat **kosong** — playlist lamamu tidak dihapus atau dipindahkan; ia menunggu di "akun lama" sampai kamu menautkannya (langkah 8).

## 4. Build (satu per satu — VM 1 GB)

Build paralel bisa kehabisan RAM. Bangun berurutan, lalu jalankan:

```bash
docker compose build backend
docker compose build frontend
```

Perkiraan waktu: 3–10 menit di e2-micro. Kalau gagal dengan pesan seperti `signal: killed`, `no such job`, atau proses berhenti tiba-tiba, itu kehabisan memori. Tambah swap **sementara**, ulangi build, lalu lepas lagi:

```bash
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
free -h                                    # swap 2 GB muncul
docker compose build backend && docker compose build frontend
sudo swapoff /swapfile && sudo rm /swapfile   # setelah selesai
```

## 5. Jalankan ulang backend dan frontend

`--force-recreate` wajib (compose tidak selalu mengganti container hanya karena image berubah):

```bash
docker compose up -d --force-recreate backend frontend
docker compose ps
```

Yang harus terlihat: `backend`, `frontend`, `postgres` **Up (healthy)**; `ytdlp-service` dan `bgutil-provider` tetap Up (tidak disentuh). Port backend sekarang `127.0.0.1:8787->8787`, bukan `0.0.0.0` (memang disengaja).

## 6. Periksa dari dalam VPS

```bash
# a) Admin dibuat? (muncul hanya pada boot pertama dengan login)
docker compose logs backend | grep -E "\[auth\]|listening"
#    Diharapkan:  [auth] Admin "admin" created from ADMIN_USERNAME / ADMIN_PASSWORD.
#    (atau, bila sandi dikosongkan:  ... Temporary password (shown once ...): xxxxxxxxxxxx  → CATAT sekarang)

# b) Gerbang aktif: tanpa sesi harus 401
curl -s -o /dev/null -w "API tanpa login  : %{http_code} (harus 401)\n" http://localhost:8787/api/trending
curl -s -o /dev/null -w "Audio tanpa login: %{http_code} (harus 401)\n" http://localhost:8787/api/audio/Bl0Gtp5FMd4

# c) Header cache benar
curl -sI http://localhost:8080/sw.js | grep -iE "cache-control|x-frame|nosniff"
#    Diharapkan: Cache-Control: no-store, must-revalidate  +  X-Frame-Options: DENY  +  X-Content-Type-Options: nosniff

# d) Versi build yang sekarang dilayani
curl -s http://localhost:8080/version.json
```

Kalau (a) tidak menampilkan baris `[auth]`, lihat `docker compose logs backend | tail -40`. Bila tertulis `error`, kirim ke saya.

## 7. Cloudflare (dashboard, domain `suwwara.fajarrizky.my.id`)

Perhatikan ejaan host: **`fajarrizky`** (pakai "z").

1. **Purge cache** (agar tak ada `sw.js` lama yang tersisa): Caching → Configuration → Purge Cache → **Custom Purge** → pilih **URL**, isi dua baris:
   ```
   https://suwwara.fajarrizky.my.id/sw.js
   https://suwwara.fajarrizky.my.id/
   ```
2. **Browser Cache TTL** → pilih **Respect Existing Headers** (Caching → Configuration).
3. **Rate limiting** untuk login (lapisan kedua di luar pembatas aplikasi): Security → WAF → Rate limiting rules → Create rule. Ekspresi:
   `(http.host eq "suwwara.fajarrizky.my.id" and http.request.uri.path eq "/api/auth/login" and http.request.method eq "POST")`
   Batasi per IP; angka mengikuti opsi paket-mu (mis. 5–10 permintaan per rentang terpendek yang ditawarkan), aksi Block.
4. Cek dari laptopmu (bukan VPS):
   ```bash
   for i in $(seq 1 20); do curl -s -o /dev/null -D - https://suwwara.fajarrizky.my.id/sw.js | grep -iE "cf-cache-status|^age|last-modified" | tr '\n' ' '; echo; done
   ```
   Semua baris harus `BYPASS`/`DYNAMIC` (tidak ada `HIT`) dan `last-modified` sama.

## 8. Masuk pertama kali dan membuat akun musikmu

**Admin dan pendengar adalah dua akun.** Akun admin membuka konsol pengelolaan; akun pengguna biasa membuka aplikasi musik.

1. Buka `https://suwwara.fajarrizky.my.id` di laptop (`Cmd/Ctrl+Shift+R`). Harus muncul **landing page** dengan formulir Masuk.
2. Masuk dengan `ADMIN_USERNAME` / `ADMIN_PASSWORD`. Kamu masuk ke **konsol admin** (sidebar: Ringkasan, Pengguna, Pemakaian, Sistem, Keamanan, Akun) — tanpa pemutar. Bila sandi sementara, kamu diminta membuat sandi baru (12+ karakter).
3. **Buat akun musikmu** — tab **Pengguna** → *Tambah pengguna*:
   - Isi nama, mis. `fajar` (jangan centang **Admin**).
   - Di **"Pakai pustaka dari akun lama"** pilih baris yang berisi playlist-mu (tertulis jumlah lagu disukai, jumlah playlist, dan nama beberapa playlist). Kalau ada beberapa baris, yang berisi paling banyak biasanya milikmu; nama playlist membantu memastikan.
   - Klik **Buat**, lalu **salin sandi sementara** (tampil sekali).
   - Lewatkan pilihan pustaka lama dan akunmu akan kosong — data lama tidak hilang, ia tetap menunggu di daftar itu dan bisa ditautkan ke akun lain yang kamu buat kemudian (selama belum ada yang mengklaimnya).
4. Di tab **Akun** klik **Keluar**, lalu masuk dengan `fajar` dan sandi sementara tadi. Kamu diminta membuat sandi baru (8+ karakter), lalu masuk ke **aplikasi musik**.
5. Periksa: playlist dan lagu disukai-mu **ada**, lagu berbunyi, Pengaturan → **Akun** tampil (tanpa baris admin).
6. Kembali ke akun admin, buka **Keamanan** → lihat baris "Masuk". Kolom IP harus IP-mu yang sebenarnya. Kalau yang tampil `172.x`/`10.x` (IP tunnel), beri tahu saya (rentang `geo` di `nginx.conf` perlu disesuaikan).
7. DevTools → Application → Cookies: `suwwara_session` bertanda `HttpOnly` dan `Secure` (bila `Secure` tak ada, tetap berfungsi, tapi kabari saya). Cookie admin berumur 7 hari, cookie pengguna biasa 90 hari.

## 9. Perangkat lain (HP/PWA, laptop lain)

- Buka/refresh aplikasi → akan tampil landing → masuk dengan **akun musikmu (`fajar`), bukan admin**. Playlist di perangkat itu digabung ke akun; Beranda menjadi sama di semua perangkat; panel **Perangkat** otomatis menampilkan perangkat lain (tanpa QR, bisa butuh sampai 1 menit).
- Kalau perangkat masih menampilkan **tampilan lama** (tanpa landing) atau muncul error: tutup aplikasi sepenuhnya lalu buka lagi. Bila masih lama: desktop → DevTools → Application → **Clear site data**; iPhone → hapus ikon PWA dari layar utama, buka situs di Safari, lalu Add to Home Screen lagi; Android → Info Aplikasi → Penyimpanan → Hapus data.

## 10. Tambah pengguna

Masuk sebagai admin → konsol → **Pengguna** → isi nama → **Buat**. Sandi sementara tampil **sekali**; salin dan kirim ke orangnya (mereka wajib menggantinya saat pertama masuk). Lupa sandi → tombol **Reset sandi** di kartu pengguna itu.

## 11. Cadangan rutin

```bash
mkdir -p backups
./scripts/backup-db.sh                       # uji sekali; harus mencetak "wrote backups/suwwara-....sql.gz"
crontab -e                                   # tambahkan baris di bawah, simpan
```
```
15 3 * * * cd /home/USERMU/suwwara && ./scripts/backup-db.sh >> backups/backup.log 2>&1
```
Salin cadangan juga ke **luar VM** (bucket/disk lain): cadangan yang hanya ada di VM ikut hilang bersama VM.

Restore (mengganti data saat ini):
```bash
gunzip -c backups/suwwara-TANGGAL.sql.gz | docker compose exec -T postgres psql -U suwwara -d suwwara
```

## 12. Firewall GCP (menutup akses langsung)

Tunnel Cloudflare hanya membuat koneksi **keluar**, jadi port aplikasi tak perlu dibuka ke internet.

```bash
gcloud compute firewall-rules list --format="table(name,direction,sourceRanges.list(),allowed[].map().firewall_rule().list())"
```
Hapus atau batasi aturan yang mengizinkan `tcp:8787` dan `tcp:8080` dari `0.0.0.0/0` (biarkan SSH `tcp:22`). Bila `cloudflared` berjalan di VM yang sama dan menyambung ke `localhost:8080`, menutup 8080 dari luar aman. Uji dari laptop (harus **timeout**):
```bash
curl -m 5 http://IP_VM:8787/ ; curl -m 5 http://IP_VM:8080/
```

## 13. Jalur langsung tanpa proxy Cloudflare (DNS awan abu-abu)

**Kenapa**: dari ISP Indonesia (diukur dari IndiHome, 2026-11-11) Cloudflare melayani dari Marseille/Hong Kong, jadi tiap request ke VM 0,4–0,9 dtk; langsung ke VM ±0,19 dtk (ping). Data ke Cloudflare juga dibayar (Carrier Peering), sedangkan langsung ke internet gratis 200 GiB/bulan di tier **Standard**. Cloudflare tetap dipakai sebagai **DNS saja**.

Susunan: internet → **nginx VM** (443, HTTPS Let's Encrypt/certbot, pembatas kecepatan) → nginx Docker (`127.0.0.1:8080`) → backend. Konfigurasinya di [deploy/host-nginx/](./deploy/host-nginx/), berlaku benar baik lewat Cloudflare (oranye) maupun langsung (abu-abu).

**A. Google Cloud Console (sekali)**
1. Compute Engine → VM → *Network interfaces*: **Network tier = Standard** (kalau Premium, jatah gratisnya 1 GiB lalu ±US$0,12/GiB: jangan pindah dulu).
2. Billing → *Budgets & alerts*: buat anggaran, misalnya Rp 50.000/bulan, email di 50/90/100%.
3. VPC network → Firewall: pastikan **tcp:80, tcp:443** terbuka, tambah **udp:443** (HTTP/3); **hapus aturan yang membuka tcp:8080/tcp:8787**. SSH (22) sebaiknya hanya dari IP-mu atau lewat tombol SSH Console.

**B. Server (Suwwara tetap jalan lewat Cloudflare selama langkah ini)**
```bash
cd ~/suwwara && git pull
docker compose up -d --force-recreate frontend        # 8080 kini hanya loopback
sudo cp -L /etc/nginx/sites-enabled/suwwara.fajarrizky.my.id ~/nginx-suwwara.backup   # cadangan
sudo cp deploy/host-nginx/suwwara-limits.conf /etc/nginx/conf.d/
sudo cp deploy/host-nginx/cloudflare-realip.conf deploy/host-nginx/suwwara-proxy.conf /etc/nginx/snippets/
sudo cp deploy/host-nginx/suwwara.fajarrizky.my.id /etc/nginx/sites-enabled/suwwara.fajarrizky.my.id
# HTTP/3 butuh modul http_v3. Kalau baris berikut TIDAK mencetak apa-apa, matikan dua baris HTTP/3-nya dulu:
nginx -V 2>&1 | grep -o http_v3_module || sudo sed -i -e 's/^    listen 443 quic/    # listen 443 quic/' -e "s/^    add_header Alt-Svc/    # add_header Alt-Svc/" /etc/nginx/sites-enabled/suwwara.fajarrizky.my.id
sudo rm -f /etc/nginx/sites-enabled/default           # diganti "tutup koneksi" di suwwara-limits.conf
sudo nginx -t && sudo systemctl reload nginx
```
**Perpanjangan sertifikat otomatis** (Let's Encrypt berlaku 90 hari, diperpanjang sendiri 30 hari sebelum habis):
```bash
sudo install -m 755 deploy/host-nginx/reload-nginx.sh /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh
systemctl list-timers 2>/dev/null | grep -i certbot || sudo cp deploy/host-nginx/certbot-renew.cron /etc/cron.d/certbot-renew
sudo certbot renew --dry-run      # harus diakhiri "Congratulations, all simulated renewals succeeded"
```
Baris kedua memasang cron hanya kalau jadwal bawaan certbot tidak ada. Cek kapan habis: `sudo certbot certificates`.

Cek: buka Suwwara, masuk, putar lagu. Konsol admin → Keamanan harus menampilkan IP asli (bukan 172.x). Kalau `nginx -t` gagal: `sudo cp ~/nginx-suwwara.backup /etc/nginx/sites-enabled/suwwara.fajarrizky.my.id && sudo systemctl reload nginx`.

**C. Pindah (saat sepi, putus ±1–5 menit)**
1. Cloudflare → DNS → record `suwwara`: **A → 35.212.247.252**, klik awan jadi **abu-abu (DNS only)**. Hapus record AAAA `suwwara` kalau ada (VM tak punya IPv6).
2. Dari laptop: `dig +short suwwara.fajarrizky.my.id` harus `35.212.247.252`, dan `curl -sI https://suwwara.fajarrizky.my.id | grep -i server` harus `nginx` (bukan `cloudflare`).
3. Di VM: `sudo certbot renew --dry-run` harus sukses (perpanjangan sertifikat lewat port 80, kini langsung).
4. Aturan Rate limiting login di Cloudflare WAF (§7) tak berlaku lagi; penggantinya `suwwara-limits.conf`.

**D. Darurat (diserang / VM kebanjiran)**: Cloudflare → DNS → klik awan `suwwara` jadi **oranye**, lalu Security → **Under Attack Mode**. Dalam ±1–5 menit lalu lintas kembali lewat Cloudflare (manual, tidak otomatis). Konfigurasi nginx tidak perlu diubah (IP asli tetap terbaca dari daftar IP Cloudflare; perbarui daftarnya di `cloudflare-realip.conf` dulu kalau sudah lama).

Kalau serangan **tetap masuk** sesudah awan oranye, penyerang menembak IP VM langsung (IP-nya sudah diketahui selama awan abu-abu). Pilih salah satu:
- **Hanya terima dari Cloudflare**: Console → VPC network → Firewall → aturan tcp:80 dan tcp:443 → *Source IPv4 ranges* diganti daftar https://www.cloudflare.com/ips-v4 (satu per baris), dan nonaktifkan aturan `allow-http3` (udp:443). Atau dari Cloud Shell, misalnya untuk aturan bernama `default-allow-https` (sesuaikan namanya):
  ```bash
  gcloud compute firewall-rules update default-allow-https --source-ranges="$(curl -s https://www.cloudflare.com/ips-v4 | paste -sd, -)"
  gcloud compute firewall-rules update default-allow-http  --source-ranges="$(curl -s https://www.cloudflare.com/ips-v4 | paste -sd, -)"
  ```
  Perpanjangan sertifikat tetap jalan (Let's Encrypt lewat Cloudflare ke port 80).
- **Ganti IP**: Compute Engine → VM → **Stop**, lalu **Start** (IP sementara berganti; Suwwara mati ±1–2 menit), lalu record `suwwara` di Cloudflare diisi IP baru dengan awan **oranye**. IP baru tak pernah terlihat publik selama awan tetap oranye.

Sesudah aman: kembalikan *Source IPv4 ranges* ke `0.0.0.0/0` (dan nyalakan lagi `allow-http3`) sebelum awan dijadikan abu-abu lagi.

**E. HTTP/3**: aktif sejak langkah B (kalau modulnya ada), terpakai begitu langkah C selesai. Cek di https://http3check.net (isi `suwwara.fajarrizky.my.id`). Kalau di B modulnya tak ada, HTTP/2 tetap jalan; HTTP/3 bisa menyusul setelah nginx diperbarui ke paket yang punya modulnya.

## 14. Pengaturan TCP VM (BBR) dan IP forwarding untuk Docker

[deploy/host-sysctl/90-suwwara-tcp.conf](./deploy/host-sysctl/90-suwwara-tcp.conf): BBR + tanpa "mulai pelan lagi" setelah diam (jalur jauh Oregon–Indonesia), dan **`net.ipv4.ip_forward = 1` yang wajib ada**.
```bash
sudo cp deploy/host-sysctl/90-suwwara-tcp.conf /etc/sysctl.d/
sudo sysctl --system >/dev/null
sysctl net.ipv4.tcp_congestion_control net.ipv4.ip_forward     # harus: bbr, 1
docker compose exec ytdlp-service python -c "import socket; print(socket.getaddrinfo('www.youtube.com', 443)[0][4])"   # harus alamat IP
```
**Peringatan**: image Google Cloud punya `/etc/sysctl.d/60-gce-network-security.conf` berisi `net.ipv4.ip_forward=0`. Setiap `sysctl --system` (atau upgrade paket yang memicunya) menerapkannya ulang dan **semua container putus internet**: lagu baru tak bisa di-resolve, log yt-dlp `[Errno -3] Try again`. File di atas (90-, diterapkan sesudah 60-) mengembalikannya ke 1. Kalau gejala itu muncul: `sysctl net.ipv4.ip_forward` → kalau `0`, pasang file ini lagi.

## 15. Akun YouTube cadangan (opsional)

Untuk lagu yang ditolak YouTube tanpa akun: batas usia ("Sign in to confirm your age") dan saat IP VM dicurigai ("Sign in to confirm you're not a bot"). Tanpa file ini aplikasi tetap jalan; lagu seperti itu hanya dilewati dengan pesan jelas.

1. **Buat akun Google khusus**, jangan akun pribadi: akun yang dipakai yt-dlp dari IP server bisa diblokir. Untuk lagu batas usia, akunnya harus berusia dewasa (kadang YouTube minta verifikasi usia).
2. Di laptop, buka **jendela Incognito/Private**, masuk YouTube dengan akun itu, buka `https://www.youtube.com/robots.txt` di tab yang sama.
3. Ekspor cookies tab itu ke format Netscape (`cookies.txt`), misalnya dengan ekstensi "Get cookies.txt LOCALLY" (izinkan di Incognito). **Tutup jendela Incognito tanpa logout**: kalau sesi itu dipakai lagi di browser, YouTube memutar cookies-nya dan file di server cepat mati.
4. Kirim ke VM dan pasang:
```bash
# dari laptop
gcloud compute scp cookies.txt NAMA_VM:~/cookies.txt --zone ZONA_VM     # atau tombol "Upload file" di SSH browser Google Cloud
# di VM, dari folder project
sudo mkdir -p youtube-account && sudo mv ~/cookies.txt youtube-account/cookies.txt && sudo chmod 600 youtube-account/cookies.txt
```
Tidak perlu restart: file baru terbaca pada resolve berikutnya. Mengganti cookies = menimpa file yang sama.

5. Cek: Admin → Ringkasan → Pemutaran → **Akun YouTube cadangan** harus "Siaga". Log saat dipakai:
```bash
docker compose logs ytdlp-service | grep -E "backup account|refused" | tail
```
Kalau kartu menunjukkan **Cookies kedaluwarsa** (YouTube mengeluarkan sesinya, biasanya karena jendela tempat ekspor tidak langsung ditutup atau akunnya dibuka lagi di browser), akun tidak dipakai sama sekali sampai file diganti: ulangi langkah 2 sampai 4. **Ditolak** (akun ditandai atau diminta masuk lagi) = akun istirahat 10 menit; kalau terus berulang, ulangi juga langkah 2 sampai 4. Pemakaiannya sedikit: tanpa akun tetap jalur utama, akun hanya dipakai untuk video yang baru ditolak tanpa akun, atau untuk semua lagu saat YouTube menolak banyak video sekaligus (berhenti sendiri begitu jalur tanpa akun lolos lagi). Batasnya 200 resolve/jam ("Jatah jam ini habis" di kartu), jadi "0 lagu diselamatkan" adalah keadaan normal.

Akun memakai klien `web_music` (satu-satunya klien yang menerima cookies dan masih memberi link unduhan, dicek 2026-11-18). Cek cepat dari VM bahwa link dari akun bisa dialirkan (sekali, setelah pertama dipasang):
```bash
docker compose logs --since 1h ytdlp-service | grep -E "backup account|goes first|works again" | tail
docker compose exec postgres psql -U suwwara -d suwwara -c "select substring(url from 'itag=([0-9]+)') itag, count(*) from audio_cache where expires_at > now() group by 1"   # 139/140, bukan 18
```

## 16. Bot Discord (opsional)

Bot yang memutar lagu Suwwara di voice channel Discord. Container terpisah (`discord-bot`, profile `discord`): `docker compose up -d` biasa **tidak** menyalakannya, dan PWA/desktop tidak berubah sama sekali. Rencana lengkap dan alasannya: [PRD.md](./PRD.md#rencana-detail-bot-discord).

1. **Discord Developer Portal** (https://discord.com/developers/applications): New Application "Suwwara" → tab **Bot**: Reset Token lalu salin, Public Bot nyala, **Message Content Intent** nyala (untuk channel `#lagu`), Save → tab **Installation**: Install Link = None → salin **Application ID** di General Information.
2. **ID**: Discord → Settings → Advanced → Developer Mode. Klik kanan profil sendiri → Copy User ID; klik kanan server → Copy Server ID.
3. **Akun Suwwara untuk bot**: konsol admin → buat pengguna `bot` (pengguna biasa, bukan admin). Masuk sekali sebagai `bot` dan ganti sandi sementaranya.
4. **`.env`** (lihat `.env.example`, bagian Discord): `DISCORD_TOKEN`, `DISCORD_APP_ID`, `BOT_OWNER_ID`, `DISCORD_BOOTSTRAP_GUILDS` (server sendiri), `SUWWARA_BOT_PASSWORD`.
5. **Jalankan**:
```bash
docker compose up -d                 # sekali: backend ikut jaringan "bot" (recreate beberapa detik)
docker compose --profile discord pull discord-bot            # unduh image bot dari ghcr.io (dibangun GitHub Actions)
docker compose --profile discord up -d --no-deps --no-build discord-bot
docker compose logs -f discord-bot   # harus ada "masuk sebagai bot" dan "online sebagai Suwwara#..."
```
6. **Undang ke server**: buka `https://discord.com/oauth2/authorize?client_id=<APPLICATION_ID>&scope=bot+applications.commands&permissions=3230720` (izin minimal: View Channel, Send Messages, Embed Links, Read Message History, Connect, Speak). Server di `DISCORD_BOOTSTRAP_GUILDS` langsung aktif; server lain menunggu tombol Setujui di DM pemilik.
7. Buat text channel bernama `lagu` (opsional): link atau judul yang ditempel di sana langsung diputar.

**Akun `bot` di Suwwara produksi tanpa konsol admin** (di VM, dari folder project; isi dulu baris-baris Discord di `.env` seperti `.env.example`):
```bash
PW=$(openssl rand -base64 24 | tr -d '/+=' | cut -c1-24)
docker compose exec -T -e BOTPW="$PW" backend node -e "require('./dist/auth/users').createUser({username:'bot',password:process.env.BOTPW,role:'user',mustChangePassword:false}).then(()=>{console.log('akun bot dibuat');process.exit(0)}).catch(e=>{console.log('gagal:',e.message);process.exit(1)})"
sed -i "s/^SUWWARA_BOT_PASSWORD=.*/SUWWARA_BOT_PASSWORD=$PW/" .env && unset PW
```
Prosesnya keluar sendiri setelah "akun bot dibuat" (`process.exit`: tanpa itu koneksi database yang dibuka modul backend menahan Node, dan baris `sed` tidak pernah jalan). "gagal: ... taken" = akun `bot` sudah ada; ganti sandinya dengan `update users set password_hash=...` lewat `hashPassword` dari `./dist/auth/password` lalu isi `.env`.

**Laptop vs VM**: pakai aplikasi Discord terpisah ("Suwwara Dev") untuk mencoba di laptop. Token yang sama di dua tempat = setiap perintah dijawab dua kali.

**Supaya teman bisa menambahkan sendiri**: Developer Portal → Installation → Install Link "Discord Provided Link", centang Guild Install saja, scope `bot` + `applications.commands`, izin View Channels, Send Messages, Embed Links, Read Message History, Connect, Speak → profil bot punya tombol **Add App**. Server baru menunggu tombol Setujui di DM pemilik. Jangan daftarkan ke direktori bot (alasan di PRD, "Rilis ke publik").

**Jangan build di VM** (image bot sudah dibangun GitHub Actions, lihat "Deploy biasa berikutnya"). Kalau terpaksa build lokal di VM: **jangan `up --build discord-bot` tanpa `--no-deps`**: itu ikut membangun ulang backend (dependensinya) bersamaan dengan bot, dan e2-micro kehabisan RAM sampai SSH putus (kejadian 2026-12-01). Build pertama bot ~3–5 menit; kalau VM baru saja dipakai build frontend/backend atau `free -h` menunjukkan "available" < 250MB, pasang swap sementara dulu (langkah 4 di atas). Kalau SSH terlanjur putus: tunggu 3–5 menit, coba lagi; kalau tetap tidak bisa, Google Cloud Console → VM → **Reset**. Semua container Suwwara `restart: unless-stopped`, jadi hidup lagi sendiri.

Mematikan: `docker compose stop discord-bot`. Token bocor: Reset Token di portal, isi `.env`, jalankan ulang langkah 5. Kualitas: naikkan bitrate voice channel ke 96 kbps (Edit Channel, tanpa boost).

## 17. Penjaga container (sekali pasang)

`restart: unless-stopped` menyalakan lagi container yang prosesnya keluar, tapi tidak menolong bila Docker sendiri gagal menyalakannya. 2026-12-19: `ytdlp-service` keluar (pengaman macetnya), Docker gagal menyalakannya lagi (`failed to create task for container: AlreadyExists`), dan semua lagu baru gagal ±17 jam. [deploy/host-watchdog/](./deploy/host-watchdog/) memeriksa tiap 2 menit lewat systemd timer (skrip pendek, tidak ada proses yang menetap): container Suwwara yang berhenti **karena gagal** (kode keluar bukan 0/137/143, atau Docker mencatat error) lebih dari 2 menit dibuang lalu dibuat ulang (`docker compose rm -sf` + `up -d --no-build`). Container yang kamu hentikan sendiri (`docker stop`, `docker compose stop`) tidak disentuh.

```bash
cd ~/suwwara && git pull
sed "s|@DIR@|$PWD|g" deploy/host-watchdog/suwwara-watchdog.service | sudo tee /etc/systemd/system/suwwara-watchdog.service >/dev/null
sudo cp deploy/host-watchdog/suwwara-watchdog.timer /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now suwwara-watchdog.timer
DRY_RUN=1 ./deploy/host-watchdog/suwwara-watchdog.sh     # uji: normalnya tidak mencetak apa-apa
systemctl list-timers suwwara-watchdog.timer             # jadwal berikutnya
```

- Lihat apa yang pernah dilakukannya: `journalctl -u suwwara-watchdog --since today` (diam = semua sehat).
- Matikan sementara (misalnya saat perawatan): `sudo touch /etc/suwwara-watchdog.disabled`; nyalakan lagi: `sudo rm /etc/suwwara-watchdog.disabled`. Copot total: `sudo systemctl disable --now suwwara-watchdog.timer`.
- Skripnya dijalankan langsung dari folder repo, jadi `git pull` sudah membawa versi terbarunya; unit systemd hanya perlu dipasang ulang bila file `.service`/`.timer` berubah.
- Kalau log terus menulis "recreating ... failed", Docker-nya sendiri yang bermasalah: `sudo systemctl restart docker` lalu `docker compose up -d --no-build`.

## Pulihkan akses admin (lupa sandi)

Dari VPS:
```bash
./scripts/reset-admin-password.sh            # untuk user "admin"; atau: ./scripts/reset-admin-password.sh namamu
```
Mencetak sandi sementara sekali; semua perangkat pengguna itu dikeluarkan dan wajib memilih sandi baru.

## Rollback (kalau perlu kembali)

```bash
git log --oneline | head                     # cari commit sebelum login
git checkout 0f57709                         # versi terakhir SEBELUM login (fitur cache + volume sudah ada)
docker compose build backend && docker compose build frontend
docker compose up -d --force-recreate backend frontend
```
Tabel baru (`users`, `sessions`, `profiles`, dst.) tidak mengganggu versi lama; tidak perlu dihapus. Bila data rusak, restore cadangan langkah 1. Setelah selesai, kembali ke terbaru dengan `git checkout main`.

## Deploy biasa berikutnya (image dari GitHub Actions, tanpa build di VM)

Sejak 2026-12-03 image dibangun di server GitHub ([.github/workflows/images.yml](./.github/workflows/images.yml)) setiap push ke `main`, lalu disimpan di ghcr.io (`ghcr.io/jarki0402-alt/suwwara-{backend,frontend,ytdlp-service,discord-bot}`). VM hanya mengunduh image jadi: tidak ada lonjakan RAM, tidak ada swap, tidak ada `context deadline exceeded` (build di VM pernah 32 menit lalu gagal).

1. Di Mac: `git push origin main`.
2. Tunggu tanda centang hijau di tab **Actions** repo GitHub (±2–6 menit; yang tidak berubah selesai dalam detik karena cache).
3. Di VM:
```bash
cd ~/suwwara
git pull                                                  # docker-compose.yml, nginx, dsb. ikut terbaru
# Satu per satu: tiga unduhan sekaligus membuat VM 1GB sibuk mengekstrak dan ghcr.io sempat timeout (2026-12-03).
# Gagal/timeout? Ulangi baris itu saja. Jangan lanjut ke `up` sebelum ketiganya "Pulled".
docker compose pull backend && docker compose pull frontend && docker compose pull ytdlp-service
docker compose pull innertube && docker compose pull bgutil-provider   # kecil; bgutil-provider = image pilihan BGUTIL_IMAGE
docker compose up -d --no-build                           # --no-build: image belum ada = gagal, bukan build diam-diam di VM
docker compose --profile discord pull discord-bot && docker compose --profile discord up -d --no-deps --no-build discord-bot   # bila bot dipakai
docker compose ps && docker compose logs --tail=20 backend
docker image prune -f                                     # buang image lama tanpa nama (bukan cache build)
```

**Jangan pakai `--build` di VM, dan selalu `--no-build`** (tanpa itu, `up -d` yang tidak menemukan image, misalnya karena pull timeout, membangunnya sendiri di VM). `build:` di compose tetap ada untuk laptop: `docker compose up -d --build` di Mac jalan seperti biasa.

**Pertama kali saja**: paket image baru di ghcr.io bisa berstatus *Private* walau repo publik, dan `docker compose pull` di VM lalu gagal `unauthorized`/`denied`. Buka GitHub → profil jarki0402-alt → **Packages** → tiap `suwwara-*` → **Package settings** → **Change visibility** → **Public**. Isinya hanya kode yang memang sudah publik di repo (`.env` dan `youtube-account/` tidak pernah ada di GitHub).

**Saklar resolve (2026-12-22, PRD "Resolve lebih ringan dari eksperimen Rust")**: tiga baris di `.env` VM, masing-masing bisa dibalik kapan saja tanpa build:

| Baris `.env` | Bawaan | Isi untuk menyalakan | Lalu jalankan |
|---|---|---|---|
| `BGUTIL_IMAGE` | kosong (bgutil Node, ±160MB) | `ghcr.io/jarki0402-alt/suwwara-bgutil-rs:latest` (bgutil Rust, ±5MB) | `docker compose pull bgutil-provider && docker compose up -d --no-build bgutil-provider` |
| `WEB_MUSIC_ENABLED` | `false` | `true` (sebaiknya hanya bersama bgutil Rust: dengan bgutil Node linknya putus di ±1,1MB) | `docker compose up -d --no-build ytdlp-service` |
| `INNERTUBE_ENABLED` | `false` | `true` (jalur cepat Rust, gagal = otomatis yt-dlp) | `docker compose up -d --no-build ytdlp-service` |

Hasil di VM (2026-12-22): bgutil Rust + `INNERTUBE_ENABLED=true` dipakai; `WEB_MUSIC_ENABLED` **tetap `false`**, karena dari IP VM link `web_music` tetap 403 di ujung walau dengan token bgutil Rust (di IP rumah utuh). WARP sudah dites dan tidak menolong (semua klien ditolak "not a bot"). Nyalakan lagi hanya kalau IP keluarnya berubah ke IP yang terbukti lolos, lalu cek dulu dengan `main.extract(..., ['web_music'])` seperti di PROGRESS. Cek: `docker compose logs ytdlp-service | grep -E "innertube|web_music|fresh session"`, dan `docker stats --no-stream`. Kembali ke semula = kosongkan/`false` lagi lalu perintah yang sama.

**Perbarui yt-dlp**: sejak 2026-12-20 GitHub membangun ulang `ytdlp-service` tanpa cache **setiap Senin 02:00 WIB** (hanya image itu, aplikasi di HP tidak ikut ter-update). VM tidak memasangnya sendiri; cukup sesekali (atau saat banyak lagu gagal) jalankan di VM `docker compose pull ytdlp-service && docker compose up -d --no-build ytdlp-service`. Butuh yang lebih baru sebelum Senin (YouTube berubah, resolve mulai gagal): GitHub → Actions → **images** → **Run workflow**, centang "Bangun ulang ytdlp-service tanpa cache", tunggu hijau, lalu perintah VM yang sama. Cek versi: `docker compose exec ytdlp-service python -c "import yt_dlp;print(yt_dlp.version.__version__)"`.

**Rollback**: setiap image juga diberi tag sha pendek commit-nya (lihat `git log --oneline`). Di `.env` VM isi `SUWWARA_TAG=<sha>` lalu `docker compose pull && docker compose up -d`; kosongkan lagi untuk kembali ke `latest`. Kode di VM (`git checkout <sha>`) sebaiknya disamakan bila `docker-compose.yml`/nginx ikut berubah.

**Sisa build lama**: image `suwwara-backend`, `suwwara-frontend`, `suwwara-ytdlp-service`, `suwwara-discord-bot` (tanpa `ghcr.io/`) dan cache build dari masa build di VM tidak dipakai lagi. Setelah image ghcr.io terbukti jalan, boleh dihapus sekali untuk melegakan disk: `docker image rm suwwara-backend suwwara-frontend suwwara-ytdlp-service suwwara-discord-bot` lalu `docker builder prune -f`.

## Masalah umum

| Gejala | Penyebab / tindakan |
|---|---|
| Admin tidak bisa memutar musik | Memang begitu: admin hanya mengelola. Masuk dengan akun pengguna biasa (langkah 8) |
| Landing tak muncul di perangkat, tampilan lama | Bundel lama masih di-cache: langkah 9 (tutup-buka, Clear site data). Pastikan purge `sw.js` (langkah 7) |
| "Layanan sedang tidak tersedia" saat masuk | Backend/database belum siap atau mati: `docker compose ps`, `docker compose logs backend | tail -40` |
| "Terlalu banyak percobaan" | 5 kali salah sandi → terkunci 15 menit (per IP+pengguna). Admin bisa membukanya di Dashboard → Keamanan → Buka, atau restart backend |
| Akun musik kosong padahal punya playlist lama | Playlist lama masih di "akun lama": konsol → Pengguna, buat/ulangi dengan pilihan pustaka lama (akun yang sudah dibuat kosong bisa dihapus dan dibuat ulang) |
| Satu lagu dilewati dengan pesan "dibatasi YouTube" padahal lagu lain jalan | Lagu itu dua kali berakhir buruk berturut-turut (link-nya ditolak 403 walau sudah lewat akun cadangan, atau resolve-nya mati di tengah jalan) dan sengaja ditahan 10 menit supaya tidak berputar ulang membebani CPU. Log backend: `grep "on hold"`. Reda sendiri; restart backend menghapusnya seketika |
| Banyak lagu "Coba lagi", log yt-dlp "not a bot" | YouTube mencurigai IP VM, biasanya reda sendiri dalam jam. Lagu itu diingat 2 menit (tak ditembak berulang). Pasang akun cadangan (langkah 15) bila sering |
| Audio tak berbunyi setelah masuk | Cek cookie `suwwara_session` ada; `docker compose logs backend | grep audio | tail` |
| Semua pengunjung tampak dari satu IP di log Keamanan | Sumber tunnel bukan IP privat: tambahkan rentangnya di blok `geo` `nginx.conf`, rebuild frontend |
| Build gagal / dibunuh | Kehabisan RAM: swap sementara (langkah 4) |
