import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { App as CapApp } from '@capacitor/app';
import { Check, Folder, Search, Star, X } from 'lucide-react';
import { BrowseFilterBar, type SortOption } from './components/BrowseFilterBar';
import { DetailModal } from './components/DetailModal';
import { HeroBanner } from './components/HeroBanner';
import { LoginScreen } from './components/LoginScreen';
import { MediaRow } from './components/MediaRow';
import { Navbar, type NavTab } from './components/Navbar';
import { UpdateModal } from './components/UpdateModal';
import {
  APP_VERSION_NAME,
  checkForAppUpdate,
  isCapacitorNativeApp,
  type AppUpdateInfo,
} from './services/appUpdate';
import {
  SessionExpiredError,
  clearCachedLibrary,
  clearSession,
  fetchCollections,
  fetchItemDetails,
  fetchLibraryItems,
  fetchNextUpEpisodes,
  fetchPersonItems,
  fetchResumeItems,
  fetchUserViews,
  hydratePersistentAuthStorage,
  loadCachedLibrary,
  loadSavedSession,
  removeFromContinueWatching,
  removeSavedProfile,
  revokeServerSession,
  saveCachedLibrary,
  searchJellyfinCatalog,
  subscribeSessionUpdates,
  toggleFavorite,
  togglePlayedStatus,
  verifyAndRefreshSession,
  waitForStopReport,
} from './services/jellyfin';
import {
  listActiveDownloads,
  listOfflineRecords,
  subscribeOfflineDownloads,
} from './services/offlineDownloads';
import { getLocalizedTitleInfo, prefetchOfficialRoMeta } from './services/tmdb';
import { getCachedTranslation } from './services/translate';
import { useOfficialRoMetaVersion } from './components/TranslatedOverview';
import { jellyfinSrcSet } from './utils/images';
import { patchWatchProgress, withWatchProgress } from './utils/watchProgress';
import type {
  AuthSession,
  LibraryView,
  MediaItem,
  PersonCredit,
  PlaybackStartOptions,
} from './types/media';
import {
  I18nProvider,
  translateGenre,
  translateLibraryName,
  useI18n,
} from './i18n';
import { lazyWithRetry } from './utils/chunkRecovery';
import { exitTizenApp, initTvNavigation, isTizenTv } from './utils/tvNavigation';

const DownloadsView = lazyWithRetry(() =>
  import('./components/DownloadsView').then((m) => ({ default: m.DownloadsView }))
);
const FamilyAdminView = lazyWithRetry(() =>
  import('./components/FamilyAdminView').then((m) => ({ default: m.FamilyAdminView }))
);
const VideoPlayer = lazyWithRetry(() =>
  import('./components/VideoPlayer').then((m) => ({ default: m.VideoPlayer }))
);

const LazyViewFallback: React.FC<{ fullscreen?: boolean }> = ({ fullscreen }) => (
  <div
    className={
      fullscreen
        ? 'fixed inset-0 z-50 flex items-center justify-center bg-black'
        : 'flex min-h-[60vh] items-center justify-center pt-28'
    }
  >
    <div className="h-10 w-10 animate-spin rounded-full border-4 border-violet-500 border-t-transparent" />
  </div>
);

export const App: React.FC = () => {
  const [session, setSession] = useState<AuthSession | null>(() => loadSavedSession());
  const [switchingProfile, setSwitchingProfile] = useState(false);

  useEffect(() => {
    let active = true;
    const unsubscribe = subscribeSessionUpdates((updated) => {
      if (active) {
        setSession(updated);
      }
    });
    hydratePersistentAuthStorage().then(({ session: hydrated }) => {
      if (!active || !hydrated) return;
      setSession((curr) => curr || hydrated);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  return (
    <I18nProvider
      activeUserId={switchingProfile ? null : session?.userId}
      isHiddenProfile={session?.isHidden}
    >
      <AppContent
        session={session}
        setSession={setSession}
        switchingProfile={switchingProfile}
        setSwitchingProfile={setSwitchingProfile}
      />
    </I18nProvider>
  );
};

interface AppContentProps {
  session: AuthSession | null;
  setSession: React.Dispatch<React.SetStateAction<AuthSession | null>>;
  switchingProfile: boolean;
  setSwitchingProfile: React.Dispatch<React.SetStateAction<boolean>>;
}

const AppContent: React.FC<AppContentProps> = ({
  session,
  setSession,
  switchingProfile,
  setSwitchingProfile,
}) => {
  const { lang, t } = useI18n();
  const roMetaVersion = useOfficialRoMetaVersion(lang === 'ro');
  const tRef = useRef(t);
  tRef.current = t;
  const [sessionNotice, setSessionNotice] = useState<string | null>(null);
  const [expiredUsername, setExpiredUsername] = useState<string | null>(null);
  const [items, setItems] = useState<MediaItem[]>(() => {
    const saved = loadSavedSession();
    if (!saved || saved.isDemo) return [];
    return loadCachedLibrary(saved.userId)?.items || [];
  });
  const [resumeItems, setResumeItems] = useState<MediaItem[]>(() => {
    const saved = loadSavedSession();
    if (!saved || saved.isDemo) return [];
    return loadCachedLibrary(saved.userId)?.resumeItems || [];
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<NavTab>('home');
  const [tvSearchOpen, setTvSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedGenre, setSelectedGenre] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<SortOption>('recent');
  const [selectedItem, setSelectedItem] = useState<MediaItem | null>(null);
  const [playingItem, setPlayingItem] = useState<MediaItem | null>(null);
  const [playStartOptions, setPlayStartOptions] = useState<PlaybackStartOptions | undefined>(
    undefined
  );
  const [libraryViews, setLibraryViews] = useState<LibraryView[]>([]);
  const [selectedLibraryId, setSelectedLibraryId] = useState<string | null>(null);
  const [libraryViewItems, setLibraryViewItems] = useState<MediaItem[] | null>(null);
  const [collections, setCollections] = useState<MediaItem[]>([]);
  const [nextUpItems, setNextUpItems] = useState<MediaItem[]>([]);
  const [remoteSearchItems, setRemoteSearchItems] = useState<MediaItem[]>([]);
  const [remoteSearchPeople, setRemoteSearchPeople] = useState<PersonCredit[]>([]);
  const [selectedSearchPerson, setSelectedSearchPerson] = useState<PersonCredit | null>(null);
  const [selectedSearchPersonItems, setSelectedSearchPersonItems] = useState<MediaItem[]>([]);
  const [showExitToast, setShowExitToast] = useState(false);
  const [availableUpdate, setAvailableUpdate] = useState<AppUpdateInfo | null>(null);
  const [statusToast, setStatusToast] = useState<string | null>(null);
  const [offlineCount, setOfflineCount] = useState(() => listOfflineRecords().length);
  const [activeDownloadCount, setActiveDownloadCount] = useState(
    () => listActiveDownloads().length
  );

  const sessionRef = useRef(session);
  sessionRef.current = session;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const errorRef = useRef(error);
  errorRef.current = error;
  const lastSyncTsRef = useRef(0);
  const switchingProfileRef = useRef(switchingProfile);
  switchingProfileRef.current = switchingProfile;
  const availableUpdateRef = useRef(availableUpdate);
  availableUpdateRef.current = availableUpdate;
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const tvSearchOpenRef = useRef(tvSearchOpen);
  tvSearchOpenRef.current = tvSearchOpen;
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  const selectedGenreRef = useRef(selectedGenre);
  selectedGenreRef.current = selectedGenre;
  const selectedItemRef = useRef(selectedItem);
  selectedItemRef.current = selectedItem;
  const playingItemRef = useRef(playingItem);
  playingItemRef.current = playingItem;
  const exitConfirmUntilRef = useRef(0);
  const exitToastTimerRef = useRef<number | null>(null);
  const statusToastTimerRef = useRef<number | null>(null);

  const flashStatusToast = useCallback((msg: string) => {
    setStatusToast(msg);
    if (statusToastTimerRef.current) window.clearTimeout(statusToastTimerRef.current);
    statusToastTimerRef.current = window.setTimeout(() => {
      setStatusToast(null);
    }, 3200);
  }, []);

  useEffect(() => {
    const syncCounts = () => {
      setOfflineCount(listOfflineRecords().length);
      setActiveDownloadCount(listActiveDownloads().length);
    };
    syncCounts();
    return subscribeOfflineDownloads(syncCounts);
  }, []);

  // Preload VideoPlayer + hls.js chunk in the background shortly after mount so tapping Play
  // opens instantaneously and stays immune to mid-session bundle rotations.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      import('./components/VideoPlayer').catch(() => {});
    }, 1200);
    return () => window.clearTimeout(timer);
  }, []);

  // Automatically check Hostico app-version.json (with GitHub fallback) for a newer signed Android APK
  // 2s after startup and whenever returning to the foreground (throttled every 10 min)
  useEffect(() => {
    if (!isCapacitorNativeApp()) return;
    let active = true;
    let lastCheckedAt = 0;

    const runCheck = () => {
      if (!active || navigator.onLine === false || playingItemRef.current) return;
      const now = Date.now();
      if (now - lastCheckedAt < 10 * 60_000) return;
      lastCheckedAt = now;
      checkForAppUpdate().then((info) => {
        if (active && info) {
          setAvailableUpdate(info);
        }
      });
    };

    const timer = window.setTimeout(runCheck, 2000);
    const onForeground = () => {
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      runCheck();
    };

    document.addEventListener('visibilitychange', onForeground);
    document.addEventListener('resume', onForeground);
    window.addEventListener('online', runCheck);
    return () => {
      active = false;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onForeground);
      document.removeEventListener('resume', onForeground);
      window.removeEventListener('online', runCheck);
    };
  }, []);

  const handleManualUpdateCheck = useCallback(async () => {
    flashStatusToast(tRef.current.checkingForUpdates);
    const info = await checkForAppUpdate({ force: true });
    if (info) {
      setStatusToast(null);
      setAvailableUpdate(info);
    } else {
      flashStatusToast(`${tRef.current.onLatestVersion} (v${APP_VERSION_NAME})`);
    }
  }, [flashStatusToast]);

  const handleSessionExpired = useCallback((expiredSession: AuthSession) => {
    if (!expiredSession.isDemo) {
      removeSavedProfile(expiredSession.userId);
    }
    clearSession();
    setSession(null);
    setSwitchingProfile(false);
    setItems([]);
    setResumeItems([]);
    setSelectedItem(null);
    setPlayingItem(null);
    setError(null);
    setExpiredUsername(expiredSession.isDemo ? null : expiredSession.username);
    setSessionNotice(tRef.current.sessionExpiredNotice);
  }, [setSession, setSwitchingProfile]);

  const closePlayer = useCallback(() => {
    const closedItemId = playingItemRef.current?.id;
    setPlayingItem(null);
    setPlayStartOptions(undefined);
    const activeSession = sessionRef.current;
    if (activeSession && !activeSession.isDemo && navigator.onLine !== false) {
      // The player sends its final position while it unmounts, after this handler returns: wait for
      // that report, then refresh Continue Watching and the closed title everywhere it is listed, so
      // reopening it offers Resume at the saved position instead of starting over.
      waitForStopReport(closedItemId)
        .then(() =>
          Promise.all([
            fetchResumeItems(activeSession),
            closedItemId ? fetchItemDetails(activeSession, closedItemId) : Promise.resolve(null),
          ])
        )
        .then(([nextResume, fresh]) => {
          if (sessionRef.current?.userId !== activeSession.userId) return;
          setResumeItems(nextResume);
          let nextItems = itemsRef.current;
          if (closedItemId && fresh) {
            nextItems = patchWatchProgress(nextItems, closedItemId, fresh);
            if (nextItems !== itemsRef.current) {
              itemsRef.current = nextItems;
              setItems(nextItems);
            }
            setLibraryViewItems((prev) =>
              prev ? patchWatchProgress(prev, closedItemId, fresh) : prev
            );
            setRemoteSearchItems((prev) => patchWatchProgress(prev, closedItemId, fresh));
            setNextUpItems((prev) => patchWatchProgress(prev, closedItemId, fresh));
            setSelectedItem((prev) =>
              prev && prev.id === closedItemId ? withWatchProgress(prev, fresh) : prev
            );
          }
          if (nextItems.length > 0) {
            saveCachedLibrary(activeSession.userId, nextItems, nextResume);
          }
        })
        .catch((err) => {
          if (err instanceof SessionExpiredError) {
            handleSessionExpired(activeSession);
          }
        });
    }
  }, [handleSessionExpired]);

  const nextEpStartOptsRef = useRef<PlaybackStartOptions>({ startFromBeginning: true });
  const handlePlayNextEpisode = useCallback((nextEp: MediaItem) => {
    setPlayStartOptions(nextEpStartOptsRef.current);
    setPlayingItem(nextEp);
  }, []);

  const loadLibrary = useCallback(
    async (activeSession: AuthSession, options?: { background?: boolean }) => {
      const cached = !activeSession.isDemo
        ? loadCachedLibrary(activeSession.userId)
        : null;
      const hasVisibleCatalog = Boolean(options?.background || (cached && cached.items.length > 0));

      if (!hasVisibleCatalog) {
        setLoading(true);
      }
      setError(null);
      try {
        const [library, resume, views, boxSets, nextUp] = await Promise.all([
          fetchLibraryItems(activeSession),
          fetchResumeItems(activeSession),
          fetchUserViews(activeSession),
          fetchCollections(activeSession),
          fetchNextUpEpisodes(activeSession),
        ]);
        lastSyncTsRef.current = Date.now();
        setItems(library);
        setResumeItems(resume);
        setLibraryViews(views);
        setCollections(boxSets);
        setNextUpItems(nextUp);
        if (!activeSession.isDemo) {
          saveCachedLibrary(activeSession.userId, library, resume);
        }
      } catch (err) {
        if (err instanceof SessionExpiredError) {
          handleSessionExpired(activeSession);
          return;
        }
        // Only show blocking error screen when there is no cached catalog to display
        if (!hasVisibleCatalog && itemsRef.current.length === 0) {
          setError(err instanceof Error ? err.message : 'Failed to load library');
        } else if (!options?.background) {
          flashStatusToast(tRef.current.offlineShowingCached);
        }
        // If offline / Airplane Mode and user already has saved downloads, jump straight to them
        if (navigator.onLine === false && listOfflineRecords().length > 0 && itemsRef.current.length === 0) {
          setActiveTab('downloads');
        }
      } finally {
        setLoading(false);
      }
    },
    [handleSessionExpired, flashStatusToast]
  );

  // Load items scoped to a specific Jellyfin Library View when selected
  useEffect(() => {
    if (!session || !selectedLibraryId) {
      setLibraryViewItems(null);
      return;
    }
    let active = true;
    fetchLibraryItems(session, selectedLibraryId)
      .then((list) => {
        if (active) setLibraryViewItems(list);
      })
      .catch(() => {
        if (active) setLibraryViewItems([]);
      });
    return () => {
      active = false;
    };
  }, [session, selectedLibraryId]);

  // Debounced live Jellyfin server search (finds actors, directors, tags, and collections)
  useEffect(() => {
    const q = searchQuery.trim();
    setSelectedSearchPerson(null);
    setSelectedSearchPersonItems([]);
    if (!session || session.isDemo || q.length < 2) {
      setRemoteSearchItems([]);
      setRemoteSearchPeople([]);
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      searchJellyfinCatalog(session, q).then(({ items: foundItems, people: foundPeople }) => {
        if (!active) return;
        setRemoteSearchItems(foundItems);
        setRemoteSearchPeople(foundPeople);
      });
    }, 250);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [session, searchQuery]);

  useEffect(() => {
    return initTvNavigation();
  }, []);

  // Auto-recover & silently revalidate token when network returns, app comes to foreground, or periodically
  useEffect(() => {
    const revalidateInBackground = (active: AuthSession) => {
      verifyAndRefreshSession(active).then((result) => {
        if (result.status === 'valid') {
          if (
            result.session.accessToken !== active.accessToken ||
            result.session.isAdmin !== active.isAdmin ||
            result.session.isHidden !== active.isHidden ||
            result.session.username !== active.username
          ) {
            setSession(result.session);
          }
        } else if (result.status === 'unauthorized' && !playingItemRef.current) {
          handleSessionExpired(active);
        }
      });
    };

    const onOnline = () => {
      const active = sessionRef.current;
      if (!active || active.isDemo) return;
      revalidateInBackground(active);
      if (errorRef.current || itemsRef.current.length === 0 || Date.now() - lastSyncTsRef.current > 30_000) {
        loadLibrary(active, { background: itemsRef.current.length > 0 });
      }
    };
    const onForeground = () => {
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      const active = sessionRef.current;
      if (!active || active.isDemo || navigator.onLine === false) return;
      const lastVerified = active.lastVerifiedAt || 0;
      if (Date.now() - lastVerified > 60_000) {
        revalidateInBackground(active);
      }
      if (!playingItemRef.current && (errorRef.current || Date.now() - lastSyncTsRef.current > 60_000)) {
        loadLibrary(active, { background: itemsRef.current.length > 0 });
      }
    };
    const keepAliveTimer = window.setInterval(() => {
      if (document.visibilityState !== 'visible' || navigator.onLine === false) return;
      const active = sessionRef.current;
      if (!active || active.isDemo) return;
      revalidateInBackground(active);
    }, 15 * 60_000);

    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onForeground);
    document.addEventListener('resume', onForeground);
    return () => {
      window.clearInterval(keepAliveTimer);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onForeground);
      document.removeEventListener('resume', onForeground);
    };
  }, [loadLibrary, handleSessionExpired, setSession]);

  // Logical navigation depth across all stacked in-app views/modals (0 = Home screen).
  const navDepth =
    (activeTab !== 'home' ? 1 : 0) +
    (selectedGenre ? 1 : 0) +
    (searchQuery.trim() || tvSearchOpen ? 1 : 0) +
    (selectedItem ? 1 : 0) +
    (playingItem ? 1 : 0) +
    (switchingProfile ? 1 : 0) +
    (availableUpdate ? 1 : 0);
  const navDepthRef = useRef(navDepth);
  navDepthRef.current = navDepth;

  // Track user-activated browser history entries pushed by the web/PWA app.
  const historyDepthRef = useRef(0);
  const homeGuardArmedRef = useRef(false);
  const suppressPopStateRef = useRef(0);

  const hasUserActivation = () => {
    try {
      const ua = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
      return ua ? ua.isActive : true;
    } catch {
      return true;
    }
  };

  const syncWebHistoryToDepth = useCallback((targetDepth: number) => {
    if (isCapacitorNativeApp() || isTizenTv()) return;
    try {
      // Only push new history entries while Chromium/browser user activation is active,
      // otherwise Chrome's History Manipulation Intervention marks them skippable and exits the app!
      if (targetDepth > historyDepthRef.current) {
        if (!hasUserActivation()) return;
        if (!homeGuardArmedRef.current) {
          window.history.pushState({ qsApp: true, depth: 0, guard: true }, '', window.location.href);
          homeGuardArmedRef.current = true;
        }
        while (historyDepthRef.current < targetDepth) {
          const next = historyDepthRef.current + 1;
          window.history.pushState({ qsApp: true, depth: next }, '', window.location.href);
          historyDepthRef.current = next;
        }
      } else if (targetDepth < historyDepthRef.current) {
        const delta = historyDepthRef.current - targetDepth;
        historyDepthRef.current = targetDepth;
        suppressPopStateRef.current += 1;
        window.history.go(-delta);
      }
    } catch {
      // Ignore history restrictions
    }
  }, []);

  // Keep browser history stack synced as the user opens/closes tabs, search, details, player, etc.
  useEffect(() => {
    syncWebHistoryToDepth(navDepth);
  }, [navDepth, syncWebHistoryToDepth]);

  // Unified Back button handler for Web/PWA (browser Back), Android APK (Capacitor backButton),
  // and Samsung Smart TV (Escape/Return):
  // Navigates back through Update -> Profile Switch -> Player -> Detail -> Search -> Genre -> Tabs -> Home,
  // then asks for double-Back to exit.
  useEffect(() => {
    const isNativeAndroid = isCapacitorNativeApp();
    const isTizen = isTizenTv();

    const armWebHomeGuardOnGesture = () => {
      if (isNativeAndroid || isTizen) return;
      try {
        if (!homeGuardArmedRef.current && historyDepthRef.current === 0) {
          window.history.pushState({ qsApp: true, depth: 0, guard: true }, '', window.location.href);
          homeGuardArmedRef.current = true;
        }
        if (navDepthRef.current > historyDepthRef.current) {
          syncWebHistoryToDepth(navDepthRef.current);
        }
      } catch {
        // Ignore history restrictions
      }
    };

    const handleBackStep = (source: 'popstate' | 'capacitor' | 'key') => {
      if (availableUpdateRef.current) {
        setAvailableUpdate(null);
        return;
      }
      if (switchingProfileRef.current) {
        setSwitchingProfile(false);
        return;
      }
      if (playingItemRef.current) {
        closePlayer();
        return;
      }
      if (selectedItemRef.current) {
        setSelectedItem(null);
        return;
      }
      if (tvSearchOpenRef.current) {
        setTvSearchOpen(false);
        setSearchQuery('');
        setSelectedSearchPerson(null);
        setSelectedSearchPersonItems([]);
        return;
      }
      if (searchQueryRef.current.trim()) {
        setSearchQuery('');
        return;
      }
      if (selectedGenreRef.current) {
        setSelectedGenre(null);
        return;
      }
      if (activeTabRef.current !== 'home') {
        setActiveTab('home');
        return;
      }

      const now = Date.now();
      if (now < exitConfirmUntilRef.current) {
        // Confirmed second Back press within 2.2s: exit cleanly
        setShowExitToast(false);
        if (source === 'capacitor') {
          CapApp.exitApp().catch(() => {});
        } else if (source === 'key' && isTizen) {
          exitTizenApp();
        }
        return;
      }

      exitConfirmUntilRef.current = now + 2200;
      setShowExitToast(true);
      if (exitToastTimerRef.current) window.clearTimeout(exitToastTimerRef.current);
      exitToastTimerRef.current = window.setTimeout(() => {
        setShowExitToast(false);
      }, 2200);
    };

    const onPopState = () => {
      if (isNativeAndroid || isTizen) return;
      if (suppressPopStateRef.current > 0) {
        suppressPopStateRef.current -= 1;
        return;
      }
      if (historyDepthRef.current > 0) {
        historyDepthRef.current -= 1;
      } else if (homeGuardArmedRef.current) {
        homeGuardArmedRef.current = false;
      }
      handleBackStep('popstate');
    };

    const onEscapeKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // VideoPlayer handles its own Escape/Back while mounted
      if (playingItemRef.current) return;
      handleBackStep('key');
    };

    if (!isNativeAndroid && !isTizen) {
      window.addEventListener('pointerdown', armWebHomeGuardOnGesture, { passive: true });
      window.addEventListener('keydown', armWebHomeGuardOnGesture, { passive: true });
      window.addEventListener('popstate', onPopState);
    }
    window.addEventListener('keydown', onEscapeKey);

    let capBackHandle: { remove: () => Promise<void> } | null = null;
    let disposed = false;
    if (isNativeAndroid) {
      CapApp.addListener('backButton', () => {
        handleBackStep('capacitor');
      })
        .then((handle) => {
          if (disposed) {
            handle.remove().catch(() => {});
          } else {
            capBackHandle = handle;
          }
        })
        .catch(() => {});
    }

    return () => {
      disposed = true;
      if (capBackHandle) {
        capBackHandle.remove().catch(() => {});
      }
      if (!isNativeAndroid && !isTizen) {
        window.removeEventListener('pointerdown', armWebHomeGuardOnGesture);
        window.removeEventListener('keydown', armWebHomeGuardOnGesture);
        window.removeEventListener('popstate', onPopState);
      }
      window.removeEventListener('keydown', onEscapeKey);
      if (exitToastTimerRef.current) window.clearTimeout(exitToastTimerRef.current);
      if (statusToastTimerRef.current) window.clearTimeout(statusToastTimerRef.current);
    };
  }, [closePlayer, syncWebHistoryToDepth]);

  // Hydrate cached catalog immediately & refresh from Jellyfin whenever the active user changes
  const activeSessionKey = session ? `${session.serverUrl}:${session.userId}:${session.accessToken}` : null;
  useEffect(() => {
    if (!session) return;
    if (!session.isDemo) {
      const cached = loadCachedLibrary(session.userId);
      if (cached) {
        setItems(cached.items);
        setResumeItems(cached.resumeItems);
      } else {
        setItems([]);
        setResumeItems([]);
      }
    }
    loadLibrary(session);
    if (!session.isDemo) {
      verifyAndRefreshSession(session).then((result) => {
        if (result.status === 'valid') {
          if (
            result.session.accessToken !== session.accessToken ||
            result.session.isAdmin !== session.isAdmin ||
            result.session.isHidden !== session.isHidden ||
            result.session.username !== session.username
          ) {
            setSession(result.session);
          }
        } else if (result.status === 'unauthorized') {
          handleSessionExpired(session);
        }
      });
    }
  }, [activeSessionKey, loadLibrary, handleSessionExpired, setSession]);

  const handleLogin = (nextSession: AuthSession) => {
    setSessionNotice(null);
    setExpiredUsername(null);
    setSession(nextSession);
    setSwitchingProfile(false);
    setSelectedItem(null);
    setPlayingItem(null);
    setSearchQuery('');
    setActiveTab('home');
  };

  const handleSignOut = () => {
    if (session && !session.isDemo) {
      void revokeServerSession(session);
      removeSavedProfile(session.userId);
      if (session.isHidden) {
        clearCachedLibrary(session.userId);
      }
    }
    clearSession();
    setSession(null);
    setSessionNotice(null);
    setExpiredUsername(null);
    setSwitchingProfile(false);
    setItems([]);
    setResumeItems([]);
    setSelectedItem(null);
    setPlayingItem(null);
    setActiveTab('home');
  };

  const handleToggleFavorite = async (item: MediaItem) => {
    if (!session) return;
    try {
      const next = await toggleFavorite(session, item.id, !!item.isFavorite);
      setItems((prev) =>
        prev.map((i) => (i.id === item.id ? { ...i, isFavorite: next } : i))
      );
      setResumeItems((prev) =>
        prev.map((i) => (i.id === item.id ? { ...i, isFavorite: next } : i))
      );
      setSelectedItem((prev) =>
        prev && prev.id === item.id ? { ...prev, isFavorite: next } : prev
      );
      setPlayingItem((prev) =>
        prev && prev.id === item.id ? { ...prev, isFavorite: next } : prev
      );
    } catch {
      // Ignore transient error
    }
  };

  const handleTogglePlayed = async (item: MediaItem) => {
    if (!session) return;
    try {
      const next = await togglePlayedStatus(session, item.id, !!item.isPlayed);
      const patch = (i: MediaItem): MediaItem =>
        i.id === item.id
          ? {
              ...i,
              isPlayed: next,
              playedPercentage: next ? 100 : 0,
              resumePositionSeconds: next ? undefined : i.resumePositionSeconds,
            }
          : i;
      setItems((prev) => prev.map(patch));
      setResumeItems((prev) => (next ? prev.filter((i) => i.id !== item.id) : prev.map(patch)));
      setSelectedItem((prev) => (prev && prev.id === item.id ? patch(prev) : prev));
      flashStatusToast(next ? t.markedPlayed : t.markedUnplayed);
    } catch {
      flashStatusToast(t.couldNotUpdateWatched);
    }
  };

  const handleRemoveContinueWatching = async (item: MediaItem) => {
    if (!session) return;
    setResumeItems((prev) => prev.filter((i) => i.id !== item.id));
    setItems((prev) =>
      prev.map((i) =>
        i.id === item.id ? { ...i, playedPercentage: 0, resumePositionSeconds: undefined } : i
      )
    );
    try {
      await removeFromContinueWatching(session, item.id);
      flashStatusToast(`${t.removedFromContinue} · ${item.name}`);
    } catch {
      flashStatusToast(t.couldNotUpdateContinue);
    }
  };

  const handleSelectSearchPerson = async (person: PersonCredit) => {
    if (!session) return;
    if (selectedSearchPerson?.id === person.id) {
      setSelectedSearchPerson(null);
      setSelectedSearchPersonItems([]);
      return;
    }
    setSelectedSearchPerson(person);
    const list = await fetchPersonItems(session, person.id);
    setSelectedSearchPersonItems(list);
  };

  const handleSearchChange = (q: string) => {
    setSearchQuery(q);
    if (q.trim() && (activeTab === 'downloads' || activeTab === 'family')) {
      setActiveTab('home');
    }
  };

  const handleTabChange = (tab: NavTab) => {
    setActiveTab(tab);
    setTvSearchOpen(false);
    setSelectedGenre(null);
    if (isTizenTv()) {
      setSearchQuery('');
      setSortBy('recent');
    }
    if (tab !== 'home') {
      setSelectedLibraryId(null);
    }
  };

  const tabBaseItems = useMemo(() => {
    const source = activeTab === 'home' && selectedLibraryId && libraryViewItems !== null
      ? libraryViewItems
      : items;
    return source.filter((item) => {
      if (activeTab === 'movies' && item.type !== 'Movie') return false;
      if (activeTab === 'series' && item.type !== 'Series') return false;
      if (activeTab === 'mylist' && !item.isFavorite) return false;
      return true;
    });
  }, [items, libraryViewItems, selectedLibraryId, activeTab]);

  const availableGenres = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of tabBaseItems) {
      for (const genre of item.genres) {
        if (!genre || genre === 'Featured') continue;
        counts.set(genre, (counts.get(genre) || 0) + 1);
      }
    }
    return [...counts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }, [tabBaseItems]);

  // Background-enrich catalog items with official Romanian titles (TMDB / Wikidata) when in RO mode
  useEffect(() => {
    if (lang !== 'ro') return;
    const targets = [...items, ...resumeItems, ...remoteSearchItems];
    if (targets.length > 0) {
      prefetchOfficialRoMeta(targets);
    }
  }, [lang, items, resumeItems, remoteSearchItems]);

  const filteredItems = useMemo(() => {
    void roMetaVersion;
    if (selectedSearchPerson) {
      return selectedSearchPersonItems;
    }

    const fold = (s: string) =>
      s
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');
    const q = fold(searchQuery.trim());
    const localMatched = tabBaseItems.filter((item) => {
      if (selectedGenre && !item.genres.includes(selectedGenre)) return false;
      if (!q) return true;
      const cachedRoOverview = getCachedTranslation(item.overview, 'ro');
      const roTitle = getLocalizedTitleInfo(item, 'ro').title;
      return (
        fold(item.name).includes(q) ||
        (roTitle !== item.name ? fold(roTitle).includes(q) : false) ||
        fold(item.overview).includes(q) ||
        (cachedRoOverview ? fold(cachedRoOverview).includes(q) : false) ||
        String(item.year || '').includes(q) ||
        item.genres.some(
          (g) =>
            fold(g).includes(q) ||
            fold(translateGenre(g, 'ro')).includes(q) ||
            fold(translateGenre(g, 'en')).includes(q)
        )
      );
    });

    // Merge server-side Jellyfin search hits (collections, tags, aliases) without duplicates
    let matched = localMatched;
    if (q && remoteSearchItems.length > 0 && !selectedGenre) {
      const seen = new Set(localMatched.map((i) => i.id));
      const extras = remoteSearchItems.filter((i) => {
        if (seen.has(i.id)) return false;
        if (activeTab === 'movies' && i.type !== 'Movie') return false;
        if (activeTab === 'series' && i.type !== 'Series') return false;
        if (activeTab === 'mylist' && !i.isFavorite) return false;
        return true;
      });
      if (extras.length > 0) {
        matched = [...localMatched, ...extras];
      }
    }

    if (sortBy === 'rating') {
      return [...matched].sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0));
    }
    if (sortBy === 'year') {
      return [...matched].sort((a, b) => (b.year ?? 0) - (a.year ?? 0));
    }
    if (sortBy === 'az') {
      return [...matched].sort((a, b) => a.name.localeCompare(b.name));
    }
    return matched;
  }, [
    tabBaseItems,
    selectedGenre,
    searchQuery,
    sortBy,
    remoteSearchItems,
    selectedSearchPerson,
    selectedSearchPersonItems,
    activeTab,
  ]);

  const isTv = isTizenTv();

  const recentlyAddedItems = useMemo(
    () => (isTv ? filteredItems.slice(0, 18) : filteredItems.slice(0, 30)),
    [filteredItems, isTv]
  );

  const genreRows = useMemo(() => {
    const maxPerRow = isTv ? 16 : 24;
    const maxRows = isTv ? 6 : 8;
    const map = new Map<string, MediaItem[]>();
    for (const item of filteredItems) {
      for (const genre of item.genres) {
        if (genre === 'Featured') continue;
        const list = map.get(genre) || [];
        if (list.length < maxPerRow) {
          list.push(item);
        }
        map.set(genre, list);
      }
    }
    return [...map.entries()]
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, maxRows);
  }, [filteredItems, isTv]);

  const heroItem = useMemo(() => {
    if (tabBaseItems.length === 0) return null;
    return (
      tabBaseItems.find((i) => Boolean(i.backdropUrl && i.backdropUrl !== i.posterUrl)) ||
      tabBaseItems[0]
    );
  }, [tabBaseItems]);

  const isFilteredGridMode = Boolean(
    tvSearchOpen || searchQuery.trim() || selectedGenre || sortBy !== 'recent'
  );

  const showHero = Boolean(heroItem && activeTab === 'home' && !isFilteredGridMode && !selectedLibraryId);
  const showGridSection = Boolean(
    isFilteredGridMode ||
      selectedSearchPerson ||
      selectedLibraryId ||
      activeTab === 'movies' ||
      activeTab === 'series' ||
      activeTab === 'mylist'
  );

  if (!session || switchingProfile) {
    return (
      <>
        <LoginScreen
          onLogin={handleLogin}
          onCancel={session ? () => setSwitchingProfile(false) : undefined}
          activeUserId={session?.userId}
          sessionNotice={switchingProfile ? null : sessionNotice}
          prefillUsername={switchingProfile ? null : expiredUsername}
        />
        {availableUpdate && (
          <UpdateModal update={availableUpdate} onClose={() => setAvailableUpdate(null)} />
        )}
      </>
    );
  }

  return (
    <div className="min-h-screen bg-obsidian text-white pb-[calc(5.5rem+var(--app-safe-bottom))]">
      <Navbar
        session={session}
        activeTab={activeTab}
        onTabChange={handleTabChange}
        searchQuery={searchQuery}
        onSearchChange={handleSearchChange}
        onSwitchProfile={() => setSwitchingProfile(true)}
        onCheckUpdates={handleManualUpdateCheck}
        onSignOut={handleSignOut}
        downloadCount={offlineCount}
        activeDownloadCount={activeDownloadCount}
        tvSearchActive={tvSearchOpen}
        onToggleTvSearch={() => {
          setTvSearchOpen((prev) => {
            const next = !prev;
            if (!next) {
              setSearchQuery('');
              setSelectedSearchPerson(null);
              setSelectedSearchPersonItems([]);
            }
            return next;
          });
        }}
      />

      {activeTab === 'family' && session.isAdmin ? (
        <Suspense fallback={<LazyViewFallback />}>
          <FamilyAdminView session={session} />
        </Suspense>
      ) : activeTab === 'downloads' ? (
        <Suspense fallback={<LazyViewFallback />}>
          <DownloadsView onPlayOffline={setPlayingItem} />
        </Suspense>
      ) : loading ? (
        <div className="flex min-h-screen items-center justify-center">
          <div className="text-center">
            <div className="mx-auto h-12 w-12 animate-spin rounded-full border-4 border-white border-t-transparent" />
            <p className="mt-4 text-base font-medium text-zinc-300">{t.loadingCinema}</p>
          </div>
        </div>
      ) : error ? (
        <div className="flex min-h-screen flex-col items-center justify-center px-4 text-center">
          <p className="text-red-300 text-base max-w-md">{error}</p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
            <button
              data-tv-pill={isTv ? 'true' : undefined}
              onClick={() => loadLibrary(session)}
              className="rounded-full bg-white px-6 py-3 text-sm font-extrabold text-obsidian hover:bg-zinc-200"
            >
              {t.retry}
            </button>
            {offlineCount > 0 && (
              <button
                onClick={() => setActiveTab('downloads')}
                className="rounded-full border border-emerald-400/30 bg-emerald-500/15 px-5 py-3 text-sm font-semibold text-emerald-200 hover:bg-emerald-500/25"
              >
                {t.openOfflineDownloads} ({offlineCount})
              </button>
            )}
          </div>
        </div>
      ) : (
        <main>
          {showHero && heroItem && (
            <HeroBanner
              item={heroItem}
              onPlay={(item) =>
                item.type === 'Series' ? setSelectedItem(item) : setPlayingItem(item)
              }
              onMoreInfo={setSelectedItem}
              onToggleFavorite={handleToggleFavorite}
            />
          )}

          <div
            className={
              isTv
                ? `w-full ${
                    showHero
                      ? '-mt-10 relative z-10'
                      : 'pt-[calc(6.2rem+var(--app-safe-top))]'
                  }`
                : `mx-auto max-w-[1600px] ${
                    showHero
                      ? '-mt-10 relative z-10'
                      : 'pt-[calc(7.5rem+var(--app-safe-top))]'
                  }`
            }
          >
            {activeTab === 'home' && !isFilteredGridMode && !selectedLibraryId && resumeItems.length > 0 && (
              <MediaRow
                title={t.continueWatching}
                items={resumeItems}
                showProgress
                onSelect={setSelectedItem}
                onPlay={(item) => {
                  setPlayStartOptions(undefined);
                  setPlayingItem(item);
                }}
                onToggleFavorite={handleToggleFavorite}
                onTogglePlayed={handleTogglePlayed}
                onRemoveContinueWatching={handleRemoveContinueWatching}
              />
            )}

            {activeTab === 'home' && !isFilteredGridMode && !selectedLibraryId && nextUpItems.length > 0 && (
              <MediaRow
                title={t.upNext}
                items={nextUpItems}
                onSelect={setSelectedItem}
                onPlay={(item) => {
                  setPlayStartOptions(undefined);
                  setPlayingItem(item);
                }}
                onToggleFavorite={handleToggleFavorite}
                onTogglePlayed={handleTogglePlayed}
              />
            )}

            {/* Real Jellyfin Library View Pills (e.g. All Libraries · Movies · Shows · Private) */}
            {activeTab === 'home' && libraryViews.length > 1 && !searchQuery.trim() && !tvSearchOpen && (
              <div
                data-tv-row="library-views"
                className={
                  isTv
                    ? 'no-scrollbar mb-6 flex items-center gap-3 overflow-x-auto px-[3.8vw] py-2'
                    : 'no-scrollbar mb-3 flex items-center gap-2 overflow-x-auto px-4 sm:px-8'
                }
              >
                <button
                  data-tv-pill={isTv ? 'true' : undefined}
                  onClick={() => {
                    setSelectedLibraryId(null);
                    setSelectedGenre(null);
                  }}
                  className={
                    isTv
                      ? `flex flex-shrink-0 items-center gap-2 rounded-full border px-5 py-2.5 text-sm font-bold transition ${
                          selectedLibraryId === null
                            ? 'border-white/30 bg-white/20 text-white'
                            : 'border-white/15 bg-[#121626]/95 text-zinc-300'
                        }`
                      : `flex flex-shrink-0 items-center gap-1.5 rounded-full border px-3.5 py-1.5 text-xs font-bold transition ${
                          selectedLibraryId === null
                            ? 'border-violet-400 bg-violet-600 text-white shadow-lg shadow-violet-900/30'
                            : 'border-white/15 bg-white/5 text-zinc-300 hover:bg-white/15 hover:text-white'
                        }`
                  }
                >
                  <Folder className={isTv ? 'h-4 w-4' : 'h-3.5 w-3.5'} />
                  {t.allLibraries}
                </button>
                {libraryViews.map((view) => {
                  const active = selectedLibraryId === view.id;
                  return (
                    <button
                      key={view.id}
                      data-tv-pill={isTv ? 'true' : undefined}
                      onClick={() => {
                        setSelectedLibraryId(active ? null : view.id);
                        setSelectedGenre(null);
                      }}
                      className={
                        isTv
                          ? `flex flex-shrink-0 items-center gap-2 rounded-full border px-5 py-2.5 text-sm font-bold transition ${
                              active
                                ? 'border-white/30 bg-white/20 text-white'
                                : 'border-white/15 bg-[#121626]/95 text-zinc-300'
                            }`
                          : `flex flex-shrink-0 items-center gap-1.5 rounded-full border px-3.5 py-1.5 text-xs font-bold transition ${
                              active
                                ? 'border-violet-400 bg-violet-600 text-white shadow-lg shadow-violet-900/30'
                                : 'border-white/15 bg-white/5 text-zinc-300 hover:bg-white/15 hover:text-white'
                            }`
                      }
                    >
                      {translateLibraryName(view.name, lang)}
                    </button>
                  );
                })}
              </div>
            )}

            {/* Desktop & Mobile: Prominent Search + Genre Filter Pills + Sort Bar */}
            {!isTv && (
              <BrowseFilterBar
                searchQuery={searchQuery}
                onSearchChange={handleSearchChange}
                genres={availableGenres}
                selectedGenre={selectedGenre}
                onSelectGenre={setSelectedGenre}
                sortBy={sortBy}
                onSortChange={setSortBy}
                totalMatching={filteredItems.length}
              />
            )}

            {/* Smart TV Dedicated Search & Browse Filter Header (hidden on TV Home so Home stays pure cinema!) */}
            {isTv && showGridSection && (
              <section className="mb-6 px-[3.8vw]">
                {tvSearchOpen && (
                  <div className="mb-5 flex items-center gap-4 rounded-2xl border border-white/20 bg-[#121626] px-5 py-3.5 shadow-2xl">
                    <Search className="h-6 w-6 flex-shrink-0 text-zinc-300" />
                    <input
                      autoFocus
                      data-tv-default-focus="true"
                      type="text"
                      value={searchQuery}
                      onChange={(e) => handleSearchChange(e.target.value)}
                      placeholder={t.searchPlaceholderTv}
                      className="flex-1 bg-transparent text-lg font-semibold text-white placeholder-zinc-500 outline-none"
                    />
                    {searchQuery && (
                      <button
                        data-tv-pill="true"
                        type="button"
                        onClick={() => handleSearchChange('')}
                        className="flex items-center gap-1.5 rounded-full border border-white/15 bg-white/10 px-4 py-1.5 text-sm font-bold text-zinc-200"
                      >
                        <X className="h-4 w-4" />
                        {t.clear}
                      </button>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-4">
                  <h1 className="text-3xl font-black tracking-tight text-white">
                    {selectedSearchPerson
                      ? lang === 'ro'
                        ? `Titluri cu ${selectedSearchPerson.name}`
                        : `Titles with ${selectedSearchPerson.name}`
                      : tvSearchOpen && !searchQuery.trim()
                      ? t.searchCatalog
                      : searchQuery.trim()
                      ? lang === 'ro'
                        ? `Rezultate pentru „${searchQuery.trim()}”`
                        : `Results for "${searchQuery.trim()}"`
                      : selectedLibraryId
                      ? translateLibraryName(
                          libraryViews.find((v) => v.id === selectedLibraryId)?.name || t.catalog,
                          lang
                        )
                      : activeTab === 'movies'
                      ? t.navMovies
                      : activeTab === 'series'
                      ? t.tvSeries
                      : activeTab === 'mylist'
                      ? t.navMyList
                      : t.catalog}{' '}
                    <span className="ml-1 text-lg font-semibold text-zinc-400">
                      ({filteredItems.length})
                    </span>
                  </h1>

                  {/* Focusable TV Sort Pills (replaces ugly native <select> popup on TV!) */}
                  <div data-tv-row="tv-sort" className="flex items-center gap-2">
                    {(
                      [
                        { id: 'recent', label: t.sortRecentShort },
                        { id: 'rating', label: t.sortTopRated },
                        { id: 'year', label: t.sortNewestShort },
                        { id: 'az', label: t.sortAzShort },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        data-tv-pill="true"
                        type="button"
                        onClick={() => setSortBy(opt.id)}
                        className={`rounded-full border px-4 py-2 text-xs font-bold transition ${
                          sortBy === opt.id
                            ? 'border-white/35 bg-white/20 text-white'
                            : 'border-white/12 bg-[#121626] text-zinc-300'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Focusable TV Genre Pills */}
                {availableGenres.length > 0 && activeTab !== 'mylist' && (
                  <div
                    data-tv-row="tv-genres"
                    className="no-scrollbar mt-4 flex items-center gap-2.5 overflow-x-auto py-2"
                  >
                    <button
                      data-tv-pill="true"
                      type="button"
                      onClick={() => setSelectedGenre(null)}
                      className={`flex-shrink-0 rounded-full border px-5 py-2 text-xs font-bold transition ${
                        selectedGenre === null
                          ? 'border-white/35 bg-white/20 text-white'
                          : 'border-white/12 bg-[#121626] text-zinc-300'
                      }`}
                    >
                      {t.allGenres}
                    </button>
                    {availableGenres.map((g) => {
                      const active = selectedGenre === g.name;
                      return (
                        <button
                          key={g.name}
                          data-tv-pill="true"
                          type="button"
                          onClick={() => setSelectedGenre(active ? null : g.name)}
                          className={`flex flex-shrink-0 items-center gap-2 rounded-full border px-5 py-2 text-xs font-bold transition ${
                            active
                              ? 'border-white/35 bg-white/20 text-white'
                              : 'border-white/12 bg-[#121626] text-zinc-300'
                          }`}
                        >
                          <span>{translateGenre(g.name, lang)}</span>
                          <span className="opacity-65">{g.count}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </section>
            )}

            {/* Matching Actors / Directors from live Jellyfin Search */}
            {searchQuery.trim().length >= 2 && remoteSearchPeople.length > 0 && (
              <div className={isTv ? 'mb-6 px-[3.8vw]' : 'mb-5 px-4 sm:px-8'}>
                <div className="mb-2 text-xs font-bold uppercase tracking-wider text-zinc-400">
                  {t.castAndCrew}
                </div>
                <div
                  data-tv-row="search-people"
                  className="no-scrollbar flex items-center gap-3 overflow-x-auto py-1.5"
                >
                  {remoteSearchPeople.map((person) => {
                    const active = selectedSearchPerson?.id === person.id;
                    return (
                      <button
                        key={person.id}
                        data-tv-pill={isTv ? 'true' : undefined}
                        onClick={() => handleSelectSearchPerson(person)}
                        className={`flex flex-shrink-0 items-center gap-2.5 rounded-full border py-1.5 pl-2 pr-4 text-xs font-bold transition ${
                          active
                            ? isTv
                              ? 'border-white/35 bg-white/20 text-white'
                              : 'border-violet-400 bg-violet-600 text-white shadow-lg'
                            : 'border-white/15 bg-[#121626] text-zinc-200 hover:bg-white/15'
                        }`}
                      >
                        <div className="h-8 w-8 overflow-hidden rounded-full bg-surface-elevated flex-shrink-0 flex items-center justify-center text-xs font-black text-zinc-300">
                          {person.avatarUrl ? (
                            <img
                              src={person.avatarUrl}
                              alt={person.name}
                              className="h-full w-full object-cover"
                            />
                          ) : (
                            person.name.charAt(0).toUpperCase()
                          )}
                        </div>
                        <span>{person.name}</span>
                        {active && <X className="h-4 w-4" />}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {filteredItems.length === 0 ? (
              <div className="px-8 py-20 text-center text-zinc-400">
                {searchQuery.trim() || selectedGenre || selectedSearchPerson ? (
                  <div>
                    <p className={isTv ? 'text-lg text-zinc-300' : 'text-sm text-zinc-300'}>
                      {t.noTitlesFound}
                      {selectedSearchPerson ? ` · ${selectedSearchPerson.name}` : ''}
                      {selectedGenre ? ` · ${translateGenre(selectedGenre, lang)}` : ''}
                      {searchQuery.trim() && !selectedSearchPerson
                        ? ` · "${searchQuery.trim()}"`
                        : ''}
                    </p>
                    <button
                      data-tv-pill={isTv ? 'true' : undefined}
                      onClick={() => {
                        setSearchQuery('');
                        setSelectedGenre(null);
                        setSelectedSearchPerson(null);
                        setSelectedSearchPersonItems([]);
                      }}
                      className={
                        isTv
                          ? 'mt-5 rounded-full bg-white px-6 py-3 text-sm font-extrabold text-obsidian'
                          : 'mt-4 rounded-xl bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500'
                      }
                    >
                      {t.clearFilters}
                    </button>
                  </div>
                ) : activeTab === 'mylist' ? (
                  <p className={isTv ? 'text-lg text-zinc-300' : 'text-sm text-zinc-400'}>
                    {t.emptyMyList}
                  </p>
                ) : (
                  t.emptyLibrary
                )}
              </div>
            ) : showGridSection ? (
              <section className={isTv ? 'px-[3.8vw]' : 'px-4 sm:px-8'}>
                {!isTv && (
                  <div className="mb-4 flex items-center justify-between">
                    <h2 className="text-lg sm:text-xl font-bold text-white">
                      {selectedSearchPerson
                        ? lang === 'ro'
                          ? `Titluri cu ${selectedSearchPerson.name}`
                          : `Titles with ${selectedSearchPerson.name}`
                        : searchQuery.trim()
                        ? `${
                            lang === 'ro'
                              ? `Rezultate pentru „${searchQuery.trim()}”`
                              : `Results for "${searchQuery.trim()}"`
                          }${selectedGenre ? ` · ${translateGenre(selectedGenre, lang)}` : ''}`
                        : selectedLibraryId
                        ? `${translateLibraryName(
                            libraryViews.find((v) => v.id === selectedLibraryId)?.name || t.catalog,
                            lang
                          )}${selectedGenre ? ` · ${translateGenre(selectedGenre, lang)}` : ''}`
                        : selectedGenre
                        ? `${translateGenre(selectedGenre, lang)}${
                            activeTab === 'movies'
                              ? ` · ${t.navMovies}`
                              : activeTab === 'series'
                              ? ` · ${t.tvSeries}`
                              : ''
                          }`
                        : activeTab === 'movies'
                        ? t.allMovies
                        : activeTab === 'series'
                        ? t.allSeries
                        : activeTab === 'mylist'
                        ? t.navMyList
                        : t.allTitles}{' '}
                      <span className="text-sm font-medium text-zinc-400">
                        ({filteredItems.length})
                      </span>
                    </h2>
                  </div>
                )}

                <div
                  className={
                    isTv
                      ? 'grid grid-cols-6 gap-x-6 gap-y-8 py-2'
                      : 'grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6'
                  }
                >
                  {filteredItems.map((item) => (
                    <div
                      key={item.id}
                      data-tv-card="true"
                      role="button"
                      tabIndex={0}
                      onClick={() => setSelectedItem(item)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setSelectedItem(item);
                        }
                      }}
                      className={
                        isTv
                          ? 'group cursor-pointer focus:outline-none'
                          : 'group cursor-pointer overflow-hidden rounded-2xl border border-white/10 bg-surface shadow-lg transition hover:scale-[1.03] hover:border-violet-400/50 focus:outline-none focus:scale-[1.04] focus:border-violet-400 focus:ring-4 focus:ring-violet-400'
                      }
                    >
                      <div
                        className={`tv-card-frame relative aspect-[2/3] overflow-hidden bg-[#111524] ${
                          isTv ? 'rounded-2xl border border-white/15' : 'bg-surface-elevated'
                        }`}
                      >
                        {item.posterUrl ? (
                          <img
                            src={item.posterUrl}
                            srcSet={jellyfinSrcSet(item.posterUrl, [200, 300, 400])}
                            sizes="(min-width: 1024px) 12rem, (min-width: 640px) 25vw, 45vw"
                            alt={getLocalizedTitleInfo(item, lang).title}
                            loading="lazy"
                            decoding="async"
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          <div className="flex h-full w-full items-center justify-center p-4 text-center">
                            <span className="text-sm font-bold text-zinc-300 line-clamp-3">
                              {getLocalizedTitleInfo(item, lang).title}
                            </span>
                          </div>
                        )}
                        {item.isPlayed && (
                          <div
                            className={`pointer-events-none absolute top-2.5 left-2.5 flex items-center justify-center rounded-full bg-emerald-500 text-white shadow-lg ${
                              isTv ? 'h-7 w-7' : 'h-5 w-5'
                            }`}
                          >
                            <Check className={isTv ? 'h-4 w-4 stroke-[3]' : 'h-3 w-3'} />
                          </div>
                        )}
                        {!item.isPlayed && !isTv && (
                          <div className="absolute top-2 left-2 rounded-md bg-black/70 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-zinc-200 backdrop-blur-sm">
                            {item.type === 'Series'
                              ? t.seriesBadge
                              : item.type === 'BoxSet'
                              ? t.collectionBadge
                              : t.movieBadge}
                          </div>
                        )}
                        {item.rating && (
                          <div
                            className={
                              isTv
                                ? 'absolute top-2.5 right-2.5 flex items-center gap-1 rounded-lg border border-white/10 bg-black/85 px-2 py-0.5 text-xs font-extrabold text-amber-300'
                                : 'absolute top-2 right-2 flex items-center gap-0.5 rounded-md bg-black/70 px-1.5 py-0.5 text-[10px] font-bold text-amber-300 backdrop-blur-sm'
                            }
                          >
                            <Star className={isTv ? 'h-3.5 w-3.5 fill-amber-300' : 'h-2.5 w-2.5 fill-amber-300'} />
                            {item.rating}
                          </div>
                        )}
                      </div>
                      <div className={isTv ? 'pt-2.5 px-0.5' : 'p-2.5'}>
                        <p
                          className={
                            isTv
                              ? 'tv-card-title truncate text-[0.92rem] font-bold text-zinc-200'
                              : 'truncate text-sm font-semibold text-white'
                          }
                        >
                          {getLocalizedTitleInfo(item, lang).title}
                        </p>
                        <p
                          className={
                            isTv
                              ? 'mt-0.5 truncate text-[0.78rem] font-medium text-zinc-400'
                              : 'truncate text-xs text-zinc-400'
                          }
                        >
                          {item.year ? `${item.year}` : ''}
                          {item.genres[0]
                            ? `${item.year ? ' · ' : ''}${translateGenre(item.genres[0], lang)}`
                            : ''}
                        </p>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            ) : (
              <>
                <MediaRow
                  title={t.recentlyAdded}
                  items={recentlyAddedItems}
                  onSelect={setSelectedItem}
                  onPlay={(item) =>
                    item.type === 'Series' || item.type === 'BoxSet'
                      ? setSelectedItem(item)
                      : (setPlayStartOptions(undefined), setPlayingItem(item))
                  }
                  onToggleFavorite={handleToggleFavorite}
                  onTogglePlayed={handleTogglePlayed}
                />

                {collections.length > 0 && (
                  <MediaRow
                    title={t.collections}
                    items={collections}
                    onSelect={setSelectedItem}
                    onPlay={setSelectedItem}
                  />
                )}

                {genreRows.map(([genre, list]) => (
                  <MediaRow
                    key={genre}
                    title={translateGenre(genre, lang)}
                    items={list}
                    onSelect={setSelectedItem}
                    onPlay={(item) =>
                      item.type === 'Series' || item.type === 'BoxSet'
                        ? setSelectedItem(item)
                        : (setPlayStartOptions(undefined), setPlayingItem(item))
                    }
                    onToggleFavorite={handleToggleFavorite}
                    onTogglePlayed={handleTogglePlayed}
                  />
                ))}
              </>
            )}
          </div>
        </main>
      )}

      {/* Detail Modal */}
      {selectedItem && (
        <DetailModal
          session={session}
          item={selectedItem}
          onClose={() => setSelectedItem(null)}
          onSelectItem={(next) => setSelectedItem(next)}
          onPlay={(item, options) => {
            setSelectedItem(null);
            setPlayStartOptions(options);
            setPlayingItem(item);
          }}
          onToggleFavorite={handleToggleFavorite}
          onTogglePlayed={handleTogglePlayed}
        />
      )}

      {/* Fullscreen Video Player (lazy-loaded so hls.js is only parsed when watching) */}
      {playingItem && (
        <Suspense fallback={<LazyViewFallback fullscreen />}>
          <VideoPlayer
            session={session}
            item={playingItem}
            startOptions={playStartOptions}
            onPlayNext={handlePlayNextEpisode}
            onToggleFavorite={handleToggleFavorite}
            onClose={closePlayer}
          />
        </Suspense>
      )}

      {/* In-App Android APK Update Prompt */}
      {availableUpdate && !playingItem && (
        <UpdateModal update={availableUpdate} onClose={() => setAvailableUpdate(null)} />
      )}

      {/* Samsung Android / TV double-back exit confirmation toast */}
      {showExitToast && (
        <div
          className={
            isTv
              ? 'pointer-events-none fixed bottom-10 left-1/2 z-[60] -translate-x-1/2 rounded-full border border-white/25 bg-[#101320] px-6 py-3 text-sm font-bold text-white shadow-2xl'
              : 'pointer-events-none fixed bottom-[calc(2rem+var(--app-safe-bottom))] left-1/2 z-[60] -translate-x-1/2 rounded-full border border-white/15 bg-black/85 px-4 py-2 text-xs font-semibold text-white shadow-2xl backdrop-blur-md'
          }
        >
          {t.pressBackAgainToExit}
        </div>
      )}

      {/* Update check status toast */}
      {statusToast && !showExitToast && (
        <div
          className={
            isTv
              ? 'pointer-events-none fixed bottom-10 left-1/2 z-[60] max-w-[90vw] -translate-x-1/2 truncate rounded-full border border-white/25 bg-[#101320] px-6 py-3 text-sm font-bold text-zinc-100 shadow-2xl'
              : 'pointer-events-none fixed bottom-[calc(2rem+var(--app-safe-bottom))] left-1/2 z-[60] max-w-[90vw] -translate-x-1/2 truncate rounded-full border border-violet-400/35 bg-black/85 px-4 py-2 text-xs font-semibold text-zinc-100 shadow-2xl backdrop-blur-md'
          }
        >
          {statusToast}
        </div>
      )}
    </div>
  );
};

export default App;
