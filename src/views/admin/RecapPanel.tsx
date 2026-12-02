import { useEffect, useState } from 'react';
import { Switch } from '../../components/Switch/Switch';
import { useToast } from '../../components/Toast/ToastProvider';
import { adminApi, type RecapAdminState, type RecapSettings } from './adminApi';
import styles from './AdminView.module.css';
import recapStyles from './RecapPanel.module.css';

/**
 * Rekap Suwwara's schedule: on/off, the days of the month the Home banner shows (a run like 28 to 7 goes over the
 * month's end), which month it is about (auto: the month ending, then the month just ended), which months' recaps
 * show, and "Tampilkan sekarang" outside the schedule. Listening is counted either
 * way. Only counts are shown here, never what anyone played. Admin console text stays Indonesian only (CLAUDE.md #12).
 */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const MONTH_NAMES = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
// The suggested schedule: around every turn of the month, the 28th (February has one too) to the 7th.
const MONTHLY: Omit<RecapSettings, 'enabled' | 'forceShow'> = { months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], fromDay: 28, toDay: 7, showMonth: 'auto' };
const SHOW_OPTIONS: Array<{ value: RecapSettings['showMonth']; title: string; sub: string }> = [
  { value: 'auto', title: 'Otomatis', sub: 'bulan yang sedang berakhir, lalu yang baru lewat' },
  { value: 'previous', title: 'Bulan sebelumnya', sub: 'selalu yang sudah lengkap' },
  { value: 'current', title: 'Bulan berjalan', sub: 'selalu yang sejauh ini' },
];

const monthLabel = (month: string) => `${MONTH_NAMES[Number(month.slice(5)) - 1]} ${month.slice(0, 4)}`;

function statusText(state: RecapAdminState): string {
  const { window, settings } = state;
  if (window.open) return settings.forceShow ? 'Tampil sekarang (di luar jadwal, lewat "Tampilkan sekarang").' : 'Tampil sesuai jadwal.';
  if (window.reason === 'off') return 'Rekap dimatikan. Lagu tetap dicatat, jadi rekap lengkap saat dinyalakan lagi.';
  if (window.reason === 'month') return `Rekap ${monthLabel(window.month)} tidak dicentang di "Rekap bulan".`;
  return `Di luar tanggal tampil (${settings.fromDay} sampai ${settings.toDay}).`;
}

export function RecapPanel() {
  const { showToast } = useToast();
  const [state, setState] = useState<RecapAdminState | null>(null);
  const [draft, setDraft] = useState<RecapSettings | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void adminApi
      .recap()
      .then((loaded) => {
        setState(loaded);
        setDraft(loaded.settings);
      })
      .catch(() => showToast('Pengaturan rekap gagal dimuat.', { type: 'error' }));
  }, [showToast]);

  if (!state || !draft) return <p className={styles.muted}>Memuat...</p>;

  const dirty = JSON.stringify(draft) !== JSON.stringify(state.settings);
  const update = (patch: Partial<RecapSettings>) => setDraft({ ...draft, ...patch });
  const toggleMonth = (month: number) =>
    update({ months: draft.months.includes(month) ? draft.months.filter((m) => m !== month) : [...draft.months, month].sort((a, b) => a - b) });
  const dayInput = (value: string) => Math.min(31, Math.max(1, Number(value) || 1));

  const save = async (settings: RecapSettings) => {
    setSaving(true);
    try {
      const saved = await adminApi.saveRecap(settings);
      setState(saved);
      setDraft(saved.settings);
      showToast('Pengaturan rekap disimpan. Banner di HP ikut berubah dalam 10 menit.');
    } catch (error) {
      showToast((error as Error).message || 'Gagal menyimpan.', { type: 'error' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <h3 className={styles.sectionLabel}>Hari ini</h3>
      <section className={styles.card}>
        <div className={styles.row}>
          <span>Banner Rekap di Beranda</span>
          <span className={state.window.open ? styles.badge : styles.badgeOff}>{state.window.open ? 'Tampil' : 'Tidak tampil'}</span>
        </div>
        <div className={styles.row}>
          <span>Rekap yang ditampilkan</span>
          <span className={styles.rowValue}>{monthLabel(state.window.month)}</span>
        </div>
        <div className={styles.row}>
          <span>Pendengar dengan rekap siap</span>
          <span className={styles.rowValue}>
            {state.ready} dari {state.listeners}
          </span>
        </div>
        <p className={styles.muted}>{statusText(state)} Rekap siap = minimal 3 lagu dan 15 menit di bulan itu.</p>
      </section>

      <h3 className={styles.sectionLabel}>Pengaturan</h3>
      <section className={styles.card}>
        <div className={styles.row}>
          <span>
            Rekap Suwwara
            <br />
            <span className={styles.muted}>Mati: banner hilang untuk semua orang. Lagu tetap dicatat.</span>
          </span>
          <Switch checked={draft.enabled} onChange={(enabled) => update({ enabled })} ariaLabel="Rekap Suwwara" />
        </div>
        <div className={styles.row}>
          <span>
            Tampilkan sekarang
            <br />
            <span className={styles.muted}>Muncul untuk semua orang di luar jadwal, sampai dimatikan lagi.</span>
          </span>
          <Switch checked={draft.forceShow} onChange={(forceShow) => update({ forceShow })} ariaLabel="Tampilkan sekarang" />
        </div>

        <div className={recapStyles.block}>
          <span className={recapStyles.label}>Isi rekap</span>
          <div className={recapStyles.segmented} role="radiogroup" aria-label="Isi rekap">
            {SHOW_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={draft.showMonth === option.value}
                className={[recapStyles.segment, draft.showMonth === option.value ? recapStyles.segmentOn : ''].join(' ')}
                onClick={() => update({ showMonth: option.value })}
              >
                {option.title}
                <span className={recapStyles.segmentSub}>{option.sub}</span>
              </button>
            ))}
          </div>
        </div>

        <div className={recapStyles.block}>
          <span className={recapStyles.label}>Tanggal tampil (setiap bulan yang dipilih)</span>
          <div className={recapStyles.days}>
            <label className={recapStyles.day}>
              dari
              <input className={styles.input} type="number" min={1} max={31} value={draft.fromDay} onChange={(event) => update({ fromDay: dayInput(event.target.value) })} />
            </label>
            <label className={recapStyles.day}>
              sampai
              <input className={styles.input} type="number" min={1} max={31} value={draft.toDay} onChange={(event) => update({ toDay: dayInput(event.target.value) })} />
            </label>
          </div>
          <span className={styles.muted}>
            {draft.fromDay > draft.toDay
              ? `Melewati akhir bulan: tanggal ${draft.fromDay} sampai akhir bulan, lalu tanggal 1 sampai ${draft.toDay} bulan berikutnya.`
              : 'Tanggal 31 di bulan yang lebih pendek berarti sampai akhir bulan. Isi "dari" lebih besar dari "sampai" (misalnya 28 sampai 7) untuk melewati akhir bulan.'}
          </span>
        </div>

        <div className={recapStyles.block}>
          <span className={recapStyles.label}>Rekap bulan</span>
          <div className={recapStyles.months}>
            {MONTHS.map((name, index) => (
              <button
                key={name}
                type="button"
                aria-pressed={draft.months.includes(index + 1)}
                className={[recapStyles.month, draft.months.includes(index + 1) ? recapStyles.monthOn : ''].join(' ')}
                onClick={() => toggleMonth(index + 1)}
              >
                {name}
              </button>
            ))}
          </div>
          <div className={styles.actions}>
            <button type="button" className={styles.btn} onClick={() => update({ months: MONTHLY.months })}>
              Semua bulan
            </button>
            <button type="button" className={styles.btn} onClick={() => update({ months: [] })}>
              Kosongkan
            </button>
          </div>
          <span className={styles.muted}>Rekap bulan yang dicentang saja yang muncul. Contoh: hanya Desember dicentang, maka rekap hanya keluar untuk Desember (28 Desember sampai 7 Januari pada jadwal bawaan).</span>
        </div>

        <div className={styles.actions}>
          <button type="button" className={[styles.btn, styles.btnPrimary].join(' ')} disabled={!dirty || saving} onClick={() => void save(draft)}>
            {saving ? 'Menyimpan...' : 'Simpan'}
          </button>
          <button type="button" className={styles.btn} disabled={saving} onClick={() => setDraft({ ...draft, ...MONTHLY })}>
            Jadwal bawaan (tanggal 28 sampai 7, otomatis)
          </button>
          {dirty && (
            <button type="button" className={styles.btn} disabled={saving} onClick={() => setDraft(state.settings)}>
              Batal
            </button>
          )}
        </div>
      </section>
    </>
  );
}
