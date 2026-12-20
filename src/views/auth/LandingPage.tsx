import { useEffect, useState, type CSSProperties, type FormEvent } from 'react';
import { signIn, useAuthStore } from '../../auth/authStore';
import { useT } from '../../i18n/i18n';
import { useBubbleRipple } from '../../hooks/useBubbleRipple';
import styles from './AuthScreens.module.css';

/**
 * The lights behind the sign-in page: five of the recap's hand-tuned card palettes (recapTheme.ts), the orange ones left
 * out so the page is not one more shade of the brand colour. a/b/c colour the three moving circles; a and ink also colour
 * the headline's highlight and the button. The button is a → ink with dark text, which keeps every palette at 4.5:1 or
 * better (a → b with dark text was 3.7:1 on the cyan one).
 */
const PALETTES = [
  { a: '#8a5cff', b: '#ff6ad5', c: 'rgba(45, 226, 230, 0.4)', ink: '#ff9ee5' },
  { a: '#2de2e6', b: '#3d5afe', c: 'rgba(198, 255, 74, 0.55)', ink: '#c6ff4a' },
  { a: '#1ed98b', b: '#0b8f6a', c: 'rgba(184, 255, 92, 0.5)', ink: '#b8ff5c' },
  { a: '#ff4fa3', b: '#ffd84f', c: 'rgba(138, 92, 255, 0.5)', ink: '#ffd84f' },
  { a: '#4f7cff', b: '#b14fff', c: 'rgba(45, 226, 230, 0.35)', ink: '#8fb0ff' },
];
const SCENE_MS = 8_000;
const FADE_MS = 3_000;

function sceneStyle(index: number): CSSProperties {
  const palette = PALETTES[index];
  return { '--a': palette.a, '--b': palette.b, '--c': palette.c } as CSSProperties;
}

/**
 * A phone that would struggle: 2GB of RAM or less (Chrome only says), or two cores. It keeps the moving lights but one
 * palette and no grain: the second set of lights and the full-screen grain are the parts that cost GPU fill on old
 * hardware.
 */
function isLowEnd(): boolean {
  const nav = navigator as Navigator & { deviceMemory?: number };
  return (nav.deviceMemory ?? 8) <= 2 || (navigator.hardwareConcurrency || 8) <= 2;
}

/**
 * Which palette is on, crossfading to the next every SCENE_MS. Only one set of lights exists most of the time: the next
 * set is mounted at opacity 0 just before a turn (its one repaint happens while invisible), fades in over the old one,
 * and the old one is removed when the fade is done. So frame by frame only opacity and transform change, both left to
 * the GPU, and the GPU holds three moving layers instead of six. Changing the lights' colours in place would repaint
 * the whole screen every frame of the fade, which is what makes such pages stutter on phones. Still for "reduce
 * motion", one palette on a weak phone, and no turns while the tab is hidden.
 */
function useScenes() {
  const [lowEnd] = useState(isLowEnd);
  const [state, setState] = useState(() => ({
    shown: Math.floor(Math.random() * PALETTES.length),
    incoming: null as number | null,
    fadingIn: false,
  }));
  useEffect(() => {
    if (lowEnd || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let timer = 0;
    const turn = () => {
      timer = window.setTimeout(() => {
        if (document.hidden) return turn();
        setState((current) => ({ ...current, incoming: (current.shown + 1) % PALETTES.length, fadingIn: false }));
        // A beat for the new lights to be drawn at opacity 0 before they fade in.
        timer = window.setTimeout(() => {
          setState((current) => ({ ...current, fadingIn: true }));
          timer = window.setTimeout(() => {
            setState((current) => ({ shown: current.incoming ?? current.shown, incoming: null, fadingIn: false }));
            turn();
          }, FADE_MS + 200);
        }, 80);
      }, SCENE_MS);
    };
    turn();
    return () => window.clearTimeout(timer);
  }, [lowEnd]);
  const scenes =
    state.incoming === null
      ? [{ palette: state.shown, on: true }]
      : [
          { palette: state.shown, on: !state.fadingIn },
          { palette: state.incoming, on: state.fadingIn },
        ];
  const current = state.fadingIn && state.incoming !== null ? state.incoming : state.shown;
  return { scenes, current: PALETTES[current], lowEnd };
}

/** What a signed-out visitor sees: the app in three lines, and the sign-in form. There is no sign-up — accounts are made by the admin. */
export function LandingPage() {
  const t = useT();
  const offline = useAuthStore((state) => state.offline);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [reveal, setReveal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitRipple = useBubbleRipple<HTMLButtonElement>();
  const { scenes, current, lowEnd } = useScenes();

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await signIn(username, password);
    if (!result.ok) {
      setError(result.message);
      setPassword('');
    }
    setBusy(false);
  };

  return (
    <div
      className={`${styles.page} ${styles.landing}`}
      style={{ '--landing-a': current.a, '--landing-ink': current.ink } as CSSProperties}
    >
      <div className={styles.lights} data-lite={lowEnd || undefined} aria-hidden="true">
        {scenes.map((scene) => (
          <div key={scene.palette} className={styles.scene} style={sceneStyle(scene.palette)} data-on={scene.on || undefined}>
            <span className={`${styles.light} ${styles.lightA}`} />
            <span className={`${styles.light} ${styles.lightB}`} />
            <span className={`${styles.light} ${styles.lightC}`} />
          </div>
        ))}
      </div>
      <div className={styles.layout}>
        <section className={styles.hero}>
          <span className={styles.brand}>
            <img className={styles.brandMark} src="/icons/icon-192.png" alt="" width={28} height={28} />
            Suwwara
          </span>
          {/* One sentence for the translator, with the highlighted words in [brackets], since word order differs per language. */}
          <h1 className={styles.headline}>
            {t('Musikmu, [ke mana pun] kamu pergi.')
              .split(/\[(.*?)\]/)
              .map((part, index) => (index % 2 === 1 ? <span key={index}>{part}</span> : part))}
          </h1>
        </section>

        <form className={styles.card} onSubmit={(event) => void handleSubmit(event)}>
          <h2 className={styles.cardTitle}>{t('Masuk')}</h2>
          <p className={styles.cardSub}>{t('Sudah dibuatkan akun? Masuk di sini.')}</p>

          <label className={styles.field}>
            <span className={styles.label}>{t('Nama pengguna')}</span>
            <input
              className={styles.input}
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              required
            />
          </label>

          <label className={styles.field}>
            <span className={styles.label}>{t('Kata sandi')}</span>
            <span className={styles.inputWrap}>
              <input
                className={styles.input}
                type={reveal ? 'text' : 'password'}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete="current-password"
                required
              />
              <button type="button" className={styles.reveal} onClick={() => setReveal((value) => !value)}>
                {reveal ? t('Sembunyikan') : t('Tampilkan')}
              </button>
            </span>
          </label>

          {error && (
            <p className={styles.error} role="alert">
              {error}
            </p>
          )}
          {offline && !error && <p className={styles.notice}>{t('Tidak ada koneksi ke server. Periksa internetmu.')}</p>}

          <button
            ref={submitRipple.ref}
            type="submit"
            className={styles.submit}
            onPointerDown={submitRipple.onPointerDown}
            disabled={busy || !username || !password}
          >
            {busy ? t('Memeriksa…') : t('Masuk')}
          </button>
          <p className={styles.footnote}>{t('Belum kebagian akun? Tinggal minta ke admin.')}</p>
        </form>

        {/* After the form on a phone, so signing in never needs a scroll; beside the headline on desktop. */}
        <section className={styles.extras}>
          <p className={styles.lead}>{t('Bebas iklan, dengerin bareng orang-orang terdekat, dan lanjut persis dari titik terakhir, di HP, laptop, atau di mana saja.')}</p>
        </section>
      </div>
    </div>
  );
}
