import type { CSSProperties } from 'react';

/**
 * Every month its own look, so a recap never feels like last month's again:
 * - Colours: one hand-tuned set of card palettes (December's, the first one made), turned around the colour wheel by
 *   a different angle per month. Turning keeps each card's contrast and harmony; the accent text ("ink") is kept light
 *   enough to read on the dark ground whatever hue it lands on.
 * - Movement: one of four ways the background lights move, and one of three layouts for where they sit.
 * Computed once per month and handed to the cards as CSS variables: still only transform animations, nothing per frame.
 */

export type CardKey = 'intro' | 'minutes' | 'artist' | 'artists' | 'song' | 'songs' | 'clock' | 'days' | 'podcast' | 'summary';

interface Palette {
  bg: string;
  a: string;
  b: string;
  c: string;
  ink: string;
}

// The base set (shown as is in December), the same colours RecapStory.module.css falls back to.
const BASE: Record<CardKey, Palette> = {
  intro: { bg: '#1b0636', a: '#ff3d7f', b: '#ff9a3c', c: 'rgba(124, 77, 255, 0.85)', ink: '#ffd23f' },
  minutes: { bg: '#071447', a: '#2de2e6', b: '#3d5afe', c: 'rgba(198, 255, 74, 0.55)', ink: '#c6ff4a' },
  artist: { bg: '#3a0612', a: '#ff5a36', b: '#ffc93c', c: 'rgba(255, 61, 127, 0.6)', ink: '#ffc93c' },
  artists: { bg: '#04261c', a: '#1ed98b', b: '#0b8f6a', c: 'rgba(184, 255, 92, 0.5)', ink: '#b8ff5c' },
  song: { bg: '#12062b', a: '#8a5cff', b: '#ff6ad5', c: 'rgba(45, 226, 230, 0.4)', ink: '#ff9ee5' },
  songs: { bg: '#2b1100', a: '#ff8a00', b: '#ff3d3d', c: 'rgba(255, 210, 63, 0.5)', ink: '#ffd23f' },
  clock: { bg: '#030820', a: '#4f7cff', b: '#b14fff', c: 'rgba(45, 226, 230, 0.35)', ink: '#8fb0ff' },
  days: { bg: '#33002a', a: '#ff4fa3', b: '#ffd84f', c: 'rgba(255, 138, 0, 0.5)', ink: '#ffd84f' },
  podcast: { bg: '#002a2e', a: '#00c2b8', b: '#4f7cff', c: 'rgba(255, 210, 63, 0.4)', ink: '#7ff5e8' },
  summary: { bg: '#120a1f', a: '#ff3d7f', b: '#4f7cff', c: 'rgba(255, 154, 60, 0.55)', ink: '#ffd23f' },
};

// Degrees each month turns the palettes (January first). Neighbouring months sit at least 60° apart, so two recaps in
// a row never look alike; December is 0: the original set.
const MONTH_TURN = [150, 300, 90, 240, 30, 180, 270, 60, 210, 330, 120, 0];

export type Motion = 'drift' | 'swirl' | 'breathe' | 'wave';
const MOTIONS: Motion[] = ['drift', 'swirl', 'breathe', 'wave'];

interface Hsla {
  h: number;
  s: number;
  l: number;
  a: number;
}

function parse(color: string): Hsla {
  let r = 0;
  let g = 0;
  let b = 0;
  let a = 1;
  if (color.startsWith('#')) {
    const hex = color.slice(1);
    r = parseInt(hex.slice(0, 2), 16);
    g = parseInt(hex.slice(2, 4), 16);
    b = parseInt(hex.slice(4, 6), 16);
  } else {
    const parts = color.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0, 1];
    [r, g, b] = parts;
    a = parts[3] ?? 1;
  }
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
  }
  return { h, s: s * 100, l: l * 100, a };
}

function turned(color: string, degrees: number, minLightness = 0): string {
  const { h, s, l, a } = parse(color);
  const hue = Math.round((h + degrees) % 360);
  return `hsla(${hue}, ${Math.round(s)}%, ${Math.round(Math.max(l, minLightness))}%, ${a})`;
}

const monthIndex = (month: string): number => Math.min(11, Math.max(0, Number(month.slice(5)) - 1 || 0));

/** A card's colours for `month` ("YYYY-MM"), for canvas drawing as well as CSS. */
export function paletteFor(month: string, card: CardKey): Palette {
  const turn = MONTH_TURN[monthIndex(month)];
  const base = BASE[card];
  if (turn === 0) return base;
  return { bg: turned(base.bg, turn), a: turned(base.a, turn), b: turned(base.b, turn), c: turned(base.c, turn), ink: turned(base.ink, turn, 70) };
}

/** The CSS variables a card (or the Home banner) wears for `month`. */
export function themeStyle(month: string, card: CardKey): CSSProperties {
  const palette = paletteFor(month, card);
  return { '--bg': palette.bg, '--a': palette.a, '--b': palette.b, '--c': palette.c, '--ink': palette.ink } as CSSProperties;
}

// Counted from December 2026 (the first recap: its lights drift, in the first layout), month after month.
const FIRST_MONTH = 2026 * 12 + 11;

/** How the lights move this month, and where they sit (0-2). The year shifts them too, so January 2028 differs from January 2027. */
export function motionFor(month: string): { motion: Motion; layout: number } {
  const index = Math.abs(monthIndex(month) + Number(month.slice(0, 4)) * 12 - FIRST_MONTH);
  return { motion: MOTIONS[index % MOTIONS.length], layout: index % 3 };
}
