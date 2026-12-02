import { intlLocale, t, type Locale } from '../i18n/i18n';
import type { Recap } from './recapApi';
import { monthLabel } from './recapText';
import { paletteFor } from './recapTheme';

/**
 * The summary card as a 1080×1920 picture (a phone story's size), drawn on a canvas on this device: no server work.
 * Shared through the system sheet where the browser can share files (phones), otherwise saved as a download.
 * The cover is drawn only when its host allows it (crossOrigin): one that does not is left out rather than tainting
 * the canvas, which would make it impossible to export.
 */
const WIDTH = 1080;
const HEIGHT = 1920;
const PAD = 96;

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const image = new Image();
    image.crossOrigin = 'anonymous';
    const timer = setTimeout(() => resolve(null), 4000);
    image.onload = () => {
      clearTimeout(timer);
      resolve(image);
    };
    image.onerror = () => {
      clearTimeout(timer);
      resolve(null);
    };
    image.src = src;
  });
}

function fitText(context: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (context.measureText(text).width <= maxWidth) return text;
  let end = text.length;
  while (end > 1 && context.measureText(`${text.slice(0, end)}...`).width > maxWidth) end -= 1;
  return `${text.slice(0, end).trimEnd()}...`;
}

function blob(context: CanvasRenderingContext2D, x: number, y: number, radius: number, color: string): void {
  const gradient = context.createRadialGradient(x, y, 0, x, y, radius);
  gradient.addColorStop(0, color);
  gradient.addColorStop(1, 'rgba(0,0,0,0)');
  context.fillStyle = gradient;
  context.fillRect(0, 0, WIDTH, HEIGHT);
}

async function draw(recap: Recap, locale: Locale): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('No canvas');
  const font = getComputedStyle(document.body).fontFamily || 'system-ui, sans-serif';
  const number = new Intl.NumberFormat(intlLocale(locale));

  // The month's own colours (recapTheme.ts): the opening card's ground into the summary's.
  const intro = paletteFor(recap.month, 'intro');
  const summary = paletteFor(recap.month, 'summary');
  const background = context.createLinearGradient(0, 0, WIDTH, HEIGHT);
  background.addColorStop(0, intro.bg);
  background.addColorStop(1, summary.bg);
  context.fillStyle = background;
  context.fillRect(0, 0, WIDTH, HEIGHT);
  context.globalAlpha = 0.6;
  blob(context, 980, 160, 760, intro.a);
  blob(context, 60, 1200, 820, intro.b);
  blob(context, 900, 1800, 620, intro.c);
  context.globalAlpha = 1;

  context.fillStyle = '#ffffff';
  context.textBaseline = 'alphabetic';
  context.font = `800 40px ${font}`;
  context.fillText(t('Rekap Suwwara').toUpperCase(), PAD, 170);
  context.font = `900 112px ${font}`;
  context.fillText(fitText(context, monthLabel(recap.month, locale), WIDTH - PAD * 2), PAD, 300);

  const coverSrc = recap.topArtists[0]?.image ?? recap.topSongs[0]?.image ?? null;
  const cover = coverSrc ? await loadImage(coverSrc) : null;
  const coverSize = 520;
  const coverY = 380;
  if (cover) {
    context.save();
    context.beginPath();
    // roundRect: Safari 16+; older ones get square corners.
    if (typeof context.roundRect === 'function') context.roundRect((WIDTH - coverSize) / 2, coverY, coverSize, coverSize, 36);
    else context.rect((WIDTH - coverSize) / 2, coverY, coverSize, coverSize);
    context.clip();
    context.drawImage(cover, (WIDTH - coverSize) / 2, coverY, coverSize, coverSize);
    context.restore();
  }

  let y = cover ? coverY + coverSize + 150 : 560;
  context.font = `700 36px ${font}`;
  context.globalAlpha = 0.8;
  context.fillText(t('Menit'), PAD, y - 110);
  context.globalAlpha = 1;
  context.font = `900 150px ${font}`;
  context.fillText(number.format(recap.minutes), PAD, y + 20);

  y += 130;
  const columnWidth = (WIDTH - PAD * 2 - 48) / 2;
  const columns: [string, string[]][] = [
    [t('Artis teratas'), recap.topArtists.slice(0, 5).map((artist) => artist.name)],
    [t('Lagu teratas'), recap.topSongs.slice(0, 5).map((song) => song.title)],
  ];
  columns.forEach(([label, items], column) => {
    const x = PAD + column * (columnWidth + 48);
    context.font = `700 34px ${font}`;
    context.globalAlpha = 0.8;
    context.fillText(label, x, y);
    context.globalAlpha = 1;
    items.forEach((item, index) => {
      context.font = `800 40px ${font}`;
      const line = `${index + 1}  ${item}`;
      context.fillText(fitText(context, line, columnWidth), x, y + 72 + index * 62);
    });
  });

  context.font = `800 38px ${font}`;
  context.globalAlpha = 0.9;
  context.fillText('suwwara', PAD, HEIGHT - PAD);
  context.globalAlpha = 1;

  return new Promise((resolve, reject) => canvas.toBlob((result) => (result ? resolve(result) : reject(new Error('Export failed'))), 'image/png'));
}

/** The picture, built ahead (when the last card comes on screen) so a tap on Bagikan can share at once: iPhone Safari
 * only lets a page open the share sheet right after the tap, not after seconds of drawing. */
export async function buildRecapCard(recap: Recap, locale: Locale): Promise<File> {
  const picture = await draw(recap, locale);
  return new File([picture], `rekap-suwwara-${recap.month}.png`, { type: 'image/png' });
}

function download(file: File): void {
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** 'shared' through the system sheet (or dismissed there), 'downloaded' when the browser cannot share files. */
export async function shareRecapCard(file: File): Promise<'shared' | 'downloaded'> {
  if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: t('Rekap Suwwara') });
      return 'shared';
    } catch (error) {
      const name = (error as DOMException).name;
      // Closing the share sheet is not a failure.
      if (name === 'AbortError') return 'shared';
      // The tap's permission ran out (the picture was still being drawn): saved instead.
      if (name !== 'NotAllowedError') throw error;
    }
  }
  download(file);
  return 'downloaded';
}
