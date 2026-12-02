import { useEffect, useRef, type CSSProperties } from 'react';
import { ConnectSheet } from '../components/ConnectSheet/ConnectSheet';
import { JamSheet } from '../components/JamSheet/JamSheet';
import { JoinJamSheet } from '../components/JoinJamSheet/JoinJamSheet';
import { ConnectBridge } from '../connect/ConnectBridge';
import { useJamSync } from '../jam/useJamSync';
import { PlaybackProvider, usePlayback } from '../playback/PlaybackContext';
import { useBackNavigation } from '../hooks/useBackNavigation';
import { useAppFullscreen } from './useAppFullscreen';
import { useIsDesktop } from '../hooks/useIsDesktop';
import { useUiStore } from '../stores/uiStore';
import { usePageTintStore } from '../stores/pageTintStore';
import { InstallBanner } from '../components/InstallBanner/InstallBanner';
import { ConnectionBanner } from '../components/ConnectionBanner/ConnectionBanner';
import { JamPill } from '../components/JamIndicator/JamIndicator';
import { NowPlayingView } from '../views/now-playing/NowPlayingView';
import { VideoTheater } from '../video/VideoTheater';
import { RecapLayer } from '../recap/RecapLayer';
import styles from './AppShell.module.css';
import { BottomNav } from './BottomNav';

import { MiniPlayer } from './MiniPlayer';
import { EpisodeNextCard } from '../podcast/components/EpisodeNextCard';
import { PaneResizers } from './PaneResizers';
import { PanelScrollbar } from './PanelScrollbar';
import { TopBar } from './TopBar';
import { ViewRouter } from './ViewRouter';

export function AppShell() {
  useJamSync();
  useBackNavigation();
  useAppFullscreen();

  return (
    <PlaybackProvider>
      <ShellBody />
    </PlaybackProvider>
  );
}

/**
 * Split out from AppShell because it needs usePlayback() (currentSong) to
 * know whether to reserve room for the desktop Now Playing side panel — that
 * hook only works inside PlaybackProvider, which AppShell itself renders.
 */
function ShellBody() {
  const isJamSheetOpen = useUiStore((state) => state.isJamSheetOpen);
  const closeJamSheet = useUiStore((state) => state.closeJamSheet);
  const joinJamRoomId = useUiStore((state) => state.joinJamRoomId);
  const closeJoinJamSheet = useUiStore((state) => state.closeJoinJamSheet);
  const isNowPlayingOpen = useUiStore((state) => state.isNowPlayingOpen);
  const isConnectSheetOpen = useUiStore((state) => state.isConnectSheetOpen);
  const currentView = useUiStore((state) => state.currentView);
  const detailDepth = useUiStore((state) => state.detailStack.length);
  const { currentSong } = usePlayback();
  const setDockCollapsed = useUiStore((state) => state.setDockCollapsed);
  const isDesktop = useIsDesktop();

  // On desktop, Now Playing renders as a docked side panel (not a fullscreen
  // takeover) — the main content column needs to shrink to make room for it
  // instead of sitting underneath. Mobile ignores this entirely (Now Playing
  // stays a fullscreen sheet there, see NowPlayingView.module.css), so this
  // class is a no-op below the desktop breakpoint.
  const showNowPlayingPanel = isNowPlayingOpen && currentSong !== null;
  // The Perangkat (Connect) panel docks in the same right-hand column, so the page reserves the same room for it.
  const showRightPanel = showNowPlayingPanel || isConnectSheetOpen;
  const pageTint = usePageTintStore((state) => state.tint);

  // 2026-11 redesign: on a wide desktop window the right column shows what is playing from the start (the "Sedang
  // diputar" panel), as soon as there is a song. Once per session only: closing it is respected until the next launch.
  const openNowPlaying = useUiStore((state) => state.openNowPlaying);
  const autoOpenedRef = useRef(false);
  useEffect(() => {
    if (autoOpenedRef.current || !isDesktop || !currentSong || isNowPlayingOpen) return;
    if (!window.matchMedia('(min-width: 1280px)').matches) return;
    autoOpenedRef.current = true;
    openNowPlaying();
  }, [isDesktop, currentSong, isNowPlayingOpen, openNowPlaying]);

  // <main> is the one scroll container shared by every menu, so without this a menu
  // opened after scrolling deep into another one starts from that same offset — the
  // fresh view then appears already scrolled past its own header.
  const contentRef = useRef<HTMLElement>(null);
  useEffect(() => {
    contentRef.current?.scrollTo({ top: 0 });
  }, [currentView, detailDepth]);

  // Apple Music's dock: scrolling down folds the tab bar into one orb and drops the MiniPlayer into
  // the same row; only reaching the very top again unfolds it (or tapping an orb — see BottomNav).
  // Only worth doing when there IS a MiniPlayer to bring down.
  const canCollapseDock = !isDesktop && currentSong !== null;
  useEffect(() => {
    const content = contentRef.current;
    if (!content || !canCollapseDock) {
      setDockCollapsed(false);
      return;
    }
    let lastY = content.scrollTop;
    const onScroll = () => {
      const y = content.scrollTop;
      if (y <= 2) setDockCollapsed(false);
      else if (y > 48 && y - lastY > 4) setDockCollapsed(true);
      lastY = y;
    };
    content.addEventListener('scroll', onScroll, { passive: true });
    return () => content.removeEventListener('scroll', onScroll);
  }, [canCollapseDock, setDockCollapsed]);

  return (
    <div className={styles.shell}>
      <div className={styles.titlebar} aria-hidden="true" />
      <main
        ref={contentRef}
        className={[
          styles.content,
          showRightPanel ? styles.contentWithPanel : '',
          currentSong ? '' : styles.contentNoPlayer,
          pageTint ? styles.contentTinted : '',
        ].join(' ')}
        style={pageTint ? ({ '--page-tint': pageTint } as CSSProperties) : undefined}
      >
        <TopBar />
        {currentView === 'home' && detailDepth === 0 && <InstallBanner />}
        <ViewRouter />
      </main>
      <PanelScrollbar panelRef={contentRef} />
      <PaneResizers panelOpen={showRightPanel} />
      <ConnectBridge />
      {/* Also the remote for another device of the account — it then shows and steers what plays there (PlaybackProvider). */}
      <MiniPlayer />
      <EpisodeNextCard />
      <ConnectionBanner />
      <BottomNav />
      <JamPill />
      <NowPlayingView />
      <VideoTheater />
      <RecapLayer />
      <JamSheet isOpen={isJamSheetOpen} onClose={closeJamSheet} />
      {joinJamRoomId && <JoinJamSheet isOpen roomId={joinJamRoomId} onClose={closeJoinJamSheet} />}
      {isConnectSheetOpen && <ConnectSheet />}
    </div>
  );
}
