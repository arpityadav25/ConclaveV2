import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { Menu } from 'lucide-react';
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
} from '@/orchestrator';
import {
  cleanupProjectRunRuntime,
  getCollabTestMode,
  isRequirementsLockedByRun,
  setCollabTestMode,
  subscribeToProjectRun,
} from '@/engine';
import { clearExpiredCooldowns, listModels } from '@/providers';
import { listTags } from '@/tags';
import { listTeamPresets } from '@/presets';
import { checkAuthSession, signOutDevice, type AuthSessionState } from '@/auth';
import { loadKeyStore, onAuthInvalidated } from '@/vault';
import { Sidebar, type NavRoute } from '@/components/Sidebar';
import { LoadingBlock, Spinner } from '@/components/Loading';
import { UnlockScreen } from '@/components/UnlockScreen';
import { AmbientCursorGlow } from '@/components/AmbientCursorGlow';
import { BackgroundAnimation } from '@/components/BackgroundAnimation';
import {
  loadAppearanceFromStorage,
  normalizeAppearance,
  parseAppearance,
  saveAppearanceToStorage,
  serializeAppearance,
  type AppearanceSettings,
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

export function App() {
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [authState, setAuthState] = useState<AuthSessionState | null>(null);
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [appearance, setAppearance] = useState<AppearanceSettings>(() =>
    loadAppearanceFromStorage()
  );
  const selectSeqRef = useRef(0);
  const lockCheckSeqRef = useRef(0);
  const activeProjectIdRef = useRef<string | null>(null);

  const [activeRoute, setActiveRoute] = useState<NavRoute>('agents');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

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
  const [requirementsLocked, setRequirementsLocked] = useState(false);
  const [storagePersisted, setStoragePersisted] = useState<boolean | null>(null);
  const [chatPrefill, setChatPrefill] = useState<string | null>(null);
  const [focusReqVersionId, setFocusReqVersionId] = useState<string | null>(null);

  const applyTheme = useCallback((next: 'dark' | 'light') => {
    setTheme(next);
    if (next === 'dark') {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
    const metaTheme = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', next === 'dark' ? '#1b2735' : '#e5dbd0');
    }
  }, []);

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
        applyTheme(savedTheme === 'light' ? 'light' : 'dark');
        if (savedAppearance) {
          const parsed = parseAppearance(savedAppearance);
          setAppearance(parsed);
          saveAppearanceToStorage(parsed);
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
  }, [applyTheme, checkPersistentStorage, refreshWorkspace]);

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

  async function handleSetTheme(next: 'dark' | 'light') {
    applyTheme(next);
    await setSetting(SETTING_KEYS.THEME, next);
  }

  async function handleToggleTheme() {
    await handleSetTheme(theme === 'dark' ? 'light' : 'dark');
  }

  function handleChangeAppearance(next: AppearanceSettings) {
    const normalized = normalizeAppearance(next);
    setAppearance(normalized);
    saveAppearanceToStorage(normalized);
    void setSetting(SETTING_KEYS.APPEARANCE, serializeAppearance(normalized));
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
    if (!activeProjectId) return;
    return subscribeToProjectRun(activeProjectId, (_snapshot, changedStores) => {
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
    setActiveProjectId(projectId);
    await setSetting(SETTING_KEYS.ACTIVE_PROJECT_ID, projectId);
    const [projAgents, reqLocked] = await Promise.all([
      listProjectAgents(projectId),
      isRequirementsLockedByRun(projectId),
    ]);
    if (selectSeqRef.current !== seq) return;
    setAgents(projAgents);
    if (lockCheckSeqRef.current === lockSeq && activeProjectIdRef.current === projectId) {
      setRequirementsLocked(reqLocked);
    }
  }

  async function handleToggleCollabTestMode(enabled: boolean) {
    await setCollabTestMode(enabled);
    setCollabTestModeState(enabled);
  }

  async function handleCreateProject(name: string) {
    const { project } = await createProject(name);
    await setSetting(SETTING_KEYS.ACTIVE_PROJECT_ID, project.id);
    await refreshWorkspace(project.id);
    setActiveRoute('agents');
  }

  async function handleRenameProject(projectId: string, name: string) {
    await renameProject(projectId, name);
    await refreshWorkspace(projectId);
  }

  async function handleDeleteProject(projectId: string) {
    cleanupProjectRunRuntime(projectId);
    await deleteProject(projectId);
    await refreshWorkspace(null);
  }

  if (booting) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="app-canvas flex min-h-dvh flex-col items-center justify-center gap-3 px-4 pb-[env(safe-area-inset-bottom)] pt-[env(safe-area-inset-top)] text-sm ui-text-muted"
      >
        <span className="brand-wordmark text-2xl sm:text-3xl">Conclave</span>
        <div className="flex items-center gap-2 text-xs font-normal tracking-wider ui-text-secondary">
          <Spinner size="sm" className="ui-text-accent" />
          <span>Opening workspace...</span>
        </div>
      </div>
    );
  }

  if (bootError) {
    return (
      <div className="app-canvas flex min-h-dvh flex-col items-center justify-center gap-4 px-6 pb-[env(safe-area-inset-bottom)] pt-[env(safe-area-inset-top)] text-center">
        <span className="brand-wordmark text-2xl sm:text-3xl">Conclave</span>
        <div className="glass-panel max-w-md space-y-3 rounded-2xl p-6">
          <p className="text-sm ui-text">{bootError}</p>
          <button
            type="button"
            onClick={() => void bootWorkspace(() => false)}
            className="btn-primary rounded-xl px-4 py-2 text-xs"
          >
            Try again
          </button>
        </div>
      </div>
    );
  }

  if (!authState || !authState.authenticated) {
    return (
      <UnlockScreen
        tokenConfigured={authState?.tokenConfigured ?? true}
        initialError={authState?.networkError ?? null}
        onUnlocked={(next) => {
          setAuthState(next);
        }}
      />
    );
  }

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;

  return (
    <div
      className="app-canvas relative flex min-h-dvh"
      data-bg-animated={appearance.animation !== 'none' ? 'true' : undefined}
    >
      <BackgroundAnimation
        theme={theme}
        animation={appearance.animation}
        intensity={appearance.intensity}
        speed={appearance.speed}
      />
      {appearance.cursorGlow && <AmbientCursorGlow userEnabled />}
      <Sidebar
        activeRoute={activeRoute}
        onNavigate={setActiveRoute}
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
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
      />

      <div className="relative z-10 flex min-w-0 flex-1 flex-col">
        {/* Mobile header bar */}
        <header className="glass-header sticky top-0 z-30 flex min-h-14 items-center justify-between border-b px-3 pt-[env(safe-area-inset-top)] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] md:hidden">
          <button
            type="button"
            onClick={() => setMobileMenuOpen(true)}
            aria-label="Open navigation menu"
            className="btn-ghost flex h-10 w-10 items-center justify-center rounded-xl"
          >
            <Menu className="h-5 w-5" />
          </button>
          <span className="brand-wordmark truncate text-base">Conclave</span>
          <span className="w-10" aria-hidden="true" />
        </header>

        <main className="flex-1 px-3.5 py-4 pb-[calc(1.25rem+env(safe-area-inset-bottom))] pl-[max(0.875rem,env(safe-area-inset-left))] pr-[max(0.875rem,env(safe-area-inset-right))] sm:px-8 sm:py-8">
          <Suspense
            fallback={
              <div className="flex min-h-[40vh] items-center justify-center">
                <LoadingBlock label="Loading view..." size="md" />
              </div>
            }
          >
            <div key={activeRoute} className="animate-view-in">
            {activeRoute === 'chat' && (
              <OrchestratorChatPage
                project={activeProject}
                agents={agents}
                models={models}
                requirementsLocked={requirementsLocked}
                prefillMessage={chatPrefill}
                onConsumePrefill={() => setChatPrefill(null)}
                onOpenAgents={() => setActiveRoute('agents')}
                onOpenRequirements={(versionId) => {
                  setFocusReqVersionId(versionId ?? null);
                  setActiveRoute('requirements');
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
                  setActiveRoute('chat');
                }}
                onOpenChat={() => setActiveRoute('chat')}
                onRefreshWorkspace={() => refreshWorkspace(activeProjectId)}
              />
            )}

            {activeRoute === 'collab' && (
              <CollaborationPage
                project={activeProject}
                agents={agents}
                models={models}
                collabTestMode={collabTestMode}
                onOpenRequirements={() => setActiveRoute('requirements')}
                onOpenAgents={() => setActiveRoute('agents')}
                onOpenSettings={() => setActiveRoute('settings')}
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
                theme={theme}
                onSetTheme={(next) => void handleSetTheme(next)}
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
  );
}

export default App;
