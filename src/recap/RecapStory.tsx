import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react';
import { Icon } from '../components/Icon/Icon';
import { useToast } from '../components/Toast/ToastProvider';
import { intlLocale, useLocale, useT, type Translate } from '../i18n/i18n';
import { useUiStore } from '../stores/uiStore';
import { loadRecap, type Recap, type RecapResponse } from './recapApi';
import { isRecapMuted, isRecapSoundtrackOn, playRecapTrack, setRecapMuted, soundtrackPlan, stopRecapSoundtrack } from './recapSoundtrack';
import { listeningPersona, monthLabel } from './recapText';
import { motionFor, themeStyle, type CardKey } from './recapTheme';
import { buildRecapCard, shareRecapCard } from './shareCard';
import styles from './RecapStory.module.css';

/**
 * Rekap Suwwara: the month in review as full-screen story cards, over everything (like the video theater).
 *
 * - Scrolls (one card per screen, snapping), and also taps through like a story: the right of the screen goes on, the
 *   left goes back; arrow keys and Space on a keyboard; Escape or the system Back closes (useBackNavigation).
 * - Each card's moving background is a few big soft gradients that only translate and scale (compositor work, no
 *   blur filter), and only the card on screen animates: the rest are paused, so a phone stays cool.
 * - Loaded on first open (its own chunk, see RecapLayer), so the app does not carry it otherwise.
 */
export function RecapStory({ month }: { month: string }) {
  const t = useT();
  const closeRecap = useUiStore((state) => state.closeRecap);
  // Stopped here, inside the tap, so the player's resume counts as the listener's own action (iPhone).
  const close = useCallback(() => {
    stopRecapSoundtrack();
    closeRecap();
  }, [closeRecap]);
  const openRecap = useUiStore((state) => state.openRecap);
  const [state, setState] = useState<{ month: string; data: RecapResponse | null; failed: boolean }>({ month, data: null, failed: false });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    loadRecap(month)
      .then((data) => !cancelled && setState({ month, data, failed: false }))
      .catch(() => !cancelled && setState({ month, data: null, failed: true }));
    return () => {
      cancelled = true;
    };
  }, [month, attempt]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [close]);

  const current = state.month === month ? state : { month, data: null, failed: false };

  return (
    <div className={styles.overlay} role="dialog" aria-modal="true" aria-label={t('Rekap Suwwara')}>
      {current.data ? (
        current.data.recap?.ready ? (
          <Slides key={current.data.recap.month} recap={current.data.recap} months={current.data.months} onPickMonth={openRecap} onClose={close} />
        ) : current.data.recap ? (
          <Waiting recap={current.data.recap} onClose={close} />
        ) : (
          <Closed onClose={close} />
        )
      ) : (
        <div className={[styles.slide, styles.themeIntro, styles.center].join(' ')} data-on="">
          <Backdrop />
          {current.failed ? (
            <div className={styles.message}>
              <p className={styles.kicker}>{t('Rekap belum bisa dibuka')}</p>
              <button type="button" className={styles.primaryButton} onClick={() => setAttempt((value) => value + 1)}>
                {t('Coba lagi')}
              </button>
            </div>
          ) : (
            <div className={styles.message}>
              <span className={styles.loader} aria-hidden="true" />
              <p className={styles.kicker}>{t('Menyiapkan rekapmu...')}</p>
            </div>
          )}
          <CloseButton onClose={close} />
        </div>
      )}
    </div>
  );
}

function CloseButton({ onClose }: { onClose: () => void }) {
  const t = useT();
  return (
    <button type="button" className={styles.close} onClick={onClose} aria-label={t('Tutup')}>
      <Icon name="close" size={20} />
    </button>
  );
}

/** Three slow gradients behind a card; the theme class on the card picks their colours. */
function Backdrop({ image }: { image?: string | null }) {
  return (
    <div className={styles.backdrop} aria-hidden="true">
      {image && <img className={styles.backdropImage} src={image} alt="" decoding="async" />}
      <span className={[styles.blob, styles.blobA].join(' ')} />
      <span className={[styles.blob, styles.blobB].join(' ')} />
      <span className={[styles.blob, styles.blobC].join(' ')} />
      <span className={styles.grain} />
    </div>
  );
}

/** Not enough heard this month yet for a story worth telling. */
function Waiting({ recap, onClose }: { recap: Recap; onClose: () => void }) {
  const t = useT();
  const locale = useLocale();
  return (
    <div className={[styles.slide, styles.themeIntro, styles.center].join(' ')} style={themeStyle(recap.month, 'intro')} data-on="">
      <Backdrop />
      <div className={styles.message}>
        <p className={styles.kicker}>{monthLabel(recap.month, locale)}</p>
        <h2 className={styles.headline}>{t('Rekapmu masih dikumpulkan')}</h2>
        <p className={styles.sub}>{t('Dengarkan beberapa lagu lagi, nanti rekap bulan ini muncul di Beranda.')}</p>
        <button type="button" className={styles.primaryButton} onClick={onClose}>
          {t('Oke')}
        </button>
      </div>
      <CloseButton onClose={onClose} />
    </div>
  );
}

/** The admin's schedule has the recap off right now (it was on when the banner was drawn). */
function Closed({ onClose }: { onClose: () => void }) {
  const t = useT();
  return (
    <div className={[styles.slide, styles.themeIntro, styles.center].join(' ')} data-on="">
      <Backdrop />
      <div className={styles.message}>
        <h2 className={styles.headline}>{t('Rekap sedang tidak dibuka')}</h2>
        <p className={styles.sub}>{t('Nanti muncul lagi di Beranda saat waktunya tiba.')}</p>
        <button type="button" className={styles.primaryButton} onClick={onClose}>
          {t('Oke')}
        </button>
      </div>
      <CloseButton onClose={onClose} />
    </div>
  );
}

interface SlideDef {
  key: CardKey;
  theme: string;
  image?: string | null;
  body: ReactNode;
}

function Slides({ recap, months, onPickMonth, onClose }: { recap: Recap; months: string[]; onPickMonth: (month: string) => void; onClose: () => void }) {
  const t = useT();
  const locale = useLocale();
  const { showToast } = useToast();
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);
  const [sharing, setSharing] = useState(false);
  const [soundOn] = useState(isRecapSoundtrackOn);
  const [muted, setMuted] = useState(isRecapMuted);
  const plan = useMemo(() => soundtrackPlan(recap), [recap]);

  // Drawn once the last card is reached (or on the tap, if it comes first).
  const card = useRef<{ locale: string; file: Promise<File> } | null>(null);
  const prepareCard = useCallback(() => {
    if (!card.current || card.current.locale !== locale) {
      const file = buildRecapCard(recap, locale);
      file.catch(() => {
        card.current = null;
      });
      card.current = { locale, file };
    }
    return card.current.file;
  }, [recap, locale]);

  const share = useCallback(async () => {
    setSharing(true);
    try {
      const result = await shareRecapCard(await prepareCard());
      if (result === 'downloaded') showToast(t('Gambar rekap disimpan'));
    } catch {
      showToast(t('Gambar rekap belum bisa dibuat'));
    } finally {
      setSharing(false);
    }
  }, [prepareCard, showToast, t]);

  const slides = useMemo(() => buildSlides(recap, months, t, locale, { onPickMonth, onShare: share, onClose, sharing }), [recap, months, t, locale, onPickMonth, share, onClose, sharing]);

  // The card on screen: the one more than half visible.
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) setActive(Number((entry.target as HTMLElement).dataset.index));
        }
      },
      { root: scroller, threshold: 0.55 },
    );
    for (const child of scroller.children) observer.observe(child);
    return () => observer.disconnect();
  }, [slides.length]);

  useEffect(() => {
    if (active === slides.length - 1) void prepareCard().catch(() => {});
  }, [active, slides.length, prepareCard]);

  // This month's way of moving the background lights (recapTheme.ts), on top of its own colours per card.
  const { motion, layout } = motionFor(recap.month);
  const motionClass = [styles[`motion-${motion}`], styles[`layout-${layout}`]].join(' ');

  const activeKey = slides[active]?.key;
  useEffect(() => {
    if (activeKey) void playRecapTrack(plan[activeKey] ?? null);
  }, [activeKey, plan]);

  const goTo = useCallback(
    (index: number) => {
      const scroller = scrollerRef.current;
      const target = scroller?.children[Math.max(0, Math.min(index, slides.length - 1))] as HTMLElement | undefined;
      if (!scroller || !target) return;
      const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      scroller.scrollTo({ top: target.offsetTop, behavior: reduce ? 'auto' : 'smooth' });
    },
    [slides.length],
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (['ArrowDown', 'ArrowRight', 'PageDown', ' '].includes(event.key)) {
        event.preventDefault();
        goTo(active + 1);
      } else if (['ArrowUp', 'ArrowLeft', 'PageUp'].includes(event.key)) {
        event.preventDefault();
        goTo(active - 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, goTo]);

  // Story-style taps: the left third goes back, the rest goes on. Buttons and links inside a card keep their own tap.
  const onTap = (event: MouseEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest('button, a')) return;
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const left = event.clientX < scroller.clientWidth / 3;
    goTo(active + (left ? -1 : 1));
  };

  return (
    <>
      <div className={[styles.progress, soundOn ? styles.progressBeside : ''].join(' ')} aria-hidden="true">
        {slides.map((slide, index) => (
          <span key={slide.key} className={[styles.progressBar, index <= active ? styles.progressDone : ''].join(' ')} />
        ))}
      </div>
      {soundOn && (
        <button
          type="button"
          className={styles.sound}
          onClick={() => {
            setRecapMuted(!muted);
            setMuted(!muted);
          }}
          aria-pressed={muted}
          aria-label={muted ? t('Nyalakan suara') : t('Bisukan')}
        >
          <Icon name={muted ? 'volume-mute' : 'volume'} size={20} />
        </button>
      )}
      <CloseButton onClose={onClose} />
      <div ref={scrollerRef} className={[styles.scroller, motionClass].join(' ')} onClick={onTap}>
        {slides.map((slide, index) => (
          <section
            key={slide.key}
            data-index={index}
            data-on={index === active ? '' : undefined}
            className={[styles.slide, slide.theme].join(' ')}
            style={themeStyle(recap.month, slide.key)}
            aria-hidden={index === active ? undefined : true}
          >
            <Backdrop image={slide.image} />
            <div className={styles.content}>{slide.body}</div>
            {index === 0 && (
              <span className={styles.scrollHint} aria-hidden="true">
                <Icon name="chevron-down" size={22} />
              </span>
            )}
          </section>
        ))}
      </div>
    </>
  );
}

/** Counts up to `value` while its card is on screen (from zero each time it comes back, like the rest of the card). */
function CountUp({ value }: { value: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  const locale = useLocale();
  useEffect(() => {
    const element = ref.current;
    const slide = element?.closest('section');
    if (!element || !slide) return;
    const format = new Intl.NumberFormat(intlLocale(locale));
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let frame = 0;
    const run = () => {
      cancelAnimationFrame(frame);
      if (reduce) {
        element.textContent = format.format(value);
        return;
      }
      const start = performance.now();
      const step = (now: number) => {
        const progress = Math.min(1, (now - start) / 1400);
        const eased = 1 - Math.pow(1 - progress, 3);
        element.textContent = format.format(Math.round(value * eased));
        if (progress < 1) frame = requestAnimationFrame(step);
      };
      frame = requestAnimationFrame(step);
    };
    // Re-run whenever the card becomes the one on screen (data-on is set on it).
    const observer = new MutationObserver(() => {
      if (slide.hasAttribute('data-on')) run();
    });
    observer.observe(slide, { attributes: true, attributeFilter: ['data-on'] });
    if (slide.hasAttribute('data-on')) run();
    else element.textContent = format.format(0);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [value, locale]);
  return <span ref={ref} />;
}

/** Fades and lifts in when its card comes on screen, `order` steps after the card's first line. */
function Reveal({ order, children, className, as = 'div' }: { order: number; children: ReactNode; className?: string; as?: 'div' | 'li' }) {
  const Tag = as;
  return (
    <Tag className={[styles.reveal, className ?? ''].join(' ')} style={{ '--order': order } as CSSProperties}>
      {children}
    </Tag>
  );
}

function Cover({ src, round, className }: { src: string | null; round?: boolean; className?: string }) {
  return src ? (
    <img className={[styles.cover, round ? styles.round : '', className ?? ''].join(' ')} src={src} alt="" decoding="async" />
  ) : (
    <span className={[styles.cover, styles.coverEmpty, round ? styles.round : '', className ?? ''].join(' ')}>
      <Icon name="album" size={28} />
    </span>
  );
}

function buildSlides(
  recap: Recap,
  months: string[],
  t: Translate,
  locale: ReturnType<typeof useLocale>,
  actions: { onPickMonth: (month: string) => void; onShare: () => void; onClose: () => void; sharing: boolean },
): SlideDef[] {
  const number = new Intl.NumberFormat(intlLocale(locale));
  const monthName = monthLabel(recap.month, locale, 'name');
  const slides: SlideDef[] = [];
  const [topSong] = recap.topSongs;
  const [topArtist] = recap.topArtists;

  slides.push({
    key: 'intro',
    theme: styles.themeIntro,
    body: (
      <>
        <Reveal order={0}>
          <p className={styles.kicker}>{t('Rekap Suwwara')}</p>
        </Reveal>
        <Reveal order={1}>
          <h1 className={styles.giant}>{monthName}</h1>
        </Reveal>
        <Reveal order={2}>
          <p className={styles.sub}>{recap.inProgress ? t('Bulan ini sejauh ini, dirangkum buat kamu.') : t('Sebulan musikmu, dirangkum buat kamu.')}</p>
        </Reveal>
        {months.length > 1 && (
          <Reveal order={3} className={styles.months}>
            {months.slice(0, 6).map((month) => (
              <button
                key={month}
                type="button"
                className={[styles.monthChip, month === recap.month ? styles.monthChipOn : ''].join(' ')}
                onClick={() => month !== recap.month && actions.onPickMonth(month)}
                aria-pressed={month === recap.month}
              >
                {monthLabel(month, locale, 'short')}
              </button>
            ))}
          </Reveal>
        )}
        <Reveal order={4}>
          <p className={styles.hint}>{t('Geser ke atas atau ketuk untuk lanjut')}</p>
        </Reveal>
      </>
    ),
  });

  slides.push({
    key: 'minutes',
    theme: styles.themeMinutes,
    body: (
      <>
        <Reveal order={0}>
          <p className={styles.kicker}>{recap.inProgress ? t('Bulan ini kamu sudah mendengarkan') : t('Bulan ini kamu mendengarkan')}</p>
        </Reveal>
        <Reveal order={1}>
          <p className={styles.huge}>
            <CountUp value={recap.minutes} />
          </p>
        </Reveal>
        <Reveal order={2}>
          <p className={styles.headline}>{t('menit musik')}</p>
        </Reveal>
        <Reveal order={3} className={styles.stats}>
          <Stat value={number.format(recap.plays)} label={t('kali putar')} />
          <Stat value={number.format(recap.songCount)} label={t('lagu berbeda')} />
          <Stat value={number.format(recap.artistCount)} label={t('artis')} />
        </Reveal>
        {recap.minutes >= 120 && (
          <Reveal order={4}>
            <p className={styles.sub}>{t('Kira-kira {hours} jam. Telingamu kerja keras.', { hours: number.format(Math.round(recap.minutes / 60)) })}</p>
          </Reveal>
        )}
      </>
    ),
  });

  if (topArtist) {
    slides.push({
      key: 'artist',
      theme: styles.themeArtist,
      image: topArtist.image,
      body: (
        <>
          <Reveal order={0}>
            <p className={styles.kicker}>{t('Artis nomor satu-mu')}</p>
          </Reveal>
          <Reveal order={1}>
            <Cover src={topArtist.image} round className={styles.heroCover} />
          </Reveal>
          <Reveal order={2}>
            <h2 className={styles.title}>{topArtist.name}</h2>
          </Reveal>
          <Reveal order={3}>
            <p className={styles.sub}>{t('{minutes} menit bareng mereka bulan ini', { minutes: number.format(topArtist.minutes) })}</p>
          </Reveal>
        </>
      ),
    });
  }

  if (recap.topArtists.length >= 3) {
    slides.push({
      key: 'artists',
      theme: styles.themeArtists,
      body: (
        <>
          <Reveal order={0}>
            <h2 className={styles.headline}>{t('Artis teratasmu')}</h2>
          </Reveal>
          <ol className={styles.rankList}>
            {recap.topArtists.map((artist, index) => (
              <Reveal key={`${artist.id ?? artist.name}`} order={index + 1} as="li" className={styles.rankRow}>
                  <span className={styles.rank}>{index + 1}</span>
                  <Cover src={artist.image} round className={styles.rowCover} />
                  <span className={styles.rowText}>
                    <span className={styles.rowTitle}>{artist.name}</span>
                    <span className={styles.rowSub}>{t('{minutes} menit', { minutes: number.format(artist.minutes) })}</span>
                  </span>
              </Reveal>
            ))}
          </ol>
        </>
      ),
    });
  }

  if (topSong) {
    slides.push({
      key: 'song',
      theme: styles.themeSong,
      image: topSong.image,
      body: (
        <>
          <Reveal order={0}>
            <p className={styles.kicker}>{t('Lagu yang paling sering kamu putar')}</p>
          </Reveal>
          <Reveal order={1}>
            <Cover src={topSong.image} className={[styles.heroCover, styles.spinIn].join(' ')} />
          </Reveal>
          <Reveal order={2}>
            <h2 className={styles.title}>{topSong.title}</h2>
            <p className={styles.artistLine}>{topSong.artist}</p>
          </Reveal>
          <Reveal order={3}>
            <p className={styles.sub}>{t('Diputar {n} kali', { n: topSong.plays })}</p>
          </Reveal>
        </>
      ),
    });
  }

  if (recap.topSongs.length >= 3) {
    slides.push({
      key: 'songs',
      theme: styles.themeSongs,
      body: (
        <>
          <Reveal order={0}>
            <h2 className={styles.headline}>{t('Lagu teratasmu')}</h2>
          </Reveal>
          <ol className={styles.rankList}>
            {recap.topSongs.map((song, index) => (
              <Reveal key={song.id} order={index + 1} as="li" className={styles.rankRow}>
                  <span className={styles.rank}>{index + 1}</span>
                  <Cover src={song.image} className={styles.rowCover} />
                  <span className={styles.rowText}>
                    <span className={styles.rowTitle}>{song.title}</span>
                    <span className={styles.rowSub}>{song.artist}</span>
                  </span>
                  <span className={styles.rowCount}>{t('{n}x', { n: number.format(song.plays) })}</span>
              </Reveal>
            ))}
          </ol>
        </>
      ),
    });
  }

  const peak = recap.hours.reduce((best, value, hour) => (value > recap.hours[best] ? hour : best), 0);
  if (recap.hours[peak] > 0) {
    const persona = listeningPersona(peak);
    const max = recap.hours[peak];
    slides.push({
      key: 'clock',
      theme: styles.themeClock,
      body: (
        <>
          <Reveal order={0}>
            <p className={styles.kicker}>{t('Kamu paling sering dengar musik sekitar jam {hour}', { hour: `${String(peak).padStart(2, '0')}.00` })}</p>
          </Reveal>
          <Reveal order={1}>
            <h2 className={styles.title}>{t(persona.title)}</h2>
          </Reveal>
          <Reveal order={2}>
            <p className={styles.sub}>{t(persona.line)}</p>
          </Reveal>
          <Reveal order={3}>
            <div className={styles.clock}>
              {recap.hours.map((value, hour) => (
                <span
                  key={hour}
                  className={[styles.clockBar, hour === peak ? styles.clockPeak : ''].join(' ')}
                  style={{ '--h': Math.max(0.04, value / max), '--order': hour } as CSSProperties}
                />
              ))}
            </div>
            <div className={styles.clockAxis} aria-hidden="true">
              <span>00</span>
              <span>06</span>
              <span>12</span>
              <span>18</span>
              <span>23</span>
            </div>
          </Reveal>
        </>
      ),
    });
  }

  if (recap.activeDays > 0) {
    const dayFormat = new Intl.DateTimeFormat(intlLocale(locale), { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
    slides.push({
      key: 'days',
      theme: styles.themeDays,
      body: (
        <>
          <Reveal order={0}>
            <p className={styles.kicker}>{t('Kamu ditemani musik')}</p>
          </Reveal>
          <Reveal order={1}>
            <p className={styles.huge}>
              <CountUp value={recap.activeDays} />
            </p>
          </Reveal>
          <Reveal order={2}>
            <p className={styles.headline}>{t('dari {total} hari', { total: recap.daysInMonth })}</p>
          </Reveal>
          {recap.longestStreak >= 2 && (
            <Reveal order={3}>
              <p className={styles.sub}>{t('Paling panjang {n} hari berturut-turut tanpa jeda.', { n: recap.longestStreak })}</p>
            </Reveal>
          )}
          {recap.topDay && (
            <Reveal order={4}>
              <p className={styles.sub}>
                {t('Hari paling seru: {day}, {minutes} menit.', {
                  day: dayFormat.format(new Date(`${recap.topDay.day}T00:00:00Z`)),
                  minutes: number.format(recap.topDay.minutes),
                })}
              </p>
            </Reveal>
          )}
        </>
      ),
    });
  }

  if (recap.podcastMinutes >= 10) {
    slides.push({
      key: 'podcast',
      theme: styles.themePodcast,
      body: (
        <>
          <Reveal order={0}>
            <p className={styles.kicker}>{t('Selain musik, kamu juga dengar podcast')}</p>
          </Reveal>
          <Reveal order={1}>
            <p className={styles.huge}>
              <CountUp value={recap.podcastMinutes} />
            </p>
          </Reveal>
          <Reveal order={2}>
            <p className={styles.headline}>{t('menit obrolan')}</p>
          </Reveal>
        </>
      ),
    });
  }

  slides.push({
    key: 'summary',
    theme: styles.themeSummary,
    body: (
      <>
        <Reveal order={0}>
          <p className={styles.kicker}>{t('Rekap Suwwara')}</p>
          <h2 className={styles.headline}>{monthLabel(recap.month, locale)}</h2>
        </Reveal>
        <Reveal order={1}>
          <div className={styles.summaryCard}>
            <div className={styles.summaryTop}>
              <Cover src={topArtist?.image ?? topSong?.image ?? null} className={styles.summaryCover} />
              <div>
                <p className={styles.summaryLabel}>{t('Menit')}</p>
                <p className={styles.summaryBig}>{number.format(recap.minutes)}</p>
              </div>
            </div>
            <div className={styles.summaryColumns}>
              <div>
                <p className={styles.summaryLabel}>{t('Artis teratas')}</p>
                <ol className={styles.summaryList}>
                  {recap.topArtists.slice(0, 5).map((artist, index) => (
                    <li key={artist.id ?? artist.name}>
                      <span className={styles.summaryRank}>{index + 1}</span>
                      {artist.name}
                    </li>
                  ))}
                </ol>
              </div>
              <div>
                <p className={styles.summaryLabel}>{t('Lagu teratas')}</p>
                <ol className={styles.summaryList}>
                  {recap.topSongs.slice(0, 5).map((song, index) => (
                    <li key={song.id}>
                      <span className={styles.summaryRank}>{index + 1}</span>
                      {song.title}
                    </li>
                  ))}
                </ol>
              </div>
            </div>
          </div>
        </Reveal>
        <Reveal order={2} className={styles.actions}>
          <button type="button" className={styles.primaryButton} onClick={actions.onShare} disabled={actions.sharing}>
            <Icon name="share" size={18} />
            {t('Bagikan')}
          </button>
          <button type="button" className={styles.secondaryButton} onClick={actions.onClose}>
            {t('Selesai')}
          </button>
        </Reveal>
      </>
    ),
  });

  return slides;
}

function Stat({ value, label }: { value: string; label: string }) {
  return (
    <span className={styles.stat}>
      <span className={styles.statValue}>{value}</span>
      <span className={styles.statLabel}>{label}</span>
    </span>
  );
}
