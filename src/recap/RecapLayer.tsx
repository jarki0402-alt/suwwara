import { lazy, Suspense, useEffect } from 'react';
import { useUiStore } from '../stores/uiStore';
import { stopRecapSoundtrack } from './recapSoundtrack';

// Its own chunk, fetched the first time the story is opened: most sessions never open it.
const RecapStory = lazy(() => import('./RecapStory').then((module) => ({ default: module.RecapStory })));

/** Rekap Suwwara over the app while open (uiStore.recapMonth). Mounted once, in AppShell. */
export function RecapLayer() {
  const month = useUiStore((state) => state.recapMonth);
  // However it closed (its own buttons, Escape, the system Back), the soundtrack stops and the player resumes.
  useEffect(() => {
    if (!month) stopRecapSoundtrack();
  }, [month]);
  if (!month) return null;
  return (
    <Suspense fallback={null}>
      <RecapStory month={month} />
    </Suspense>
  );
}
