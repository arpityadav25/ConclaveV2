import React, { useEffect, useLayoutEffect, useState } from 'react';
import {
  AlertTriangle,
  Cpu,
  FileCheck2,
  GitBranch,
  Menu,
  MessageSquare,
  Moon,
  Palette,
  Pencil,
  Plus,
  Settings,
  Sun,
  Tag,
  Trash2,
  Users,
  X,
} from '@/components/icons';
import type { ProjectRecord } from '@/db/types';
import { ConfirmDialog } from './ConfirmDialog';
import { LoadingButton } from './Loading';
import { BrandMark } from './BrandMark';
import { clamp01, resolveSwipeAxis, shouldCloseDrawerFromDrag } from '@/utils/mobileSwipe';

export type NavRoute =
  | 'chat'
  | 'requirements'
  | 'collab'
  | 'agents'
  | 'models'
  | 'tags'
  | 'appearance'
  | 'settings';

interface SidebarProps {
  activeRoute: NavRoute;
  onNavigate: (route: NavRoute) => void;
  projects: ProjectRecord[];
  activeProjectId: string | null;
  onSelectProject: (projectId: string) => void;
  onCreateProject: (name: string) => Promise<void>;
  onRenameProject: (projectId: string, name: string) => Promise<void>;
  onDeleteProject: (projectId: string) => Promise<void>;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  lastExportAt: string | null;
  storagePersisted: boolean | null;
  collabTestMode?: boolean;
  collabActive?: boolean;
  mobileOpen: boolean;
  mobileDragProgress?: number | null;
  onCloseMobile: () => void;
  desktopOpen?: boolean;
  onToggleDesktop?: () => void;
  collapseButtonRef?: React.RefObject<HTMLButtonElement | null>;
}

const NAV_ITEMS: Array<{ id: NavRoute; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'chat', label: 'Orchestrator Chat', icon: MessageSquare },
  { id: 'requirements', label: 'Requirements', icon: FileCheck2 },
  { id: 'collab', label: 'Collaboration', icon: GitBranch },
  { id: 'agents', label: 'Agents', icon: Users },
  { id: 'models', label: 'Models', icon: Cpu },
  { id: 'tags', label: 'Tags', icon: Tag },
  { id: 'appearance', label: 'Appearance', icon: Palette },
  { id: 'settings', label: 'Settings', icon: Settings },
];

export const NAV_ROUTE_ORDER: readonly NavRoute[] = NAV_ITEMS.map((item) => item.id);
export const NAV_ROUTE_LABELS: Record<NavRoute, string> = NAV_ITEMS.reduce(
  (acc, item) => {
    acc[item.id] = item.label;
    return acc;
  },
  {} as Record<NavRoute, string>
);

export function Sidebar({
  activeRoute,
  onNavigate,
  projects,
  activeProjectId,
  onSelectProject,
  onCreateProject,
  onRenameProject,
  onDeleteProject,
  theme,
  onToggleTheme,
  lastExportAt,
  storagePersisted,
  collabTestMode = false,
  collabActive = false,
  mobileOpen,
  mobileDragProgress = null,
  onCloseMobile,
  desktopOpen = true,
  onToggleDesktop,
  collapseButtonRef,
}: SidebarProps) {
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [drawerRendered, setDrawerRendered] = useState(mobileOpen);
  const [drawerVisible, setDrawerVisible] = useState(mobileOpen);
  const [closeDragProgress, setCloseDragProgress] = useState<number | null>(null);
  const drawerPanelRef = React.useRef<HTMLDivElement | null>(null);
  const wasDraggingOpenRef = React.useRef(false);
  const swipeStartRef = React.useRef<{
    x: number;
    y: number;
    currentX: number;
    lastX: number;
    lastTime: number;
    velocity: number;
    width: number;
    axis: 'pending' | 'horizontal' | 'vertical';
  } | null>(null);

  const isDraggingOpen = mobileDragProgress !== null && !mobileOpen;
  const isDraggingClose = closeDragProgress !== null && mobileOpen;
  const activeProgress = isDraggingOpen
    ? clamp01(mobileDragProgress)
    : isDraggingClose
      ? clamp01(closeDragProgress)
      : drawerVisible
        ? 1
        : 0;
  const isActivelyDragging = isDraggingOpen || isDraggingClose;

  function handleDrawerTouchStart(e: React.TouchEvent<HTMLDivElement>) {
    if (!mobileOpen || confirmDeleteOpen || e.touches.length !== 1) return;
    const t = e.touches[0];
    const width = drawerPanelRef.current?.getBoundingClientRect().width || Math.min(280, window.innerWidth * 0.84);
    swipeStartRef.current = {
      x: t.clientX,
      y: t.clientY,
      currentX: t.clientX,
      lastX: t.clientX,
      lastTime: performance.now(),
      velocity: 0,
      width,
      axis: 'pending',
    };
  }

  function handleDrawerTouchCancel() {
    swipeStartRef.current = null;
    if (closeDragProgress !== null) setCloseDragProgress(null);
  }

  function handleDrawerTouchMove(e: React.TouchEvent<HTMLDivElement>) {
    const start = swipeStartRef.current;
    if (!start) return;
    if (e.touches.length !== 1 || confirmDeleteOpen) {
      handleDrawerTouchCancel();
      return;
    }
    const t = e.touches[0];
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;

    if (start.axis === 'pending') {
      const axis = resolveSwipeAxis(dx, dy);
      if (axis === 'pending') return;
      if (axis === 'vertical' || dx > 0) {
        swipeStartRef.current = null;
        return;
      }
      start.axis = 'horizontal';
    }

    start.currentX = t.clientX;
    const now = performance.now();
    const dt = now - start.lastTime;
    if (dt > 0) {
      start.velocity = (t.clientX - start.lastX) / dt;
      start.lastX = t.clientX;
      start.lastTime = now;
    }

    setCloseDragProgress(clamp01(1 + Math.min(0, dx) / start.width));
  }

  function handleDrawerTouchEnd() {
    const start = swipeStartRef.current;
    swipeStartRef.current = null;
    if (!start || start.axis !== 'horizontal') {
      if (closeDragProgress !== null) setCloseDragProgress(null);
      return;
    }
    const dx = start.currentX - start.x;
    const effectiveVelocity = performance.now() - start.lastTime > 120 ? 0 : start.velocity;
    const progress = clamp01(1 + Math.min(0, dx) / start.width);
    const shouldClose = shouldCloseDrawerFromDrag(progress, dx, effectiveVelocity);
    setCloseDragProgress(null);
    if (shouldClose) {
      setDrawerVisible(false);
      onCloseMobile();
    }
  }

  useLayoutEffect(() => {
    if (mobileDragProgress !== null) {
      wasDraggingOpenRef.current = !mobileOpen;
      setDrawerRendered(true);
      return;
    }
    if (mobileOpen && wasDraggingOpenRef.current) {
      wasDraggingOpenRef.current = false;
      setDrawerRendered(true);
      setDrawerVisible(true);
      return;
    }
    wasDraggingOpenRef.current = false;
  }, [mobileOpen, mobileDragProgress]);

  useEffect(() => {
    if (mobileDragProgress !== null) {
      return;
    }
    if (mobileOpen) {
      setDrawerRendered(true);
      const raf = window.requestAnimationFrame(() => {
        setDrawerVisible(true);
      });
      return () => window.cancelAnimationFrame(raf);
    }
    setDrawerVisible(false);
    if (!drawerRendered) return;
    const timer = window.setTimeout(() => {
      setDrawerRendered(false);
    }, 240);
    return () => window.clearTimeout(timer);
  }, [mobileOpen, mobileDragProgress, drawerRendered]);

  useEffect(() => {
    if (!mobileOpen || confirmDeleteOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseMobile();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [mobileOpen, confirmDeleteOpen, onCloseMobile]);

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;

  const parsedExportMs = lastExportAt ? new Date(lastExportAt).getTime() : NaN;
  const hasValidExportDate = Number.isFinite(parsedExportMs);
  const daysSinceExport = hasValidExportDate
    ? Math.floor((Date.now() - parsedExportMs) / (1000 * 60 * 60 * 24))
    : null;
  const neverExported = !hasValidExportDate && projects.length > 0;
  const exportOverdue = (daysSinceExport !== null && daysSinceExport > 14) || neverExported;
  const exportDateLabel = hasValidExportDate
    ? new Date(parsedExportMs).toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      })
    : 'Never';

  async function submitCreate(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed) return;
    setBusy(true);
    try {
      await onCreateProject(trimmed);
      setNewName('');
      setCreating(false);
    } finally {
      setBusy(false);
    }
  }

  async function submitRename(e: React.FormEvent) {
    e.preventDefault();
    if (!activeProject) return;
    const trimmed = renameDraft.trim();
    if (!trimmed) return;
    setBusy(true);
    try {
      await onRenameProject(activeProject.id, trimmed);
      setRenaming(false);
    } finally {
      setBusy(false);
    }
  }

  async function confirmDelete() {
    if (!activeProject) return;
    setBusy(true);
    try {
      await onDeleteProject(activeProject.id);
      setConfirmDeleteOpen(false);
    } finally {
      setBusy(false);
    }
  }

  const sidebarBody = (
    <div className="glass-sidebar flex h-full w-[min(17.5rem,84vw)] md:w-64 flex-col border-r pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]">
      {/* Brand header */}
      <div className="glass-divider flex min-h-14 items-center justify-between gap-2 border-b px-3.5 py-3">
        <div className="flex min-w-0 flex-col">
          <div className="brand-lockup flex min-w-0 items-center gap-2">
            <BrandMark size="xs" busy={collabActive} />
            <span className="brand-wordmark whitespace-nowrap text-[0.9375rem] leading-none">
              Conclave
            </span>
          </div>
          {collabTestMode && (
            <span
              data-testid="sidebar-test-mode-badge"
              className="notice-info mt-1.5 w-fit whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] leading-none"
            >
              Test mode on
            </span>
          )}
        </div>
        {onToggleDesktop && (
          <button
            ref={collapseButtonRef}
            type="button"
            onClick={onToggleDesktop}
            aria-label="Collapse sidebar"
            aria-expanded={desktopOpen}
            aria-controls="workspace-sidebar"
            title="Collapse sidebar"
            className="btn-ghost hidden h-8 w-8 shrink-0 items-center justify-center rounded-xl md:flex"
          >
            <Menu className="h-4 w-4" />
          </button>
        )}
        <button
          type="button"
          onClick={onCloseMobile}
          aria-label="Close navigation menu"
          className="btn-ghost flex h-10 w-10 shrink-0 items-center justify-center rounded-xl md:hidden"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      {/* Project selector */}
      <div className="glass-divider border-b p-4">
        <div className="mb-1.5 flex items-center justify-between">
          <label
            htmlFor="project-selector"
            className="text-xs font-medium ui-text-muted"
          >
            Project
          </label>
          <div className="flex items-center gap-0.5 md:gap-0.5">
            <button
              type="button"
              onClick={() => {
                setRenaming(false);
                setCreating((v) => !v);
              }}
              aria-label="Create new project"
              title="New project"
              className="btn-ghost flex h-10 w-10 md:h-6 md:w-6 items-center justify-center rounded-md"
            >
              <Plus className="h-4 w-4 md:h-3.5 md:w-3.5" />
            </button>
            {activeProject && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setCreating(false);
                    setRenameDraft(activeProject.name);
                    setRenaming((v) => !v);
                  }}
                  aria-label={`Rename project ${activeProject.name}`}
                  title="Rename project"
                  className="btn-ghost flex h-10 w-10 md:h-6 md:w-6 items-center justify-center rounded-md"
                >
                  <Pencil className="h-4 w-4 md:h-3 md:w-3" />
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDeleteOpen(true)}
                  aria-label={`Delete project ${activeProject.name}`}
                  title="Delete project"
                  className="flex h-10 w-10 md:h-6 md:w-6 items-center justify-center rounded-md ui-text-muted transition-colors hover:bg-[var(--danger-soft-bg)] hover:text-[var(--danger-text)]"
                >
                  <Trash2 className="h-4 w-4 md:h-3 md:w-3" />
                </button>
              </>
            )}
          </div>
        </div>

        <select
          id="project-selector"
          value={activeProjectId ?? ''}
          onChange={(e) => onSelectProject(e.target.value)}
          disabled={projects.length === 0}
          className="glass-input min-h-[44px] md:min-h-0 w-full rounded-xl px-2.5 py-2 text-sm font-medium disabled:opacity-60"
        >
          {projects.length === 0 ? (
            <option value="">No projects yet</option>
          ) : (
            projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))
          )}
        </select>

        {creating && (
          <form onSubmit={submitCreate} className="animate-notice-in mt-2.5 space-y-2">
            <input
              type="text"
              autoFocus
              required
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Project name"
              aria-label="New project name"
              className="glass-input min-h-[42px] md:min-h-0 w-full rounded-xl px-2.5 py-2 md:py-1.5 text-sm"
            />
            <div className="flex items-center gap-1.5">
              <LoadingButton
                type="submit"
                loading={busy}
                loadingLabel="Creating..."
                className="btn-primary inline-flex min-h-[40px] md:min-h-0 flex-1 items-center justify-center gap-1.5 rounded-xl px-2.5 py-2 md:py-1.5 text-xs font-medium disabled:opacity-50"
              >
                Create
              </LoadingButton>
              <button
                type="button"
                onClick={() => {
                  setCreating(false);
                  setNewName('');
                }}
                className="btn-secondary min-h-[40px] md:min-h-0 rounded-xl px-3 md:px-2.5 py-2 md:py-1.5 text-xs font-medium"
              >
                Cancel
              </button>
            </div>
          </form>
        )}

        {renaming && activeProject && (
          <form onSubmit={submitRename} className="animate-notice-in mt-2.5 space-y-2">
            <input
              type="text"
              autoFocus
              required
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              aria-label="Rename project"
              className="glass-input min-h-[42px] md:min-h-0 w-full rounded-xl px-2.5 py-2 md:py-1.5 text-sm"
            />
            <div className="flex items-center gap-1.5">
              <LoadingButton
                type="submit"
                loading={busy}
                loadingLabel="Saving..."
                className="btn-primary inline-flex min-h-[40px] md:min-h-0 flex-1 items-center justify-center gap-1.5 rounded-xl px-2.5 py-2 md:py-1.5 text-xs font-medium disabled:opacity-50"
              >
                Save
              </LoadingButton>
              <button
                type="button"
                onClick={() => setRenaming(false)}
                className="btn-secondary min-h-[40px] md:min-h-0 rounded-xl px-3 md:px-2.5 py-2 md:py-1.5 text-xs font-medium"
              >
                Cancel
              </button>
            </div>
          </form>
        )}
      </div>

      {/* Primary navigation */}
      <nav aria-label="Workspace navigation" className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain p-3">
        {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
          const active = activeRoute === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => {
                onNavigate(id);
                onCloseMobile();
              }}
              aria-current={active ? 'page' : undefined}
              className={`nav-item-3d group flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 md:py-2 text-sm font-medium whitespace-nowrap ${
                active
                  ? 'bg-[var(--glass-active-bg)] ui-text-accent border border-[var(--accent-soft-border)] shadow-sm'
                  : 'border border-transparent ui-text-secondary hover:bg-[var(--glass-hover-bg)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Icon className="h-4 w-4 shrink-0 transition-transform duration-150 group-hover:scale-110" />
              <span>{label}</span>
            </button>
          );
        })}
      </nav>

      {/* Footer with real backup/storage status & actions */}
      <div className="glass-divider space-y-3 border-t p-4">
        {storagePersisted === false && (
          <div className="notice-warn flex items-start gap-2 rounded-xl p-2.5 text-xs">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>Your browser may clear saved data. Export a backup regularly.</span>
          </div>
        )}

        <div className="text-xs">
          <div className="flex items-center justify-between ui-text-muted">
            <span>Last backup</span>
            <span
              className={`tabular-nums font-medium ${
                exportOverdue ? 'text-[var(--warn-text)]' : 'ui-text-secondary'
              }`}
            >
              {exportDateLabel}
            </span>
          </div>
          {exportOverdue && (
            <p className="mt-1 flex items-center gap-1 text-[var(--warn-text)]">
              <AlertTriangle className="h-3 w-3 shrink-0" />
              <span>
                {neverExported
                  ? 'No backup exported yet'
                  : 'Over 14 days since last backup'}
              </span>
            </p>
          )}
        </div>

        <div className="flex items-center justify-between gap-2">
          <span className="text-xs ui-text-muted">
            {theme === 'dark' ? 'Dark mode' : 'Light mode'}
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={theme === 'dark'}
            onClick={onToggleTheme}
            aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
            title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
            data-theme-state={theme}
            className="theme-switch"
          >
            <span className="theme-switch-thumb" aria-hidden="true" />
            <span className="theme-switch-slot theme-switch-sun" aria-hidden="true">
              <Sun className="h-3.5 w-3.5" />
            </span>
            <span className="theme-switch-slot theme-switch-moon" aria-hidden="true">
              <Moon className="h-3.5 w-3.5" />
            </span>
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <>
      <aside
        id="workspace-sidebar"
        aria-hidden={!desktopOpen}
        inert={!desktopOpen ? true : undefined}
        className={`relative z-10 hidden shrink-0 overflow-hidden transition-[width] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none md:block md:h-dvh md:sticky md:top-0 ${
          desktopOpen ? 'md:w-64' : 'md:w-0'
        }`}
      >
        <div
          className={`h-full w-64 transition-[transform,opacity] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none ${
            desktopOpen
              ? 'translate-x-0 opacity-100'
              : 'pointer-events-none -translate-x-full opacity-0'
          }`}
        >
          {sidebarBody}
        </div>
      </aside>
      {(drawerRendered || mobileDragProgress !== null) && (
        <div
          className={`fixed inset-0 z-40 flex md:hidden ${
            !mobileOpen && mobileDragProgress === null ? 'pointer-events-none' : ''
          }`}
          onTouchStart={handleDrawerTouchStart}
          onTouchMove={handleDrawerTouchMove}
          onTouchEnd={handleDrawerTouchEnd}
          onTouchCancel={handleDrawerTouchCancel}
        >
          <div
            style={{ opacity: activeProgress }}
            className={`glass-backdrop fixed inset-0 motion-reduce:transition-none ${
              isActivelyDragging
                ? 'transition-none'
                : 'transition-opacity duration-[240ms] ease-[cubic-bezier(0.16,1,0.3,1)]'
            }`}
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <div
            ref={drawerPanelRef}
            style={{ transform: `translate3d(${(activeProgress - 1) * 100}%, 0, 0)` }}
            className={`relative z-10 h-dvh touch-pan-y will-change-transform motion-reduce:transition-none ${
              isActivelyDragging
                ? 'transition-none'
                : 'transition-transform duration-[240ms] ease-[cubic-bezier(0.16,1,0.3,1)]'
            }`}
          >
            {sidebarBody}
          </div>
        </div>
      )}
      <ConfirmDialog
        open={confirmDeleteOpen}
        title="Delete project?"
        description={
          activeProject
            ? `This permanently deletes "${activeProject.name}" along with all of its chats, agents, requirements, files, discussion history, and saved results.`
            : ''
        }
        confirmLabel="Delete project"
        tone="danger"
        busy={busy}
        onConfirm={confirmDelete}
        onCancel={() => setConfirmDeleteOpen(false)}
      />
    </>
  );
}
