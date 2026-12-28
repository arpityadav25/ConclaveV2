import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { IconStyleProvider, Menu } from '@/components/icons';
import { TiltCard } from '@/components/TiltCard';
import { DEFAULT_AGENT_RULES, DEFAULT_ORCHESTRATOR_PROMPT } from '@seed/index';
import { SETTING_KEYS, getSetting, setSetting } from '@/db';
import { ensureDatabaseSeeded } from '@/db/seed';
import type {
  AgentRecord,
  ChatRetentionPolicy,
  ModelRecord,
  ProjectRecord,
  TagRecord,
  TeamPresetRecord,
} from '@/db/types';
import {
  createProject,
  deleteProject,
  listProjectAgents,
  listProjects,
  renameProject,
} from '@/agents';
import {
  getChatRetentionSetting,
  runAutoChatCleanup,
} from '@/orchestrator/retention';
import {
  getCollabTestMode,
  isRequirementsLockedByRun,
  setCollabTestMode,
} from '@/engine/runSettings';
import {
  clearProjectRunSnapshot,
  subscribeToProjectRun,
} from '@/engine/runStore';
import { clearExpiredCooldowns, listModels } from '@/providers';
import { listTags } from '@/tags';
import { listTeamPresets } from '@/presets';
import { checkAuthSession, signOutDevice, type AuthSessionState } from '@/auth';
import { loadKeyStore, onAuthInvalidated } from '@/vault';
import {
  NAV_ROUTE_LABELS,
  NAV_ROUTE_ORDER,
  Sidebar,
  type NavRoute,
} from '@/components/Sidebar';
import { hasOpenModal } from '@/components/Modal';
import { LoadingBlock, Spinner } from '@/components/Loading';
import {
  DRAWER_EDGE_ZONE_PX,
  applyTabDragResistance,
  clamp01,
  getNextRouteBySwipe,
  isMobileSwipeViewport,
  isTouchTargetExcludedFromTabSwipe,
  resolveSwipeAxis,
  shouldCommitTabSwipe,
  shouldOpenDrawerFromDrag,
} from '@/utils/mobileSwipe';
import { UnlockScreen } from '@/components/UnlockScreen';
import { AmbientCursorGlow } from '@/components/AmbientCursorGlow';
import { SurfaceEffects } from '@/components/SurfaceEffects';
import { BrandMark } from '@/components/BrandMark';
import {
  APPEARANCE_STORAGE_KEY,
  getThemeColorForScheme,
  loadAppearanceFromStorage,
  normalizeAppearance,
  parseAppearance,
  resolveThemeMode,
  saveAppearanceToStorage,
  type AppearanceSettings,
  type ResolvedTheme,
} from '@/utils/appearance';
import { AgentsPage } from '@/pages/AgentsPage';
import { humanizeErrorMessage } from '@/providers';

const ModelsPage = lazy(() =>
  import('@/pages/ModelsPage').then((m) => ({ default: m.ModelsPage }))
);
const TagsPage = lazy(() =>
  import('@/pages/TagsPage').then((m) => ({ default: m.TagsPage }))
);
const AppearancePage = lazy(() =>
  import('@/pages/AppearancePage').then((m) => ({ default: m.AppearancePage }))
);
const SettingsPage = lazy(() =>
  import('@/pages/SettingsPage').then((m) => ({ default: m.SettingsPage }))
);
const OrchestratorChatPage = lazy(() =>
  import('@/pages/OrchestratorChatPage').then((m) => ({ default: m.OrchestratorChatPage }))
);
const RequirementsPage = lazy(() =>
  import('@/pages/RequirementsPage').then((m) => ({ default: m.RequirementsPage }))
);
const CollaborationPage = lazy(() =>
  import('@/pages/CollaborationPage').then((m) => ({ default: m.CollaborationPage }))
);
const BackgroundAnimation = lazy(() =>
  import('@/components/BackgroundAnimation').then((m) => ({ default: m.BackgroundAnimation }))
);

export function App() {
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [authState, setAuthState] = useState<AuthSessionState | null>(null);
  const [appearance, setAppearance] = useState<AppearanceSettings>(() =>
    loadAppearanceFromStorage()
  );
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return true;
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  });
  const theme: ResolvedTheme = resolveThemeMode(appearance.themeMode, systemPrefersDark);
  const selectSeqRef = useRef(0);
  const lockCheckSeqRef = useRef(0);
  const activeProjectIdRef = useRef<string | null>(null);

  const [activeRoute, setActiveRoute] = useState<NavRoute>('agents');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [drawerDragProgress, setDrawerDragProgress] = useState<number | null>(null);
  const [tabDragX, setTabDragX] = useState(0);
  const [swipePreview, setSwipePreview] = useState<{ direction: 'next' | 'prev'; label: string } | null>(null);
  const [routeSwipeDir, setRouteSwipeDir] = useState<'next' | 'prev' | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const expandBtnRef = useRef<HTMLButtonElement | null>(null);
  const collapseBtnRef = useRef<HTMLButtonElement | null>(null);
  const sidebarToggledRef = useRef(false);
  const mainSwipeRef = useRef<{
    x: number;
    y: number;
    currentX: number;
    lastX: number;
    lastTime: number;
    velocity: number;
    startedInEdge: boolean;
    startedInHeader: boolean;
    drawerWidth: number;
    mode: 'pending' | 'drawer-open' | 'tab-switch';
  } | null>(null);

  const navigateFromUI = useCallback((route: NavRoute) => {
    setRouteSwipeDir(null);
    setActiveRoute(route);
  }, []);

  const handleMainTouchStart = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      if (
        typeof window === 'undefined' ||
        !isMobileSwipeViewport(window.innerWidth) ||
        mobileMenuOpen ||
        hasOpenModal() ||
        e.touches.length !== 1
      ) {
        mainSwipeRef.current = null;
        return;
      }
      const touch = e.touches[0];
      const target = e.target;
      // Never start edge drawer-open or tab-swipe inside an explicit no-swipe overlay (e.g. mobile bottom sheets)
      if (target instanceof Element && target.closest('[data-no-swipe]')) {
        mainSwipeRef.current = null;
        return;
      }
      const startedInEdge = touch.clientX <= DRAWER_EDGE_ZONE_PX;
      const startedInHeader =
        target instanceof Element && Boolean(target.closest('header.glass-header'));
      if (!startedInEdge && !startedInHeader && isTouchTargetExcludedFromTabSwipe(target)) {
        mainSwipeRef.current = null;
        return;
      }
      mainSwipeRef.current = {
        x: touch.clientX,
        y: touch.clientY,
        currentX: touch.clientX,
        lastX: touch.clientX,
        lastTime: performance.now(),
        velocity: 0,
        startedInEdge,
        startedInHeader,
        drawerWidth: Math.min(280, window.innerWidth * 0.84),
        mode: 'pending',
      };
    },
    [mobileMenuOpen]
  );

  const handleMainTouchCancel = useCallback(() => {
    mainSwipeRef.current = null;
    setDrawerDragProgress(null);
    setTabDragX(0);
    setSwipePreview(null);
  }, []);

  const handleMainTouchMove = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      const state = mainSwipeRef.current;
      if (!state) return;
      if (e.touches.length !== 1 || mobileMenuOpen || hasOpenModal()) {
        handleMainTouchCancel();
        return;
      }
      const touch = e.touches[0];
      const dx = touch.clientX - state.x;
      const dy = touch.clientY - state.y;

      if (state.mode === 'pending') {
        const axis = resolveSwipeAxis(dx, dy);
        if (axis === 'pending') return;
        if (axis === 'vertical') {
          mainSwipeRef.current = null;
          return;
        }
        const prevRoute = getNextRouteBySwipe(NAV_ROUTE_ORDER, activeRoute, 'prev');
        if (dx > 0 && (state.startedInEdge || state.startedInHeader || prevRoute === null)) {
          state.mode = 'drawer-open';
        } else if (state.startedInHeader) {
          // Only swipe-right opens the drawer from the mobile top header
          mainSwipeRef.current = null;
          return;
        } else {
          state.mode = 'tab-switch';
        }
      }

      state.currentX = touch.clientX;
      const now = performance.now();
      const dt = now - state.lastTime;
      if (dt > 0) {
        state.velocity = (touch.clientX - state.lastX) / dt;
        state.lastX = touch.clientX;
        state.lastTime = now;
      }

      if (state.mode === 'drawer-open') {
        setDrawerDragProgress(clamp01(Math.max(0, dx) / state.drawerWidth));
        if (tabDragX !== 0) setTabDragX(0);
        if (swipePreview !== null) setSwipePreview(null);
        return;
      }

      const direction = dx < 0 ? 'next' : 'prev';
      const targetRoute = getNextRouteBySwipe(NAV_ROUTE_ORDER, activeRoute, direction);
      setTabDragX(applyTabDragResistance(dx, Boolean(targetRoute)));
      if (targetRoute && Math.abs(dx) >= 18) {
        setSwipePreview({ direction, label: NAV_ROUTE_LABELS[targetRoute] });
      } else {
        setSwipePreview(null);
      }
    },
    [activeRoute, handleMainTouchCancel, mobileMenuOpen, swipePreview, tabDragX]
  );

  const handleMainTouchEnd = useCallback(() => {
    const state = mainSwipeRef.current;
    mainSwipeRef.current = null;
    if (!state) return;

    const dx = state.currentX - state.x;
    const effectiveVelocity = performance.now() - state.lastTime > 120 ? 0 : state.velocity;

    if (state.mode === 'drawer-open') {
      const progress = clamp01(Math.max(0, dx) / state.drawerWidth);
      const shouldOpen = shouldOpenDrawerFromDrag(progress, dx, effectiveVelocity);
      if (shouldOpen) {
        setMobileMenuOpen(true);
      }
      setDrawerDragProgress(null);
      return;
    }

    setTabDragX(0);
    setSwipePreview(null);

    if (state.mode === 'tab-switch') {
      const commitDir = shouldCommitTabSwipe(dx, effectiveVelocity);
      if (commitDir) {
        const targetRoute = getNextRouteBySwipe(NAV_ROUTE_ORDER, activeRoute, commitDir);
        if (targetRoute) {
          setRouteSwipeDir(commitDir);
          setActiveRoute(targetRoute);
          window.scrollTo({ top: 0, behavior: 'auto' });
        }
      }
    }
  }, [activeRoute]);

  const handleToggleDesktopSidebar = useCallback(() => {
    sidebarToggledRef.current = true;
    setSidebarOpen((prev) => !prev);
  }, []);

  useEffect(() => {
    if (!sidebarToggledRef.current) return;
    const target = sidebarOpen ? collapseBtnRef.current : expandBtnRef.current;
    target?.focus({ preventScroll: true });
  }, [sidebarOpen]);

  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [agents, setAgents] = useState<AgentRecord[]>([]);
  const [models, setModels] = useState<ModelRecord[]>([]);
  const [tags, setTags] = useState<TagRecord[]>([]);
  const [teamPresets, setTeamPresets] = useState<TeamPresetRecord[]>([]);
  const [orchestratorPrompt, setOrchestratorPrompt] = useState(DEFAULT_ORCHESTRATOR_PROMPT);
  const [agentRules, setAgentRules] = useState(DEFAULT_AGENT_RULES);
  const [lastExportAt, setLastExportAt] = useState<string | null>(null);
  const [chatRetention, setChatRetention] = useState<ChatRetentionPolicy>('never');
  const [collabTestMode, setCollabTestModeState] = useState(false);
  const [collabActive, setCollabActive] = useState(false);
  const [requirementsLocked, setRequirementsLocked] = useState(false);
  const [storagePersisted, setStoragePersisted] = useState<boolean | null>(null);
  const [chatPrefill, setChatPrefill] = useState<string | null>(null);
  const [focusReqVersionId, setFocusReqVersionId] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    setSystemPrefersDark(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setSystemPrefersDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    if (appearance.colorScheme === 'default') {
      root.removeAttribute('data-scheme');
    } else {
      root.dataset.scheme = appearance.colorScheme;
    }
    if (appearance.iconStyle === 'default') {
      root.removeAttribute('data-icon-style');
    } else {
      root.dataset.iconStyle = appearance.iconStyle;
    }
    root.dataset.glass = appearance.glassFinish;
    root.dataset.tilt = appearance.tiltEnabled ? 'on' : 'off';
    root.dataset.tiltStrength = appearance.tiltStrength;
    root.dataset.cursorGlow = appearance.cursorGlow ? 'on' : 'off';
    root.dataset.glowStrength = appearance.cursorGlowStrength;
    root.dataset.spotlightBorders = appearance.spotlightBorders ? 'on' : 'off';
    root.dataset.shimmer = appearance.gradientShimmer ? 'on' : 'off';
    root.dataset.transitions = appearance.smoothTransitions ? 'on' : 'off';
    const metaTheme = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', getThemeColorForScheme(appearance.colorScheme, theme));
    }
  }, [
    theme,
    appearance.colorScheme,
    appearance.iconStyle,
    appearance.glassFinish,
    appearance.tiltEnabled,
    appearance.tiltStrength,
    appearance.cursorGlow,
    appearance.cursorGlowStrength,
    appearance.spotlightBorders,
    appearance.gradientShimmer,
    appearance.smoothTransitions,
  ]);

  const refreshWorkspace = useCallback(async (preferredProjectId?: string | null) => {
    const [
      allProjects,
      allModels,
      allTags,
      allPresets,
      orchPrompt,
      rules,
      lastExp,
      savedProj,
      retention,
      testMode,
    ] = await Promise.all([
      listProjects(),
      listModels(),
      listTags(),
      listTeamPresets(),
      getSetting(SETTING_KEYS.ORCHESTRATOR_PROMPT),
      getSetting(SETTING_KEYS.AGENT_RULES),
      getSetting(SETTING_KEYS.LAST_EXPORT_AT),
      getSetting(SETTING_KEYS.ACTIVE_PROJECT_ID),
      getChatRetentionSetting(),
      getCollabTestMode(),
    ]);

    setProjects(allProjects);
    setModels(allModels);
    setTags(allTags);
    setTeamPresets(allPresets);
    setOrchestratorPrompt(orchPrompt ?? DEFAULT_ORCHESTRATOR_PROMPT);
    setAgentRules(rules ?? DEFAULT_AGENT_RULES);
    setLastExportAt(lastExp);
    setChatRetention(retention);
    setCollabTestModeState(testMode);

    const candidateId = preferredProjectId ?? savedProj;
    const validProject =
      allProjects.find((p) => p.id === candidateId) ?? allProjects[0] ?? null;

    if (validProject) {
      const lockSeq = ++lockCheckSeqRef.current;
      activeProjectIdRef.current = validProject.id;
      setActiveProjectId(validProject.id);
      const [projAgents, reqLocked] = await Promise.all([
        listProjectAgents(validProject.id),
        isRequirementsLockedByRun(validProject.id),
      ]);
      setAgents(projAgents);
      if (lockCheckSeqRef.current === lockSeq && activeProjectIdRef.current === validProject.id) {
        setRequirementsLocked(reqLocked);
      }
      if (savedProj !== validProject.id) {
        await setSetting(SETTING_KEYS.ACTIVE_PROJECT_ID, validProject.id);
      }
    } else {
      lockCheckSeqRef.current += 1;
      activeProjectIdRef.current = null;
      setActiveProjectId(null);
      setAgents([]);
      setRequirementsLocked(false);
    }
  }, []);

  const checkPersistentStorage = useCallback(async () => {
    if (!navigator.storage || typeof navigator.storage.persisted !== 'function') {
      setStoragePersisted(null);
      return;
    }
    try {
      const already = await navigator.storage.persisted();
      if (already) {
        setStoragePersisted(true);
        return;
      }
      if (typeof navigator.storage.persist === 'function') {
        const granted = await navigator.storage.persist();
        setStoragePersisted(granted);
      } else {
        setStoragePersisted(false);
      }
    } catch {
      setStoragePersisted(false);
    }
  }, []);

  const requestPersistentStorage = useCallback(async () => {
    if (!navigator.storage || typeof navigator.storage.persist !== 'function') {
      setStoragePersisted(null);
      return;
    }
    try {
      const granted = await navigator.storage.persist();
      setStoragePersisted(granted);
    } catch {
      setStoragePersisted(false);
    }
  }, []);

  const bootWorkspace = useCallback(async (isCancelled: () => boolean) => {
    setBooting(true);
    setBootError(null);
    try {
      await ensureDatabaseSeeded();
      await loadKeyStore();
      const [savedTheme, savedAppearance, session] = await Promise.all([
        getSetting(SETTING_KEYS.THEME),
        getSetting(SETTING_KEYS.APPEARANCE),
        checkAuthSession(),
        clearExpiredCooldowns(),
        runAutoChatCleanup(),
      ]);
      if (!isCancelled()) {
        if (savedAppearance) {
          const parsed = parseAppearance(savedAppearance);
          setAppearance(parsed);
          saveAppearanceToStorage(parsed);
        } else if (savedTheme === 'light' || savedTheme === 'dark') {
          setAppearance((prev) => {
            const migrated = { ...prev, themeMode: savedTheme };
            saveAppearanceToStorage(migrated);
            return migrated;
          });
        }
        setAuthState(session);
      }
      const existing = await listProjects();
      if (existing.length === 0) {
        await createProject('My First Project');
      }
      if (!isCancelled()) {
        // Let refreshWorkspace restore the saved active project when available
        await refreshWorkspace();
      }
      await checkPersistentStorage();
    } catch (err) {
      if (!isCancelled()) {
        setBootError(
          humanizeErrorMessage(
            err,
            'Could not open your local workspace. Please check browser storage permissions and try again.'
          )
        );
      }
    } finally {
      if (!isCancelled()) setBooting(false);
    }
  }, [checkPersistentStorage, refreshWorkspace]);

  // Boot workspace, check server auth session, seed defaults, load local key store
  useEffect(() => {
    let cancelled = false;
    void bootWorkspace(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [bootWorkspace]);

  useEffect(() => {
    return onAuthInvalidated((reason) => {
      setAuthState((prev) => ({
        authenticated: false,
        via: null,
        remembered: false,
        expiresAt: null,
        tokenConfigured: prev?.tokenConfigured ?? true,
        networkError: reason ?? null,
      }));
    });
  }, []);

  function handleChangeAppearance(next: AppearanceSettings) {
    const normalized = normalizeAppearance(next);
    const serialized = JSON.stringify(normalized);
    setAppearance(normalized);
    try {
      window.localStorage.setItem(APPEARANCE_STORAGE_KEY, serialized);
    } catch {
      // Ignore storage quota or privacy mode errors; Dexie remains the primary store.
    }
    void setSetting(SETTING_KEYS.APPEARANCE, serialized);
    if (normalized.themeMode === 'dark' || normalized.themeMode === 'light') {
      void setSetting(SETTING_KEYS.THEME, normalized.themeMode);
    }
  }

  async function handleToggleTheme() {
    const nextThemeMode: 'dark' | 'light' = theme === 'dark' ? 'light' : 'dark';
    handleChangeAppearance({ ...appearance, themeMode: nextThemeMode });
  }

  const syncRequirementsLock = useCallback(async (projectId: string) => {
    const seq = ++lockCheckSeqRef.current;
    try {
      const locked = await isRequirementsLockedByRun(projectId);
      if (lockCheckSeqRef.current === seq && activeProjectIdRef.current === projectId) {
        setRequirementsLocked(locked);
      }
    } catch {
      // Keep current lock state if the transient read fails; backend guards still enforce it.
    }
  }, []);

  useEffect(() => {
    activeProjectIdRef.current = activeProjectId;
    setCollabActive(false);
    if (!activeProjectId) return;
    return subscribeToProjectRun(activeProjectId, (snapshot, changedStores) => {
      setCollabActive(Boolean(snapshot.active || snapshot.starting || snapshot.finalOutputActive));
      if (changedStores.includes('run_state') || changedStores.includes('workspace')) {
        void syncRequirementsLock(activeProjectId);
      }
    });
  }, [activeProjectId, syncRequirementsLock]);

  useEffect(() => {
    if (!activeProjectId) return;
    if (activeRoute === 'requirements' || activeRoute === 'chat') {
      void syncRequirementsLock(activeProjectId);
    }
  }, [activeProjectId, activeRoute, syncRequirementsLock]);

  async function handleSelectProject(projectId: string) {
    const seq = ++selectSeqRef.current;
    const lockSeq = ++lockCheckSeqRef.current;
    activeProjectIdRef.current = projectId;
    const [projAgents, reqLocked] = await Promise.all([
      listProjectAgents(projectId),
      isRequirementsLockedByRun(projectId),
    ]);
    if (selectSeqRef.current !== seq) return;
    setActiveProjectId(projectId);
    setAgents(projAgents);
    if (lockCheckSeqRef.current === lockSeq && activeProjectIdRef.current === projectId) {
      setRequirementsLocked(reqLocked);
    }
    await setSetting(SETTING_KEYS.ACTIVE_PROJECT_ID, projectId);
  }

  async function handleToggleCollabTestMode(enabled: boolean) {
    await setCollabTestMode(enabled);
    setCollabTestModeState(enabled);
  }

  async function handleCreateProject(name: string) {
    const { project } = await createProject(name);
    await setSetting(SETTING_KEYS.ACTIVE_PROJECT_ID, project.id);
    await refreshWorkspace(project.id);
    navigateFromUI('agents');
  }

  async function handleRenameProject(projectId: string, name: string) {
    await renameProject(projectId, name);
    await refreshWorkspace(projectId);
  }

  async function handleDeleteProject(projectId: string) {
    clearProjectRunSnapshot(projectId);
    void import('@/engine/runner').then((m) => m.cleanupProjectRunRuntime(projectId));
    await deleteProject(projectId);
    await refreshWorkspace(null);
  }

  if (booting) {
    return (
      <IconStyleProvider style={appearance.iconStyle}>
        <IconStyleFilters />
        <div
          role="status"
          aria-live="polite"
          className="app-canvas flex min-h-dvh flex-col items-center justify-center gap-3 px-4 pb-[env(safe-area-inset-bottom)] pt-[env(safe-area-inset-top)] text-sm ui-text-muted"
        >
          <div className="brand-lockup brand-enter flex flex-col items-center gap-3">
            <BrandMark size="lg" busy />
            <span className="brand-wordmark text-2xl sm:text-3xl">Conclave</span>
          </div>
          <div className="flex items-center gap-2 text-xs font-normal tracking-wider ui-text-secondary">
            <Spinner size="sm" className="ui-text-accent" />
            <span>Opening workspace...</span>
          </div>
        </div>
      </IconStyleProvider>
    );
  }

  if (bootError) {
    return (
      <IconStyleProvider style={appearance.iconStyle}>
        <IconStyleFilters />
        <div className="app-canvas flex min-h-dvh flex-col items-center justify-center gap-4 px-6 pb-[env(safe-area-inset-bottom)] pt-[env(safe-area-inset-top)] text-center">
          <div className="brand-lockup brand-enter flex flex-col items-center gap-3">
            <BrandMark size="lg" />
            <span className="brand-wordmark text-2xl sm:text-3xl">Conclave</span>
          </div>
          <TiltCard maxTilt={4} className="glass-panel max-w-md space-y-3 rounded-2xl p-6">
            <p className="text-sm ui-text">{bootError}</p>
            <button
              type="button"
              onClick={() => void bootWorkspace(() => false)}
              className="btn-primary rounded-xl px-4 py-2 text-xs"
            >
              Try again
            </button>
          </TiltCard>
        </div>
      </IconStyleProvider>
    );
  }

  if (!authState || !authState.authenticated) {
    return (
      <IconStyleProvider style={appearance.iconStyle}>
        <IconStyleFilters />
        <UnlockScreen
          tokenConfigured={authState?.tokenConfigured ?? true}
          initialError={authState?.networkError ?? null}
          onUnlocked={(next) => {
            setAuthState(next);
          }}
        />
      </IconStyleProvider>
    );
  }

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;

  return (
    <IconStyleProvider style={appearance.iconStyle}>
    <div
      className="app-canvas relative flex min-h-dvh"
      data-bg-animated={appearance.animation !== 'none' ? 'true' : undefined}
    >
      <IconStyleFilters />
      {appearance.animation !== 'none' && (
        <Suspense fallback={null}>
          <BackgroundAnimation
            theme={theme}
            colorScheme={appearance.colorScheme}
            animation={appearance.animation}
            intensity={appearance.intensity}
            speed={appearance.speed}
            interactive={appearance.interactive}
            ambientParallax={appearance.ambientParallax}
          />
        </Suspense>
      )}
      {appearance.cursorGlow && <AmbientCursorGlow userEnabled />}
      {appearance.grain && <div className="film-grain-overlay" aria-hidden="true" />}
      <SurfaceEffects
        clickRipples={appearance.clickRipples}
        edgeVignette={appearance.edgeVignette}
        magneticButtons={appearance.magneticButtons}
        idleCalm={appearance.animation !== 'none' && appearance.idleCalm}
      />
      <Sidebar
        activeRoute={activeRoute}
        onNavigate={navigateFromUI}
        projects={projects}
        activeProjectId={activeProjectId}
        onSelectProject={handleSelectProject}
        onCreateProject={handleCreateProject}
        onRenameProject={handleRenameProject}
        onDeleteProject={handleDeleteProject}
        theme={theme}
        onToggleTheme={handleToggleTheme}
        lastExportAt={lastExportAt}
        storagePersisted={storagePersisted}
        collabTestMode={collabTestMode}
        collabActive={collabActive}
        mobileOpen={mobileMenuOpen}
        mobileDragProgress={drawerDragProgress}
        onCloseMobile={() => setMobileMenuOpen(false)}
        desktopOpen={sidebarOpen}
        onToggleDesktop={handleToggleDesktopSidebar}
        collapseButtonRef={collapseBtnRef}
      />

      <button
        ref={expandBtnRef}
        type="button"
        onClick={handleToggleDesktopSidebar}
        aria-label="Expand sidebar"
        aria-expanded={sidebarOpen}
        aria-controls="workspace-sidebar"
        aria-hidden={sidebarOpen}
        tabIndex={sidebarOpen ? -1 : 0}
        title="Expand sidebar"
        className={`glass-panel ui-text-secondary fixed top-[max(1rem,env(safe-area-inset-top))] left-[max(0.875rem,env(safe-area-inset-left))] z-30 hidden h-9 w-9 items-center justify-center rounded-xl shadow-sm transition-[opacity,transform,background-color,color] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] hover:bg-[var(--glass-hover-bg)] hover:text-[var(--text-primary)] active:scale-95 motion-reduce:transition-none md:flex ${
          sidebarOpen
            ? 'pointer-events-none -translate-x-2 opacity-0'
            : 'translate-x-0 opacity-100'
        }`}
      >
        <Menu className="h-4 w-4" />
      </button>

      <div
        className="relative z-10 flex min-w-0 flex-1 flex-col"
        onTouchStart={handleMainTouchStart}
        onTouchMove={handleMainTouchMove}
        onTouchEnd={handleMainTouchEnd}
        onTouchCancel={handleMainTouchCancel}
      >
        {/* Mobile header bar */}
        <header className="glass-header sticky top-0 z-30 isolate flex min-h-14 items-center justify-between gap-2 border-b px-3 pt-[env(safe-area-inset-top)] pl-[max(0.5rem,env(safe-area-inset-left))] pr-[max(0.5rem,env(safe-area-inset-right))] md:hidden">
          <button
            type="button"
            onClick={() => setMobileMenuOpen(true)}
            aria-label="Open navigation menu"
            className="btn-ghost flex h-11 w-11 shrink-0 items-center justify-center rounded-xl"
          >
            <Menu className="h-5 w-5" />
          </button>
          <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 py-1.5">
            <div className="brand-lockup flex min-w-0 items-center gap-2">
              <BrandMark size="sm" busy={collabActive} />
              <span className="brand-wordmark truncate text-base leading-tight">Conclave</span>
            </div>
            {activeProject && (
              <span className="ui-text-muted max-w-full truncate text-[11px] leading-tight">
                {activeProject.name}
              </span>
            )}
          </div>
          <span className="w-11 shrink-0" aria-hidden="true" />
        </header>

        {/* Subtle mobile-only swipe navigation preview pill */}
        {swipePreview && (
          <div
            aria-hidden="true"
            className={`glass-modal pointer-events-none fixed top-[calc(4.25rem+env(safe-area-inset-top))] z-30 flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium ui-text shadow-lg md:hidden ${
              swipePreview.direction === 'next' ? 'right-3' : 'left-3'
            }`}
          >
            <span>{swipePreview.direction === 'next' ? `${swipePreview.label} →` : `← ${swipePreview.label}`}</span>
          </div>
        )}

        <main
          className={`flex-1 px-3.5 py-4 pb-[calc(1.25rem+env(safe-area-inset-bottom))] pl-[max(0.875rem,env(safe-area-inset-left))] pr-[max(0.875rem,env(safe-area-inset-right))] transition-[padding] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none sm:px-8 sm:py-8 ${
            sidebarOpen ? '' : 'md:pl-[max(4rem,calc(env(safe-area-inset-left)+3.5rem))]'
          }`}
        >
          <Suspense
            fallback={
              <div className="flex min-h-[40vh] items-center justify-center">
                <LoadingBlock label="Loading view..." size="md" />
              </div>
            }
          >
            <div
              key={activeRoute}
              style={
                tabDragX !== 0
                  ? { transform: `translate3d(${tabDragX}px, 0, 0)`, transition: 'none' }
                  : undefined
              }
              className={
                routeSwipeDir === 'next'
                  ? 'animate-view-in mobile-route-slide-next'
                  : routeSwipeDir === 'prev'
                    ? 'animate-view-in mobile-route-slide-prev'
                    : 'animate-view-in'
              }
            >
            {activeRoute === 'chat' && (
              <OrchestratorChatPage
                project={activeProject}
                agents={agents}
                models={models}
                requirementsLocked={requirementsLocked}
                prefillMessage={chatPrefill}
                onConsumePrefill={() => setChatPrefill(null)}
                onOpenAgents={() => navigateFromUI('agents')}
                onOpenRequirements={(versionId) => {
                  setFocusReqVersionId(versionId ?? null);
                  navigateFromUI('requirements');
                }}
                onRefreshWorkspace={() => refreshWorkspace(activeProjectId)}
              />
            )}

            {activeRoute === 'requirements' && (
              <RequirementsPage
                project={activeProject}
                focusVersionId={focusReqVersionId}
                requirementsLocked={requirementsLocked}
                onRequestChangesInChat={(text) => {
                  setChatPrefill(text);
                  navigateFromUI('chat');
                }}
                onOpenChat={() => navigateFromUI('chat')}
                onRefreshWorkspace={() => refreshWorkspace(activeProjectId)}
              />
            )}

            {activeRoute === 'collab' && (
              <CollaborationPage
                project={activeProject}
                agents={agents}
                models={models}
                collabTestMode={collabTestMode}
                onOpenRequirements={() => navigateFromUI('requirements')}
                onOpenAgents={() => navigateFromUI('agents')}
                onOpenSettings={() => navigateFromUI('settings')}
                onRefreshWorkspace={() => refreshWorkspace(activeProjectId)}
              />
            )}

            {activeRoute === 'agents' && (
              <AgentsPage
                project={activeProject}
                agents={agents}
                models={models}
                tags={tags}
                teamPresets={teamPresets}
                collabTestMode={collabTestMode}
                agentRules={agentRules}
                orchestratorPrompt={orchestratorPrompt}
                onRefresh={() => refreshWorkspace(activeProjectId)}
                onCreateFirstProject={handleCreateProject}
              />
            )}

            {activeRoute === 'models' && (
              <ModelsPage
                models={models}
                onRefresh={() => refreshWorkspace(activeProjectId)}
              />
            )}

            {activeRoute === 'tags' && (
              <TagsPage
                tags={tags}
                onRefresh={() => refreshWorkspace(activeProjectId)}
              />
            )}

            {activeRoute === 'appearance' && (
              <AppearancePage
                resolvedTheme={theme}
                appearance={appearance}
                onChangeAppearance={handleChangeAppearance}
              />
            )}

            {activeRoute === 'settings' && (
              <SettingsPage
                activeProjectId={activeProjectId}
                activeProjectName={activeProject?.name ?? null}
                chatRetention={chatRetention}
                collabTestMode={collabTestMode}
                onToggleCollabTestMode={handleToggleCollabTestMode}
                orchestratorPrompt={orchestratorPrompt}
                agentRules={agentRules}
                lastExportAt={lastExportAt}
                storagePersisted={storagePersisted}
                onRequestPersist={requestPersistentStorage}
                authState={authState}
                onAuthUpdated={(next) => setAuthState(next)}
                onSignOut={async () => {
                  await signOutDevice();
                }}
                onRefresh={() => refreshWorkspace(activeProjectId)}
              />
            )}
            </div>
          </Suspense>
        </main>
      </div>
    </div>
    </IconStyleProvider>
  );
}

function IconStyleFilters() {
  return (
    <svg
      width="0"
      height="0"
      aria-hidden="true"
      focusable="false"
      className="pointer-events-none fixed h-0 w-0 overflow-hidden"
    >
      <defs>
        <filter id="conclave-icon-sketch" x="-20%" y="-20%" width="140%" height="140%">
          <feTurbulence
            type="fractalNoise"
            baseFrequency="0.22"
            numOctaves="2"
            seed="7"
            result="noise"
          />
          <feDisplacementMap
            in="SourceGraphic"
            in2="noise"
            scale="2.1"
            xChannelSelector="R"
            yChannelSelector="G"
          />
        </filter>
      </defs>
    </svg>
  );
}

export default App;
