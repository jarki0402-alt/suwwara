import { intlLocale, msg, type Locale } from '../i18n/i18n';

/** "Desember 2026" (full), "Desember" (name), "Des 2026" (short) for a "YYYY-MM" month. */
export function monthLabel(month: string, locale: Locale, form: 'full' | 'name' | 'short' = 'full'): string {
  const [year, monthIndex] = month.split('-').map(Number);
  const options: Intl.DateTimeFormatOptions =
    form === 'name' ? { month: 'long', timeZone: 'UTC' } : form === 'short' ? { month: 'short', year: 'numeric', timeZone: 'UTC' } : { month: 'long', year: 'numeric', timeZone: 'UTC' };
  return new Intl.DateTimeFormat(intlLocale(locale), options).format(new Date(Date.UTC(year, monthIndex - 1, 15)));
}

/** Who the listener is, by the hour (WIB) they listened most. Translated at render time (t()). */
export function listeningPersona(hour: number): { title: string; line: string } {
  if (hour >= 4 && hour < 10) return { title: msg('Si Pagi Cerah'), line: msg('Musik jadi kopi pertamamu setiap pagi.') };
  if (hour >= 10 && hour < 15) return { title: msg('Teman Siang'), line: msg('Kerjaan, kuliah, macet: semuanya kamu temani lagu.') };
  if (hour >= 15 && hour < 18) return { title: msg('Penikmat Senja'), line: msg('Sore hari selalu terdengar lebih enak buatmu.') };
  if (hour >= 18 && hour < 22) return { title: msg('Anak Malam'), line: msg('Habis semua urusan, baru waktunya musik.') };
  return { title: msg('Burung Hantu'), line: msg('Saat yang lain tidur, playlist-mu baru mulai.') };
}
