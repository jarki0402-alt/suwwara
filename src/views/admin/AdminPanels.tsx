import { useEffect, useState } from 'react';
import { Icon, type IconName } from '../../components/Icon/Icon';
import { timeAgo } from '../../utils/deviceLabel';
import { formatBytes } from '../../utils/formatBytes';
import { adminApi, type Overview as OverviewData } from './adminApi';
import styles from './AdminView.module.css';
import { TrendChart, type TrendPoint } from './TrendChart';
import { KindSplit } from './UsageCharts';
import { dailyPoints, dayName, formatListen, localDay, quotaPercent } from './usageFormat';
import { SystemHistory } from './UsageViews';
import { useAdminData } from './useAdminData';

const REFRESH_MS = 30_000;
const ms = (value: number) => `${value.toLocaleString('id-ID')} ms`;
const percent = (value: number) => `${value.toFixed(0)}%`;
const duration = (seconds: number) => {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  return days > 0 ? `${days} hari ${hours} jam` : hours > 0 ? `${hours} jam ${Math.floor((seconds % 3600) / 60)} mnt` : `${Math.floor(seconds / 60)} mnt`;
};

const secondsAgo = (epochSec: number | null) => {
  if (!epochSec) return 'belum pernah';
  const minutes = Math.round((Date.now() / 1000 - epochSec) / 60);
  if (minutes < 1) return 'baru saja';
  if (minutes < 60) return `${minutes} menit lalu`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} jam lalu` : `${Math.round(hours / 24)} hari lalu`;
};

// The backup account only steps in after YouTube refuses an anonymous resolve: "dipakai 0 kali" is the healthy normal.
function AccountStat({ account }: { account: OverviewData['resolve']['account'] }) {
  if (!account) return <Stat icon="users" label="Akun YouTube cadangan" value="Tidak terbaca" sub="ytdlp-service tidak menjawab" />;
  // Before the cookie states: with web_music off the account is never asked, so "Cookies kedaluwarsa" would be a false
  // alarm. Strictly false, not falsy: an older ytdlp-service (mid-deploy) does not send the field at all.
  if (account.webMusicEnabled === false)
    return <Stat icon="users" label="Akun YouTube cadangan" value="Tidak dipakai" sub="web_music dimatikan (WEB_MUSIC_ENABLED di .env)" />;
  if (!account.configured) return <Stat icon="users" label="Akun YouTube cadangan" value="Belum dipasang" sub="lagu yang ditolak YouTube dilewati" />;
  // Before "resting": dead cookies never come back on their own, only a new export does (DEPLOY.md §15).
  if (account.cookiesDead)
    return <Stat icon="users" label="Akun YouTube cadangan" value="Cookies kedaluwarsa" sub="ekspor ulang dari jendela Incognito, ganti youtube-account/cookies.txt" />;
  const spent = account.perHour !== undefined && account.usedLastHour !== undefined && account.usedLastHour >= account.perHour;
  const value = account.resting ? 'Ditolak' : spent ? 'Jatah jam ini habis' : account.firstUntil ? 'Dipakai duluan' : 'Siaga';
  const hourly = account.perHour !== undefined ? ` · ${account.usedLastHour ?? 0}/${account.perHour} sejam terakhir` : '';
  const sub = account.resting
    ? `gagal ${secondsAgo(account.lastFailAt)}, istirahat sampai ${new Date((account.restUntil as number) * 1000).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}`
    : `${account.ok} lagu diselamatkan · terakhir ${secondsAgo(account.lastOkAt)}${hourly}`;
  return <Stat icon="users" label="Akun YouTube cadangan" value={value} sub={sub} />;
}

function Stat({ icon, label, value, sub }: { icon: IconName; label: string; value: string; sub?: string }) {
  return (
    <div className={styles.stat}>
      <span className={styles.statIcon}>
        <Icon name={icon} size={16} />
      </span>
      <span className={styles.statBody}>
        <span className={styles.statLabel}>{label}</span>
        <span className={styles.statValue}>{value}</span>
        {sub && <span className={styles.statSub}>{sub}</span>}
      </span>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className={styles.section}>
      <h3 className={styles.sectionLabel}>{title}</h3>
      <div className={styles.grid}>{children}</div>
    </section>
  );
}

/** Total / average / peak day under a bandwidth chart — the numbers a bar's height alone made you eyeball. */
function ChartFigures({ points }: { points: TrendPoint[] }) {
  const total = points.reduce((sum, point) => sum + point.value, 0);
  const peak = points.reduce((best, point) => (point.value > best.value ? point : best), points[0]);
  return (
    <div className={styles.chartFigures}>
      <span>
        Total <strong>{formatBytes(total)}</strong>
      </span>
      <span>
        Rata-rata/hari <strong>{formatBytes(total / Math.max(points.length, 1))}</strong>
      </span>
      <span>
        Puncak <strong>{formatBytes(peak.value)}</strong> <span className={styles.muted}>({peak.detail})</span>
      </span>
    </div>
  );
}

const billMonth = (iso: string) => new Date(new Date(iso).getTime() + 12 * 3_600_000).toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });
const shortDate = (iso: string) => new Date(iso).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/**
 * Everything the VM sent this month (server/src/metrics/egress.ts), read from its network card, against the 200 GiB of
 * Standard egress Google gives free each month. Replaced the bill estimate (2026-11): direct from the VM, without
 * Cloudflare's proxy, nothing here is paid, so what matters is how far from the free allowance it stays, and whether
 * the orange cloud is back on (then the same bytes are paid Carrier Peering egress again).
 */
function EgressCard({ egress }: { egress: OverviewData['egress'] }) {
  const { month, previous } = egress;
  const used = month.total / egress.freeBytes;
  const projectedShare = egress.projected / egress.freeBytes;
  const allFree = egress.freeTier.every((check) => check.ok);
  // The last 14 WIB days, empty ones as zero, once the card has been read at all.
  const byDay = new Map(egress.daily.map((row) => [row.day, row.tx]));
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - 13);
  const dailyPoints14: TrendPoint[] = Array.from({ length: 14 }, (_, i) => {
    const date = new Date(start);
    date.setDate(start.getDate() + i);
    const key = localDay(date);
    return { x: key.slice(5), detail: dayName(key), value: byDay.get(key) ?? 0 };
  });
  return (
    <div className={styles.card}>
      <h2 className={styles.cardTitle}>Data keluar VM · {billMonth(month.start)}</h2>
      {egress.cloudflare.active ? (
        <p className={styles.error}>
          Awan oranye Cloudflare terdeteksi (terakhir {timeAgo(egress.cloudflare.seenAt as string)}). Selama lewat proxy Cloudflare, data keluar tidak masuk
          jatah gratis dan ditagih Google. Matikan di DNS Cloudflare kalau bukan sedang darurat.
        </p>
      ) : (
        <div className={styles.row}>
          <span>Jalur</span>
          <span className={styles.badge}>langsung ke VM · gratis</span>
        </div>
      )}
      <div className={styles.row}>
        <span>
          Jatah gratis {formatBytes(egress.freeBytes)}/bulan · terpakai <strong>{quotaPercent(month.total, egress.freeBytes)}</strong>
        </span>
        <span className={styles.rowValue}>
          {formatBytes(month.total)} / {formatBytes(egress.freeBytes)}
        </span>
      </div>
      <div className={styles.meter}>
        <div
          className={`${styles.meterFill} ${used > 0.9 ? styles.meterDanger : used > 0.7 || projectedShare > 1 ? styles.meterWarn : ''}`}
          style={{ width: `${Math.min(100, Math.max(used * 100, used > 0 ? 1 : 0))}%` }}
        />
      </div>
      <div className={styles.grid}>
        <Stat icon="pulse" label="Sejauh ini" value={formatBytes(month.total)} sub={`${quotaPercent(month.total, egress.freeBytes)} dari jatah gratis`} />
        <Stat
          icon="clock"
          label="Perkiraan akhir bulan"
          value={formatBytes(egress.projected)}
          sub={`${quotaPercent(egress.projected, egress.freeBytes)} · laju ±${formatBytes(egress.perDay)}/hari (7 hari)`}
        />
        <Stat
          icon="pulse"
          label="Hari ini (WIB)"
          value={egress.today ? formatBytes(egress.today.tx) : '-'}
          sub={egress.yesterday ? `kemarin ${formatBytes(egress.yesterday.tx)}` : 'belum diukur'}
        />
        <Stat
          icon="queue"
          label="Bulan lalu"
          value={formatBytes(previous.total)}
          sub={previous.measured ? quotaPercent(previous.total, egress.freeBytes) : 'hitungan server (audio & video)'}
        />
      </div>
      <p className={styles.muted}>Rincian bulan ini{month.measured ? '' : ' (audio & video saja, VM belum diukur)'}</p>
      <KindSplit values={month.byKind} format={formatBytes} other={month.measured ? { label: 'Lain-lain', value: month.other } : undefined} />
      {month.measured && (
        <p className={styles.muted}>
          Lain-lain: jawaban API (cari, lirik, Jam), file aplikasi setelah update, playlist HLS, koneksi Jam/Connect, dan enkripsi TLS.
        </p>
      )}
      {month.measured && (
        <div className={styles.row}>
          <span>Data masuk ke VM bulan ini (unduhan dari YouTube, dll.)</span>
          <span className={styles.rowValue}>{formatBytes(month.vmRx)} · gratis</span>
        </div>
      )}
      {egress.daily.length > 0 && (
        <>
          <p className={styles.muted}>Data keluar VM per hari, 14 hari terakhir</p>
          <TrendChart data={dailyPoints14} formatValue={formatBytes} ariaLabel="Data keluar VM per hari, 14 hari terakhir" />
          <ChartFigures points={dailyPoints14} />
        </>
      )}
      {egress.freeTier.map((check) => (
        <div key={check.label} className={styles.row}>
          <span>{check.label}</span>
          <span className={check.ok ? styles.badge : styles.badgeOff}>
            {check.ok ? `aman · ${formatBytes(check.detail)}` : `di luar free tier · ${formatBytes(check.detail)}`}
          </span>
        </div>
      ))}
      {!allFree && <p className={styles.error}>Ada syarat free tier yang tidak terpenuhi: VM atau disknya bisa ikut ditagih. Cek di Google Cloud Console.</p>}
      <p className={styles.muted}>
        {egress.measuredSince
          ? `Diukur dari kartu jaringan VM${egress.iface ? ` (${egress.iface})` : ''} sejak ${shortDate(egress.measuredSince)}, sama dengan yang dihitung Google. Sebelum itu memakai hitungan server (audio & video saja).`
          : 'Kartu jaringan VM belum terbaca, jadi angka di atas hanya audio & video yang dihitung server (data keluar sebenarnya sedikit lebih besar).'}{' '}
        Bulan dipotong menurut waktu Pacific seperti Google (mulai tanggal 1 sekitar pukul 14.00 atau 15.00 WIB). Jatah 200 GiB berlaku untuk seluruh akun
        billing.
      </p>
    </div>
  );
}

export function Overview({ onOpenUsage }: { onOpenUsage: () => void }) {
  const { data, error } = useAdminData(adminApi.overview, REFRESH_MS);
  const usage = useAdminData(() => adminApi.usage(14), REFRESH_MS * 4);
  if (error) return <p className={styles.error}>{error}</p>;
  if (!data) return <p className={styles.muted}>Memuat…</p>;
  // Same days as the server grouped them (this browser's timezone), each the total of every kind.
  const points: TrendPoint[] = dailyPoints(usage.data?.series ?? [], 14, 'bytes').map((point) => ({
    x: point.x,
    detail: point.detail,
    value: point.values.song + point.values.podcast + point.values.video,
  }));

  return (
    <>
      <Section title="Pengguna">
        <Stat icon="users" label="Pengguna" value={String(data.users)} sub={`${data.activeUsers} aktif 15 mnt terakhir${data.disabled ? ` · ${data.disabled} nonaktif` : ''}`} />
        <Stat icon="devices" label="Perangkat online" value={String(data.onlineDevices)} sub={`${data.sessions} sesi masuk`} />
        <Stat icon="pulse" label="Ruang Jam aktif" value={String(data.jamRooms)} />
        <Stat icon="wifi-off" label="Login terkunci" value={String(data.locked)} sub="sementara diblokir" />
      </Section>

      <section className={styles.section}>
        <h3 className={styles.sectionLabel}>Hari ini · dibanding kemarin (WIB)</h3>
        <div className={styles.grid}>
          <Stat
            icon="clock"
            label="Waktu dengar"
            value={formatListen(data.today.songSec + data.today.podcastSec)}
            sub={`kemarin ${formatListen(data.yesterday.songSec + data.yesterday.podcastSec)} · podcast ${formatListen(data.today.podcastSec)}`}
          />
          <Stat
            icon="queue"
            label="Lagu & episode diputar"
            value={data.today.plays.toLocaleString('id-ID')}
            sub={`kemarin ${data.yesterday.plays.toLocaleString('id-ID')}`}
          />
          <Stat
            icon="pulse"
            label="Data hari ini"
            value={formatBytes(data.today.songBytes + data.today.podcastBytes + data.today.videoBytes)}
            sub={`kemarin ${formatBytes(data.yesterday.songBytes + data.yesterday.podcastBytes + data.yesterday.videoBytes)}`}
          />
          <Stat
            icon="speaker"
            label="Sedang mendengarkan"
            value={String(data.listeningNow.length)}
            sub={data.listeningNow.length ? data.listeningNow.map((row) => row.username).join(', ') : 'tidak ada'}
          />
        </div>
        <div className={styles.card}>
          <h2 className={styles.cardTitle}>Data hari ini per jenis</h2>
          <KindSplit values={{ song: data.today.songBytes, podcast: data.today.podcastBytes, video: data.today.videoBytes }} format={formatBytes} />
          <div className={styles.actions}>
            <button type="button" className={styles.btn} onClick={onOpenUsage}>
              Rincian pemakaian per pengguna
            </button>
          </div>
        </div>
      </section>

      <Section title="Pemutaran">
        <Stat
          icon="refresh"
          label="Resolve rata-rata"
          value={data.resolve.avgMs === null ? 'Belum ada data' : ms(data.resolve.avgMs)}
          sub={data.resolve.avgMs === null ? '1 jam terakhir sepi' : `p95 ${ms(data.resolve.p95Ms as number)} · terlama ${ms(data.resolve.maxMs as number)}`}
        />
        <Stat icon="queue" label="Resolve 1 jam terakhir" value={String(data.resolve.count)} sub={`${data.resolve.failures} gagal`} />
        <Stat icon="clock" label="Antrean yt-dlp" value={String(data.resolve.queue.pending)} sub={`${data.resolve.queue.active} sedang berjalan`} />
        <AccountStat account={data.resolve.account} />
      </Section>
      {data.resolve.account?.resting && (
        <p className={styles.error}>
          Akun YouTube cadangan ditolak YouTube (cookies kedaluwarsa atau akunnya ditandai). Lagu yang ditolak tanpa akun akan gagal sampai cookies diganti:
          ekspor ulang ke youtube-account/cookies.txt di server, tanpa perlu restart. Langkahnya di DEPLOY.md.
        </p>
      )}

      <section className={styles.section}>
        <h3 className={styles.sectionLabel}>Data keluar</h3>
        <EgressCard egress={data.egress} />
        <div className={styles.grid}>
          <Stat icon="pulse" label="Audio & video hari ini" value={formatBytes(data.todayBytes)} sub="dikirim server" />
          <Stat icon="pulse" label="Audio & video 30 hari" value={formatBytes(data.monthBytes)} sub="dikirim server" />
        </div>
        <div className={styles.card}>
          <h2 className={styles.cardTitle}>Audio & video dikirim server · 14 hari</h2>
          <TrendChart data={points} formatValue={formatBytes} ariaLabel="Pemakaian bandwidth 14 hari terakhir" />
          <ChartFigures points={points} />
        </div>
      </section>
    </>
  );
}

// Rolling in-memory history for the live monitoring sparklines below — module-level so it survives switching tabs
// within the same console session, and resets on reload (no backend metrics history exists to draw from otherwise).
const MAX_SAMPLES = 60; // ~30 min at the 30s poll interval
const ramHistory: TrendPoint[] = [];
const loadHistory: TrendPoint[] = [];

function pushSample(list: TrendPoint[], value: number): void {
  const x = new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
  const last = list[list.length - 1];
  if (last && last.x === x) {
    last.value = value; // at most one sample per minute shown
    return;
  }
  list.push({ x, value, detail: x });
  while (list.length > MAX_SAMPLES) list.shift();
}

function statusClass(fraction: number): string {
  return fraction > 0.9 ? styles.meterDanger : fraction > 0.75 ? styles.meterWarn : '';
}

function Meter({ fraction }: { fraction: number }) {
  const clamped = Math.min(Math.max(fraction, 0), 1);
  return (
    <div className={styles.meter}>
      <div className={`${styles.meterFill} ${statusClass(clamped)}`} style={{ width: `${clamped * 100}%` }} />
    </div>
  );
}

/** A live metric: current value, a status pill (Normal/Tinggi/Kritis), and a rolling sparkline. */
function Monitor({ title, valueLabel, fraction, history }: { title: string; valueLabel: string; fraction: number; history: TrendPoint[] }) {
  const level = fraction > 0.9 ? 'Kritis' : fraction > 0.75 ? 'Tinggi' : 'Normal';
  const levelClass = fraction > 0.9 ? styles.badgeOff : fraction > 0.75 ? styles.badgeWarn : styles.badge;
  return (
    <div className={styles.monitorCard}>
      <div className={styles.monitorHead}>
        <span className={styles.monitorTitle}>{title}</span>
        <span className={levelClass}>{level}</span>
      </div>
      <span className={styles.monitorValue}>{valueLabel}</span>
      <TrendChart data={history} formatValue={percent} ariaLabel={`Riwayat ${title}`} mini />
    </div>
  );
}

export function SystemPanel() {
  const { data, error } = useAdminData(adminApi.system, REFRESH_MS);
  // ramHistory/loadHistory are plain arrays (module-level, not React state — they must survive switching tabs), so
  // mutating them does not by itself trigger a re-render: without this, the sparkline stayed on "Belum ada data"
  // until the *next* 30s poll happened to change `data` for an unrelated reason.
  const [, forceRerender] = useState(0);

  useEffect(() => {
    if (!data) return;
    const ramFraction = (data.host.totalBytes - data.host.availableBytes) / Math.max(data.host.totalBytes, 1);
    const loadFraction = data.host.load[0] / Math.max(data.host.cpus, 1);
    pushSample(ramHistory, ramFraction * 100);
    pushSample(loadHistory, Math.min(loadFraction * 100, 200));
    forceRerender((tick) => tick + 1);
  }, [data]);

  if (error) return <p className={styles.error}>{error}</p>;
  if (!data) return <p className={styles.muted}>Memuat…</p>;
  const usedMem = data.host.totalBytes - data.host.availableBytes;
  const usedDisk = data.disk ? data.disk.totalBytes - data.disk.freeBytes : 0;
  const ramFraction = usedMem / Math.max(data.host.totalBytes, 1);
  const loadFraction = data.host.load[0] / Math.max(data.host.cpus, 1);

  return (
    <>
      <section className={styles.section}>
        <h3 className={styles.sectionLabel}>Pemantauan langsung · diperbarui tiap 30 dtk</h3>
        <div className={styles.monitorGrid}>
          <Monitor title="RAM" valueLabel={`${percent(ramFraction * 100)} · ${formatBytes(usedMem)} / ${formatBytes(data.host.totalBytes)}`} fraction={ramFraction} history={ramHistory} />
          <Monitor title="Beban CPU (1 mnt)" valueLabel={`${percent(loadFraction * 100)} · ${data.host.load[0].toFixed(2)} dari ${data.host.cpus} inti`} fraction={loadFraction} history={loadHistory} />
        </div>
      </section>

      <div className={styles.card}>
        <h2 className={styles.cardTitle}>Server</h2>
        <div className={styles.row}>
          <span>RAM terpakai</span>
          <span className={styles.rowValue}>
            {formatBytes(usedMem)} dari {formatBytes(data.host.totalBytes)} ({percent(ramFraction * 100)})
          </span>
        </div>
        <Meter fraction={ramFraction} />
        <div className={styles.row}>
          <span>Swap terpakai</span>
          <span className={styles.rowValue}>
            {formatBytes(data.host.swapUsedBytes)}
            {data.host.swapTotalBytes > 0 && ` dari ${formatBytes(data.host.swapTotalBytes)} (${percent((data.host.swapUsedBytes / data.host.swapTotalBytes) * 100)})`}
          </span>
        </div>
        {data.host.swapTotalBytes > 0 && <Meter fraction={data.host.swapUsedBytes / data.host.swapTotalBytes} />}
        <div className={styles.row}>
          <span>Beban CPU (1 / 5 / 15 mnt) · {data.host.cpus} inti</span>
          <span className={styles.rowValue}>
            {data.host.load.map((value) => `${value.toFixed(2)} (${percent((value / Math.max(data.host.cpus, 1)) * 100)})`).join(' · ')}
          </span>
        </div>
        {data.disk && (
          <>
            <div className={styles.row}>
              <span>Disk</span>
              <span className={styles.rowValue}>
                {formatBytes(usedDisk)} dari {formatBytes(data.disk.totalBytes)} ({percent((usedDisk / Math.max(data.disk.totalBytes, 1)) * 100)})
              </span>
            </div>
            <Meter fraction={usedDisk / Math.max(data.disk.totalBytes, 1)} />
          </>
        )}
        <div className={styles.row}>
          <span>Server menyala</span>
          <span className={styles.rowValue}>{duration(data.host.uptimeSec)}</span>
        </div>
      </div>
      {data.audioCache && (
        <div className={styles.card}>
          <h2 className={styles.cardTitle}>Cache lagu di disk server</h2>
          <div className={styles.row}>
            <span>{data.audioCache.files.toLocaleString('id-ID')} file lagu</span>
            <span className={styles.rowValue}>
              {formatBytes(data.audioCache.bytes)} dari batas {formatBytes(data.audioCache.maxBytes)} (
              {percent((data.audioCache.bytes / Math.max(data.audioCache.maxBytes, 1)) * 100)})
            </span>
          </div>
          <Meter fraction={data.audioCache.bytes / Math.max(data.audioCache.maxBytes, 1)} />
          <p className={styles.muted}>
            Lagu di sini diputar langsung dari disk VM, tanpa yt-dlp dan tanpa unduh ulang dari YouTube. Penuh: yang paling lama tak diputar dihapus duluan.
          </p>
        </div>
      )}
      <div className={styles.card}>
        <h2 className={styles.cardTitle}>Aplikasi (backend)</h2>
        <div className={styles.row}>
          <span>Memori proses</span>
          <span className={styles.rowValue}>
            {formatBytes(data.process.rssBytes)} (heap {formatBytes(data.process.heapUsedBytes)})
          </span>
        </div>
        <div className={styles.row}>
          <span>Berjalan sejak</span>
          <span className={styles.rowValue}>
            {duration(data.process.uptimeSec)} · Node {data.process.node}
          </span>
        </div>
      </div>
      <div className={styles.card}>
        <h2 className={styles.cardTitle}>Database · {formatBytes(data.database.sizeBytes)}</h2>
        {data.database.tables.map((table) => (
          <div key={table.name} className={styles.row}>
            <span>{table.name}</span>
            <span className={styles.rowValue}>
              {formatBytes(table.bytes)} · ±{table.rows.toLocaleString('id-ID')} baris
            </span>
          </div>
        ))}
      </div>
      <SystemHistory />
    </>
  );
}

const EVENT_LABELS: Record<string, string> = {
  login_ok: 'Masuk',
  login_failed: 'Gagal masuk',
  login_locked: 'Percobaan saat terkunci',
  password_changed: 'Sandi diganti',
  password_change_failed: 'Gagal ganti sandi',
  admin_user_created: 'Pengguna dibuat',
  admin_password_reset: 'Sandi direset',
  admin_user_updated: 'Pengguna diubah',
  admin_signed_out: 'Dikeluarkan dari semua perangkat',
  admin_user_deleted: 'Pengguna dihapus',
  admin_unlock: 'Kunci dibuka',
};

export function SecurityPanel() {
  const { data, error, reload } = useAdminData(adminApi.audit, REFRESH_MS);
  return (
    <>
      {error && <p className={styles.error}>{error}</p>}
      <div className={styles.card}>
        <h2 className={styles.cardTitle}>Sedang terkunci</h2>
        {(data?.locked ?? []).length === 0 && <p className={styles.muted}>Tidak ada. 5 kali salah sandi mengunci pasangan IP + pengguna selama 15 menit.</p>}
        {(data?.locked ?? []).map((lock) => (
          <div key={lock.key} className={styles.row}>
            <span>{lock.key}</span>
            <span className={styles.rowValue}>
              {Math.ceil(lock.retryAfterSec / 60)} mnt{' '}
              <button type="button" className={styles.btn} onClick={() => void adminApi.unlock(lock.key).then(reload)}>
                Buka
              </button>
            </span>
          </div>
        ))}
      </div>
      <div className={styles.card}>
        <h2 className={styles.cardTitle}>Aktivitas terbaru</h2>
        <div className={styles.events}>
          {(data?.events ?? []).map((event) => (
            <div key={event.id} className={styles.event}>
              <span className={event.event.includes('failed') || event.event.includes('locked') ? styles.eventBad : undefined}>
                {EVENT_LABELS[event.event] ?? event.event}
                {event.username ? ` · ${event.username}` : ''}
              </span>
              <span className={styles.rowValue}>{timeAgo(event.at)}</span>
              <span className={styles.eventMeta}>{[event.ip, event.detail].filter(Boolean).join(' · ')}</span>
            </div>
          ))}
        </div>
      </div>
    </>
  );
}

const REPORT_LABELS: Record<string, string> = {
  system_pause: 'Dijeda oleh sistem',
  system_pause_recovered: 'Dijeda sistem, lanjut lagi',
  system_pause_stopped: 'Dijeda sistem, lagu berhenti',
  error_while_paused: 'Error saat dijeda, menunggu diputar lagi',
  background_retry: 'Gagal di background, terus dicoba',
  background_recovered: 'Pulih di background',
  background_failed: 'Masih gagal saat app dibuka',
  killed_in_background: 'App dimatikan sistem saat memutar',
  stopped_silently: 'Berhenti diam-diam di background',
  frozen_in_background: 'Halaman dibekukan di background',
  session_hold: 'Ditahan sesi akun',
  takeover_pause: 'Dijeda perangkat lain',
  became_remote: 'Jadi remote perangkat lain',
};

/** Playback trouble the devices reported themselves (screen off, another app in front). Kept in the server's memory only. */
export function PlaybackPanel() {
  const { data, error, reload } = useAdminData(adminApi.playbackReports, REFRESH_MS);
  const reports = data ?? [];
  return (
    <>
      {error && <p className={styles.error}>{error}</p>}
      <div className={styles.card}>
        <h2 className={styles.cardTitle}>Laporan pemutaran</h2>
        <p className={styles.muted}>
          Dikirim otomatis oleh perangkat saat musik terganggu ketika layar mati atau app lain di depan. Disimpan di memori server (200 terbaru), hilang saat
          server dimulai ulang.
        </p>
        {reports.length === 0 && <p className={styles.muted}>Belum ada laporan.</p>}
        {reports.length > 0 && (
          <div className={styles.events}>
            {reports.map((report) => (
              <div key={`${report.at}-${report.username}-${report.event}`} className={styles.event}>
                <span className={report.event === 'background_recovered' || report.event === 'system_pause_recovered' ? undefined : styles.eventBad}>
                  {REPORT_LABELS[report.event] ?? report.event} · {report.username}
                </span>
                <span className={styles.rowValue}>{timeAgo(new Date(report.at).toISOString())}</span>
                <details className={styles.eventMeta}>
                  <summary>{report.detail.split('\n')[0]}</summary>
                  <pre className={styles.reportDetail}>{`${report.device}\n${report.detail}`}</pre>
                </details>
              </div>
            ))}
          </div>
        )}
        {reports.length > 0 && (
          <button type="button" className={styles.btn} onClick={() => void adminApi.clearPlaybackReports().then(reload)}>
            Bersihkan
          </button>
        )}
      </div>
    </>
  );
}
