import { useEffect, useState } from 'react';
import { useLocale, useT } from '../i18n/i18n';
import { useUiStore } from '../stores/uiStore';
import { latestRecapForBanner, type Recap } from './recapApi';
import { startRecapSoundtrack } from './recapSoundtrack';
import { monthLabel } from './recapText';
import { themeStyle } from './recapTheme';
import styles from './RecapBanner.module.css';

/**
 * Beranda's door to Rekap Suwwara: shown once the month has enough listening in it (the server's `ready`), for the
 * month so far, or for the month just ended during the first week of the next. Nothing at all otherwise.
 */
export function RecapBanner() {
  const t = useT();
  const locale = useLocale();
  const openRecap = useUiStore((state) => state.openRecap);
  const [recap, setRecap] = useState<Recap | null>(null);

  useEffect(() => {
    let cancelled = false;
    void latestRecapForBanner().then((response) => {
      if (!cancelled && response?.recap?.ready) setRecap(response.recap);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!recap) return null;
  const month = monthLabel(recap.month, locale, 'name');
  const covers = recap.topSongs.map((song) => song.image).filter((image): image is string => Boolean(image)).slice(0, 3);
  const topArtist = recap.topArtists[0]?.name;

  return (
    <button type="button" className={styles.banner} style={themeStyle(recap.month, 'intro')} onClick={() => {
        // Inside the tap: the only moment iPhone Safari lets the soundtrack start.
        startRecapSoundtrack(recap);
        openRecap(recap.month);
      }}>
      <span className={styles.glow} aria-hidden="true" />
      <span className={styles.text}>
        <span className={styles.kicker}>{t('Rekap Suwwara')}</span>
        <span className={styles.title}>{recap.inProgress ? t('{month}-mu sejauh ini', { month }) : t('{month}-mu sudah siap', { month })}</span>
        <span className={styles.sub}>
          {topArtist
            ? t('{minutes} menit, paling sering {artist}', { minutes: recap.minutes, artist: topArtist })
            : t('{minutes} menit musik', { minutes: recap.minutes })}
        </span>
      </span>
      {covers.length > 0 && (
        <span className={styles.covers} aria-hidden="true">
          {covers.map((src, index) => (
            <img key={src} src={src} alt="" className={styles.cover} style={{ zIndex: covers.length - index }} decoding="async" loading="lazy" />
          ))}
        </span>
      )}
    </button>
  );
}
