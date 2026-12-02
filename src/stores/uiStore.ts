import { create } from 'zustand';
import { withViewTransition } from '../utils/viewTransition';
import type { Song } from '../api/types';
import type { MusicVideo } from '../video/musicVideo';

/**
 * selectedPlaylistId's value for Lagu Disukai: it opens like a playlist (a page over the current menu, closed the same
 * way) without being one.
 */
export const LIKED_SONGS_ID = '__liked__';

export type ViewName = 'home' | 'search' | 'library' | 'podcast' | 'settings';
/**
 * `artist-mix:{artistName}` is a template literal type, not a fixed union
 * member — there can be several artist-mix tiles at once (see
 * topArtistMix.ts's getTopArtistMixes, HomeMixes.tsx), one per top
 * artist, so the id has to encode WHICH artist rather than being a single
 * fixed value like the other two.
 */
export type GeneratedCollectionId =
  | 'weekly-discovery'
  | 'daily-discovery'
  | 'on-repeat'
  | 'viral-indonesia'
  | `artist-mix:${string}`
  // 2026-11 Home redesign mixes (recommendation/smartMixes.ts)
  | 'time-mix'
  | 'mood-focus'
  | 'mood-chill'
  | `radio:${string}`;

/**
 * Artist and album pages are pushed on top of whichever menu is open (Spotify-style) rather than
 * being a menu of their own; the back button pops one level, and switching menu clears them.
 * `name` is only there for songs saved before artist ids existed — the page resolves it on open.
 */
export type DetailRoute =
  | { type: 'artist'; artistId: string | null; name?: string }
  | { type: 'album'; albumId: string }
  // Podcast tab: a YouTube channel's page and one of its playlists ("Seri"). `name`/`title` show while it loads.
  | { type: 'podcastChannel'; channelId: string; name?: string }
  | { type: 'podcastSeries'; seriesId: string; title?: string };

interface UiState {
  currentView: ViewName;
  isConnectSheetOpen: boolean;
  detailStack: DetailRoute[];
  isNowPlayingOpen: boolean;
  /** Phone dock folded into one row (tab orb · MiniPlayer · search orb) after scrolling down, like Apple Music. */
  isDockCollapsed: boolean;
  isQueueOpen: boolean;
  isJamSheetOpen: boolean;
  /** Non-null while the "Gabung Jam?" prompt (opened via a `?jam=<roomId>` link) is showing. */
  joinJamRoomId: string | null;
  /**
   * Lifted up from LibraryView's own local state so the desktop sidebar
   * (BottomNav, which lists playlists directly like Spotify's "Your Library")
   * can jump straight into a specific playlist's detail view instead of only
   * being able to switch to the Koleksi tab's own default sub-tab.
   */
  selectedPlaylistId: string | null;
  /** Non-null while a "made for you" tile's full track list is open (Home only). */
  openedCollectionId: GeneratedCollectionId | null;
  /**
   * Shared between NowPlayingView (which shows either art or lyrics based on
   * this) and MiniPlayer's desktop-only lyrics icon (which toggles it) —
   * lifted out of NowPlayingView's own local state so a control living in a
   * different component can drive the same panel content.
   */
  isLyricsOpen: boolean;
  /**
   * True fullscreen takeover for focused lyrics reading — desktop only,
   * triggered by MiniPlayer's "expand" icon. Distinct from isNowPlayingOpen
   * (the docked side panel): this hides the sidebar/main content/panel
   * entirely, unlike the panel which lets you keep browsing.
   */
  isNowPlayingFullscreen: boolean;
  /** The music video filling the screen (src/video/VideoTheater.tsx), or null. */
  videoTheater: VideoTheaterSession | null;
  /** Rekap Suwwara (src/recap/RecapStory.tsx) over everything: the month shown ('YYYY-MM'), 'latest' for the one on offer, or null. */
  recapMonth: string | null;
  openConnectSheet: () => void;
  closeConnectSheet: () => void;
  setView: (view: ViewName) => void;
  openArtist: (target: { artistId?: string | null; name?: string }) => void;
  openAlbum: (albumId: string) => void;
  openPodcastChannel: (channel: { channelId: string; name?: string }) => void;
  openPodcastSeries: (series: { seriesId: string; title?: string }) => void;
  closeDetail: () => void;
  openNowPlaying: () => void;
  closeNowPlaying: () => void;
  openQueue: () => void;
  closeQueue: () => void;
  openJamSheet: () => void;
  closeJamSheet: () => void;
  setDockCollapsed: (value: boolean) => void;
  openJoinJamSheet: (roomId: string) => void;
  closeJoinJamSheet: () => void;
  /** Switches to the Koleksi tab and opens this playlist's detail view directly. */
  openPlaylist: (playlistId: string) => void;
  closePlaylist: () => void;
  openCollection: (collectionId: GeneratedCollectionId) => void;
  closeCollection: () => void;
  toggleLyrics: () => void;
  setLyricsOpen: (open: boolean) => void;
  openFullscreenLyrics: () => void;
  closeFullscreenLyrics: () => void;
  openVideoTheater: (session: VideoTheaterSession) => void;
  closeVideoTheater: () => void;
  openRecap: (month?: string) => void;
  closeRecap: () => void;
}

export interface VideoTheaterSession {
  song: Song;
  video: MusicVideo;
  /** The video plays with its own sound and controls (a different cut from the song), the song paused meanwhile. */
  ownSound: boolean;
}

/**
 * Going to an artist/album from Now Playing: on a phone Now Playing is a fullscreen sheet that
 * would sit on top of the page being opened, so it closes; on desktop it is a docked side panel
 * that is meant to stay next to the content (only its fullscreen-lyrics takeover has to go).
 */
function leaveNowPlaying(): Partial<UiState> {
  const isDesktop = typeof window !== 'undefined' && window.matchMedia('(min-width: 960px)').matches;
  return isDesktop
    ? { isNowPlayingFullscreen: false }
    : { isNowPlayingOpen: false, isQueueOpen: false, isLyricsOpen: false, isNowPlayingFullscreen: false };
}

/** Always boots to Home — avoids resuming into a Now Playing sheet with nothing loaded. */
export const useUiStore = create<UiState>((set) => ({
  currentView: 'home',
  isConnectSheetOpen: false,
  detailStack: [],
  isNowPlayingOpen: false,
  isDockCollapsed: false,
  isQueueOpen: false,
  isJamSheetOpen: false,
  joinJamRoomId: null,
  selectedPlaylistId: null,
  openedCollectionId: null,
  isLyricsOpen: false,
  isNowPlayingFullscreen: false,
  videoTheater: null,
  recapMonth: null,
  // On desktop this is a docked right panel that reserves room from the page, so it opens/closes as one relayout step.
  openConnectSheet: () => withViewTransition(() => set({ isConnectSheetOpen: true })),
  closeConnectSheet: () => withViewTransition(() => set({ isConnectSheetOpen: false })),
  setView: (view) => set({ currentView: view, detailStack: [], selectedPlaylistId: null }),
  setDockCollapsed: (value) => set((state) => (state.isDockCollapsed === value ? state : { isDockCollapsed: value })),
  openArtist: ({ artistId, name }) =>
    set((state) => ({
      detailStack: [...state.detailStack, { type: 'artist', artistId: artistId ?? null, name }],
      ...leaveNowPlaying(),
    })),
  openAlbum: (albumId) => set((state) => ({ detailStack: [...state.detailStack, { type: 'album', albumId }], ...leaveNowPlaying() })),
  openPodcastChannel: ({ channelId, name }) =>
    set((state) => ({ detailStack: [...state.detailStack, { type: 'podcastChannel', channelId, name }], ...leaveNowPlaying() })),
  openPodcastSeries: ({ seriesId, title }) =>
    set((state) => ({ detailStack: [...state.detailStack, { type: 'podcastSeries', seriesId, title }], ...leaveNowPlaying() })),
  closeDetail: () => set((state) => ({ detailStack: state.detailStack.slice(0, -1) })),
  // Also closes the desktop Perangkat panel, which docks in the same column and would otherwise sit on top of it.
  openNowPlaying: () => withViewTransition(() => set({ isNowPlayingOpen: true, isConnectSheetOpen: false })),
  closeNowPlaying: () =>
    withViewTransition(() => set({ isNowPlayingOpen: false, isQueueOpen: false, isLyricsOpen: false, isNowPlayingFullscreen: false })),
  openQueue: () => set({ isQueueOpen: true }),
  closeQueue: () => set({ isQueueOpen: false }),
  openJamSheet: () => set({ isJamSheetOpen: true }),
  closeJamSheet: () => set({ isJamSheetOpen: false }),
  openJoinJamSheet: (roomId) => set({ joinJamRoomId: roomId }),
  closeJoinJamSheet: () => set({ joinJamRoomId: null }),
  // A playlist (or Lagu Disukai) opens over whatever menu is showing, like an artist page does: the menu stays, and
  // closing it goes back there (it used to jump to Koleksi first, so back landed in Koleksi wherever it came from).
  openPlaylist: (playlistId) => set({ selectedPlaylistId: playlistId, detailStack: [], ...leaveNowPlaying() }),
  closePlaylist: () => set({ selectedPlaylistId: null }),
  openCollection: (collectionId) => set({ openedCollectionId: collectionId }),
  closeCollection: () => set({ openedCollectionId: null }),
  toggleLyrics: () => set((state) => ({ isLyricsOpen: !state.isLyricsOpen })),
  setLyricsOpen: (open) => set({ isLyricsOpen: open }),
  openFullscreenLyrics: () => set({ isNowPlayingFullscreen: true, isLyricsOpen: true, isNowPlayingOpen: true }),
  closeFullscreenLyrics: () => set({ isNowPlayingFullscreen: false }),
  openVideoTheater: (session) => set({ videoTheater: session }),
  closeVideoTheater: () => set({ videoTheater: null }),
  openRecap: (month) => set({ recapMonth: month ?? 'latest' }),
  closeRecap: () => set({ recapMonth: null }),
}));
