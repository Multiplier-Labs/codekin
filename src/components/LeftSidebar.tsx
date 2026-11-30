/**
 * Left sidebar — repo-centric navigation tree.
 *
 * Shows all repos that have active sessions as collapsible tree nodes.
 * The active repo is expanded and shows its sessions and a Workflows link.
 * Bottom section: app settings, theme menu, logout, connection status.
 * Resizable via drag handle on the right edge; collapsible to icon-only strip.
 */

import { useState, useCallback, useRef, useEffect } from 'react'
import {
  IconBook, IconSettings as IconSettingsGear,
  IconLogout,
  IconChevronRight, IconChevronLeft, IconSparkles, IconX, IconChecklist,
  IconLayoutSidebar, IconPlus,
} from '@tabler/icons-react'
import type { Session, Module, Repo, MobileProps, ConnectionState } from '../types'
import AppIcon from './AppIcon'
import { NewSessionButton } from './NewSessionButton'
import { PANE_HEADER } from '../lib/paneHeader'
import { RepoSection } from './RepoSection'
import type { RepoDrawerTab } from './RepoDrawer'
import { ModuleBrowser } from './ModuleBrowser'
import { ConnectionPopup } from './ConnectionPopup'
import { ThemeMenu } from './ThemeMenu'
import type { ThemeId } from '../themes/registry'
import { getPref, setPref, usePref } from '../lib/prefs'
import { NEW_SCRATCH, placeFromSession, type DraftPlace } from '../lib/places'
import { buildRepoNodes, SCRATCH_GROUP } from '../lib/sidebarGroups'

const DEFAULT_WIDTH = 224
const MIN_WIDTH = 160
const MAX_WIDTH = 480

// --------------------------------------------------------------------------
// Helpers
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// Props
// --------------------------------------------------------------------------

interface Props {
  /** All known sessions across all repos. */
  sessions: Session[]
  /** Currently selected session (highlighted in the tree). */
  activeSessionId: string | null
  /** Working directory of the currently selected session/repo. */
  activeWorkingDir: string | null
  /** Session IDs that have a pending prompt awaiting user response. */
  waitingSessions: Record<string, boolean>
  /** Per-session tentative message queues (held while another session is processing). */
  tentativeQueues: Record<string, { text: string; files: File[] }[]>
  /** Global modules available across all repos (shown in module browser). */
  globalModules: Module[]
  /** The Repo object for the currently active working directory. */
  activeRepo: Repo | null
  /** Current color theme. */
  theme: ThemeId
  /** WebSocket connection state ('disconnected' | 'connecting' | 'connected'). */
  connState: string
  /** Whether Claude Code connection is disabled by the user. */
  claudeDisabled: boolean
  /** OpenCode connection state: true=connected, false=disconnected, null=unknown. */
  openCodeConnected: boolean | null
  /** Whether OpenCode connection is disabled by the user. */
  openCodeDisabled: boolean
  /** Toggle Claude Code connection on/off. */
  onToggleClaude: () => void
  /** Toggle OpenCode connection on/off. */
  onToggleOpenCode: () => void
  /** Codex connection state: true=connected, false=disconnected, null=unknown. */
  codexConnected: boolean | null
  /** Whether Codex connection is disabled by the user. */
  codexDisabled: boolean
  /** Toggle Codex connection on/off. */
  onToggleCodex: () => void
  /** Grok connection state: true=connected, false=disconnected, null=unknown. */
  grokConnected: boolean | null
  /** Whether Grok connection is disabled by the user. */
  grokDisabled: boolean
  /** Toggle Grok connection on/off. */
  onToggleGrok: () => void
  /** Gemini connection state: true=connected, false=disconnected, null=unknown. */
  geminiConnected: boolean | null
  /** Whether Gemini connection is disabled by the user. */
  geminiDisabled: boolean
  /** Toggle Gemini connection on/off. */
  onToggleGemini: () => void
  /** Current route view ('chat' | 'workflows'). */
  view: string
  /** Agent display name, for the Tasks entry's tooltip. */
  agentName?: string
  /** Decisions and reviews waiting on the user across all tasks. */
  taskAttention?: number
  /** Joe itself is blocked on the user's approval (shown on the Tasks entry). */
  joeWaiting?: boolean
  /** Maintenance plans by repo path, for each repo's indicator. */
  maintenance?: Record<string, import('../lib/maintenanceApi').RepoMaintenance>
  onOpenMaintenance?: (workingDir: string) => void
  onHandOver?: (sessionId: string) => void
  onTakeBack?: (sessionId: string) => void
  /** Switch the active session to the given ID. */
  onSelectSession: (id: string) => void
  /** Delete a session by ID (with confirmation). */
  onDeleteSession: (id: string) => void
  /** Rename a session in the sidebar tree. */
  onRenameSession: (id: string, name: string) => void
  /** Create a new session in a specific repo (the per-repo hover action). */
  /** Open the new-session composer. */
  onNewSession: () => void
  /** Open the composer preset to a group's place (its "New session" row). */
  onNewSessionInPlace: (place: DraftPlace) => void
  /** Switch the active repo (expands its tree node). */
  onSelectRepo: (workingDir: string) => void
  /** Close every session in a repo, dropping it from the sidebar. */
  onDeleteRepo: (workingDir: string) => void
  /** Open the settings modal. */
  onSettingsOpen: () => void
  /**
   * Hosted mode only: share the active session. Omitted in the local app,
   * where there is nothing to share and no Share control is shown.
   */
  /** Share a session (hosted only) — offered in each session's row menu. */
  onShareSession?: (id: string) => void
  /** Set the color theme. */
  onUpdateTheme: (theme: ThemeId) => void
  /** Send a module's content to the active session as context. */
  onSendModule: (mod: Module) => void
  /** Navigate to the Automations view (workflows + loop runs). */
  onNavigateToAutomations: () => void
  /** Navigate to the Tasks view (delegated work across repos). */
  onNavigateToTasks: () => void
  /** Open the repo drawer (docs / archive / approvals) for a repo. */
  onOpenDrawer: (workingDir: string, tab: RepoDrawerTab) => void
  /** Move the joined session into a git worktree. */
  onMoveToWorktree?: () => void
  /** Mobile-specific layout props (drawer mode). */
  mobile?: MobileProps
  /**
   * Canvas is open beside the chat: show a 56 px rail (expand + new session)
   * instead of the sidebar. Expanding shows the sidebar as an overlay, which
   * picking a session or clicking outside closes. The user's own collapsed
   * state and width are untouched.
   */
  rail?: { overlayOpen: boolean; onOverlayChange: (open: boolean) => void }
}

// --------------------------------------------------------------------------
// Component
// --------------------------------------------------------------------------

/** Repo-centric navigation sidebar with session tree, module browser, archive access, and app controls. Resizable and collapsible. */
export function LeftSidebar({
  sessions,
  activeSessionId,
  activeWorkingDir,
  waitingSessions,
  tentativeQueues,
  globalModules,
  activeRepo,
  theme,
  connState,
  claudeDisabled,
  openCodeConnected,
  openCodeDisabled,
  onToggleClaude,
  onToggleOpenCode,
  codexConnected,
  codexDisabled,
  onToggleCodex,
  grokConnected,
  grokDisabled,
  onToggleGrok,
  geminiConnected,
  geminiDisabled,
  onToggleGemini,
  view,
  onSelectSession,
  onDeleteSession,
  onRenameSession,
  onNewSession,
  onNewSessionInPlace,
  onSelectRepo,
  onDeleteRepo,
  onSettingsOpen,
  onShareSession,
  onUpdateTheme,
  onSendModule,
  agentName = 'Joe',
  taskAttention = 0,
  joeWaiting = false,
  maintenance = {},
  onOpenMaintenance,
  onHandOver,
  onTakeBack,
  onNavigateToAutomations,
  onNavigateToTasks,
  onOpenDrawer,
  onMoveToWorktree,
  mobile = {},
  rail,
}: Props) {
  const { isMobile = false, mobileOpen = false, onMobileClose } = mobile
  const [collapsed, setCollapsed] = useState(() => getPref('sidebarCollapsed') === true)
  const [width, setWidth] = useState(() => {
    const stored = getPref('sidebarWidth')
    return stored ? Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, stored)) : DEFAULT_WIDTH
  })
  const [modulesOpen, setModulesOpen] = useState(false)
  const [connPopupOpen, setConnPopupOpen] = useState(false)
  const modulesRef = useRef<HTMLDivElement>(null)
  const dragging = useRef(false)
  const startX = useRef(0)
  const startWidth = useRef(0)

  useEffect(() => {
    setPref('sidebarCollapsed', collapsed)
  }, [collapsed])

  useEffect(() => {
    setPref('sidebarWidth', width)
  }, [width])

  // Close modules popover on outside click
  useEffect(() => {
    if (!modulesOpen) return
    function handleClick(e: MouseEvent) {
      if (modulesRef.current && !modulesRef.current.contains(e.target as Node)) {
        setModulesOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [modulesOpen])

  const onDragStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    dragging.current = true
    startX.current = e.clientX
    startWidth.current = width
    const onMouseMove = (ev: MouseEvent) => {
      if (!dragging.current) return
      const delta = ev.clientX - startX.current
      setWidth(Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, startWidth.current + delta)))
    }
    const onMouseUp = () => {
      dragging.current = false
      document.removeEventListener('mousemove', onMouseMove)
      document.removeEventListener('mouseup', onMouseUp)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    document.addEventListener('mousemove', onMouseMove)
    document.addEventListener('mouseup', onMouseUp)
  }, [width])

  const repoSort = usePref('sidebarRepoSort') ?? 'activity'
  const repoNodes = buildRepoNodes(sessions, waitingSessions, tentativeQueues, repoSort)
  const connDotColor = connState === 'connected' ? 'bg-success-7' : connState === 'connecting' ? 'bg-warning-6' : 'bg-error-7'

  const hasModules = globalModules.length > 0 || (activeRepo && activeRepo.modules.length > 0)

  // In mobile mode, auto-close the drawer when a session is selected
  const handleSelectSessionMobile = useCallback((id: string) => {
    onSelectSession(id)
    if (isMobile) onMobileClose?.()
    rail?.onOverlayChange(false)
  }, [onSelectSession, isMobile, onMobileClose, rail])

  // The rail's overlay closes on a click outside it (and outside the rail).
  const railRef = useRef<HTMLDivElement>(null)
  const railOverlayOpen = !!rail?.overlayOpen
  const onRailOverlayChange = rail?.onOverlayChange
  useEffect(() => {
    if (!railOverlayOpen || !onRailOverlayChange) return
    const onDown = (e: MouseEvent) => {
      if (!railRef.current?.contains(e.target as Node)) onRailOverlayChange(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => { document.removeEventListener('mousedown', onDown) }
  }, [railOverlayOpen, onRailOverlayChange])
  const railMode = !!rail && !isMobile

  // --------------------------------------------------------------------------
  // Collapsed strip (desktop only — hidden on mobile)
  // --------------------------------------------------------------------------

  if (!isMobile && collapsed && !railMode) {
    return (
      <div className="app-left-sidebar flex flex-col items-center w-12 flex-shrink-0 bg-surface py-3 gap-3 border-r border-edge">
        <div className="app-logo-circle flex items-center justify-center rounded-full" style={{ width: 28, height: 28 }}>
          <AppIcon size={26} className="text-ink" />
        </div>
        <button
          onClick={() => setCollapsed(false)}
          className="rounded-control p-1.5 text-ink hover:bg-surface-raised hover:text-ink"
          title="Expand sidebar"
        >
          <IconChevronRight size={14} stroke={2} />
        </button>
        <div className="mt-auto flex flex-col items-center gap-2">
          <ThemeMenu
            theme={theme}
            onSelect={onUpdateTheme}
            buttonClassName="rounded-control p-1.5 text-ink hover:bg-surface-raised hover:text-ink"
            iconSize={14}
          />
          <div className="relative">
            <button
              onClick={() => setConnPopupOpen(o => !o)}
              className="flex items-center justify-center rounded-control p-1 hover:bg-surface-raised transition-colors"
              title="Connection status"
            >
              <span className={`inline-block h-2 w-2 rounded-full ${connDotColor}`} />
            </button>
            {connPopupOpen && (
              <ConnectionPopup
                claudeState={connState as ConnectionState}
                claudeDisabled={claudeDisabled}
                onToggleClaude={onToggleClaude}
                openCodeConnected={openCodeConnected}
                openCodeDisabled={openCodeDisabled}
                onToggleOpenCode={onToggleOpenCode}
                codexConnected={codexConnected}
                codexDisabled={codexDisabled}
                onToggleCodex={onToggleCodex}
                grokConnected={grokConnected}
                grokDisabled={grokDisabled}
                onToggleGrok={onToggleGrok}
                geminiConnected={geminiConnected}
                geminiDisabled={geminiDisabled}
                onToggleGemini={onToggleGemini}
                onClose={() => setConnPopupOpen(false)}
              />
            )}
          </div>
        </div>
      </div>
    )
  }

  // --------------------------------------------------------------------------
  // Full sidebar content (shared between desktop inline and mobile drawer)
  // --------------------------------------------------------------------------

  const sidebarContent = (
    <div
      className={`app-left-sidebar relative flex flex-col bg-surface min-h-0 h-full ${
        isMobile ? 'w-[280px] max-w-[85vw]' : 'flex-shrink-0 border-r border-edge'
      }`}
      style={isMobile ? undefined : { width }}
    >
      {/* Drag handle on right edge — desktop only */}
      {!isMobile && (
        <div
          className="absolute right-0 top-0 bottom-0 w-1 cursor-col-resize hover:bg-primary-7/50 active:bg-primary-6/60 z-10"
          onMouseDown={onDragStart}
        />
      )}

      {/* Header: logo + title + collapse + new session */}
      <div className={`group/header ${PANE_HEADER} gap-2 px-3`}>
        <div className="app-logo-circle flex items-center justify-center rounded-full flex-shrink-0" style={{ width: 26, height: 26 }}>
          <AppIcon size={24} className="text-ink" />
        </div>
        <span className="flex-1 text-title font-semibold text-ink truncate">Codekin</span>
        {isMobile ? (
          <button
            onClick={onMobileClose}
            className="rounded-control p-1 text-ink hover:text-ink hover:bg-surface-raised transition-colors flex-shrink-0"
            title="Close menu"
          >
            <IconX size={18} stroke={2} />
          </button>
        ) : (
          <button
            onClick={() => setCollapsed(true)}
            className="rounded-control p-1 text-ink hover:text-ink hover:bg-surface-raised transition-colors flex-shrink-0 opacity-0 group-hover/header:opacity-100"
            title="Collapse sidebar"
          >
            <IconChevronLeft size={16} stroke={2} />
          </button>
        )}
        <NewSessionButton
          onNewSession={() => { onNewSession(); if (isMobile) onMobileClose?.() }}
          current={view === 'new'}
        />
      </div>

      {/* Scrollable nav tree */}
      <div className="flex-1 overflow-y-auto py-1 min-h-0">

        {/* Menu items (Slack-style, above repo folders) */}
        <div className="px-2 py-1">
          <button
            onClick={() => { onNavigateToAutomations(); if (isMobile) onMobileClose?.() }}
            className={`w-full flex items-center gap-2 px-2 py-1.5 rounded-control text-body transition-colors ${
              view === 'automations'
                ? 'bg-accent-9/30 text-accent-2'
                : 'text-ink hover:text-ink hover:bg-surface-raised'
            }`}
          >
            <IconSparkles size={16} stroke={2} className="flex-shrink-0" />
            <span className="flex-1 text-left">Automations</span>
          </button>
          <button
            onClick={() => { onNavigateToTasks(); if (isMobile) onMobileClose?.() }}
            title={joeWaiting ? `Agent ${agentName} is waiting for your approval` : `Work delegated to Agent ${agentName}`}
            className={`w-full flex items-center gap-2 px-2 py-1.5 rounded-control text-body transition-colors ${
              view === 'tasks' || view === 'orchestrator'
                ? 'bg-accent-9/30 text-accent-2'
                : 'text-ink hover:text-ink hover:bg-surface-raised'
            }`}
          >
            <IconChecklist size={16} stroke={2} className={`flex-shrink-0 ${joeWaiting ? '!text-warning-5 animate-pulse' : ''}`} />
            <span className="flex-1 text-left">Tasks</span>
            {taskAttention > 0 && (
              <span aria-label={`${taskAttention} waiting on you`} className="rounded-full bg-warning-7 px-1.5 text-micro font-semibold text-warning-1">{taskAttention}</span>
            )}
          </button>
          {hasModules && (
            <div ref={modulesRef} className="relative">
              <button
                onClick={() => setModulesOpen(!modulesOpen)}
                className={`w-full flex items-center gap-2 px-2 py-1.5 rounded-control text-body transition-colors ${
                  modulesOpen
                    ? 'bg-accent-9/30 text-accent-2'
                    : 'text-ink hover:text-ink hover:bg-surface-raised'
                }`}
              >
                <IconBook size={16} stroke={2} className="flex-shrink-0" />
                <span className="flex-1">Modules</span>
              </button>
              {modulesOpen && (
                <div className="absolute left-full top-0 ml-1 w-64 z-50 rounded-floating border border-edge-strong bg-surface-raised px-3 pb-3 shadow-floating">
                  <ModuleBrowser
                    repo={activeRepo}
                    globalModules={globalModules}
                    onSendModule={(mod) => { onSendModule(mod); setModulesOpen(false) }}
                    disabled={!activeSessionId}
                  />
                </div>
              )}
            </div>
          )}
        </div>

        {/* Divider between menu items and repo folders */}
        <div className="mx-3 mt-3 mb-1 border-t border-edge" />

        {/* Repo nodes — each repo is its own section label */}
        {repoNodes.map(node => {
          const scratch = node.workingDir === SCRATCH_GROUP
          return (
          <RepoSection
            key={node.workingDir}
            node={node}
            isActive={scratch ? node.sessions.some(s => s.id === activeSessionId) : node.workingDir === activeWorkingDir}
            activeSessionId={activeSessionId}
            waitingSessions={waitingSessions}
            tentativeQueues={tentativeQueues}
            onSelectSession={handleSelectSessionMobile}
            onDeleteSession={onDeleteSession}
            onRenameSession={onRenameSession}
            onNewSessionHere={() => {
              onNewSessionInPlace(scratch ? NEW_SCRATCH : placeFromSession(node.sessions[0]))
              if (isMobile) onMobileClose?.()
            }}
            onSelectRepo={(wd) => {
              // The Scratch group spans many folders; selecting it only expands it.
              if (!scratch) onSelectRepo(wd)
              if (isMobile) onMobileClose?.()
            }}
            onDeleteRepo={scratch ? () => { for (const s of node.sessions) onDeleteSession(s.id) } : onDeleteRepo}
            onOpenDrawer={(wd, tab) => { onOpenDrawer(wd, tab); if (isMobile) onMobileClose?.() }}
            onMoveToWorktree={onMoveToWorktree}
            onShareSession={onShareSession}
            maintenance={maintenance[node.workingDir]}
            onOpenMaintenance={onOpenMaintenance ? (wd) => { onOpenMaintenance(wd); if (isMobile) onMobileClose?.() } : undefined}
            onHandOver={onHandOver}
            onTakeBack={onTakeBack}
            agentName={agentName}
          />
          )
        })}

        {/* Empty state */}
        {repoNodes.length === 0 && (
          <div className="px-4 py-6 text-center text-body text-ink-muted">
            No sessions yet.<br />Click + to start one.
          </div>
        )}

        {/* Archive viewer (triggered from repo sections) */}
      </div>

      {/* Bottom toolbar */}
      <div className="flex flex-col border-t border-edge flex-shrink-0">
        <div className="flex items-center gap-0.5 px-2 py-2">
          <div className="relative">
            <button
              onClick={() => setConnPopupOpen(o => !o)}
              className="density-icon-btn tap-target px-1 py-1 rounded-control hover:bg-surface-raised transition-colors"
              title="Connection status"
            >
              <span className={`inline-block h-2 w-2 rounded-full ${connDotColor}`} />
            </button>
            {connPopupOpen && (
              <ConnectionPopup
                claudeState={connState as ConnectionState}
                claudeDisabled={claudeDisabled}
                onToggleClaude={onToggleClaude}
                openCodeConnected={openCodeConnected}
                openCodeDisabled={openCodeDisabled}
                onToggleOpenCode={onToggleOpenCode}
                codexConnected={codexConnected}
                codexDisabled={codexDisabled}
                onToggleCodex={onToggleCodex}
                grokConnected={grokConnected}
                grokDisabled={grokDisabled}
                onToggleGrok={onToggleGrok}
                geminiConnected={geminiConnected}
                geminiDisabled={geminiDisabled}
                onToggleGemini={onToggleGemini}
                onClose={() => setConnPopupOpen(false)}
              />
            )}
          </div>
          <button
            onClick={onSettingsOpen}
            className="density-icon-btn gap-1 px-1.5 py-1 rounded-control text-body text-ink hover:text-ink hover:bg-surface-raised transition-colors"
            title="Settings"
          >
            <IconSettingsGear className="density-icon" stroke={2} />
          </button>
          <div className="flex-1" />
          <ThemeMenu
            theme={theme}
            onSelect={onUpdateTheme}
            buttonClassName="density-icon-btn px-1.5 py-1 rounded-control text-ink hover:bg-surface-raised hover:text-ink transition-colors"
            iconClassName="density-icon"
          />
          <button
            onClick={() => { window.location.href = '/authelia/logout' }}
            className="density-icon-btn px-1.5 py-1 rounded-control text-ink hover:bg-surface-raised hover:text-ink transition-colors"
            title="Logout"
          >
            <IconLogout className="density-icon" stroke={2} />
          </button>
        </div>
      </div>
    </div>
  )

  // --------------------------------------------------------------------------
  // Beside Canvas: a rail, with the sidebar as an overlay when expanded
  // --------------------------------------------------------------------------

  if (railMode) {
    const railBtn = 'inline-flex h-10 w-10 items-center justify-center rounded-control text-ink-muted transition-colors hover:bg-surface-raised hover:text-ink'
    return (
      <div ref={railRef} className="relative flex shrink-0">
        <nav aria-label="Sidebar" className="app-left-sidebar flex w-14 flex-col items-center gap-2 border-r border-edge bg-surface py-2">
          <button
            type="button"
            onClick={() => { rail.onOverlayChange(!rail.overlayOpen) }}
            className={`${railBtn} ${rail.overlayOpen ? 'bg-surface-raised text-ink' : ''}`}
            aria-expanded={rail.overlayOpen}
            title={rail.overlayOpen ? 'Hide sidebar' : 'Show sidebar'}
            aria-label={rail.overlayOpen ? 'Hide sidebar' : 'Show sidebar'}
          >
            <IconLayoutSidebar size={20} stroke={1.75} />
          </button>
          <button
            type="button"
            onClick={() => { rail.onOverlayChange(false); onNewSession() }}
            className={railBtn}
            title="New session"
            aria-label="New session"
          >
            <IconPlus size={20} stroke={1.75} />
          </button>
        </nav>
        {rail.overlayOpen && (
          <div className="absolute left-full top-0 bottom-0 z-40 flex shadow-floating">
            {sidebarContent}
          </div>
        )}
      </div>
    )
  }

  // --------------------------------------------------------------------------
  // Mobile: render as overlay drawer
  // --------------------------------------------------------------------------

  if (isMobile) {
    return (
      <div
        className={`fixed inset-0 z-40 transition-colors duration-200 ${mobileOpen ? 'bg-black/50' : 'bg-transparent pointer-events-none'}`}
        onClick={onMobileClose}
      >
        <div
          className={`h-full w-fit transition-transform duration-200 ease-out ${mobileOpen ? 'translate-x-0' : '-translate-x-full'}`}
          onClick={e => e.stopPropagation()}
        >
          {sidebarContent}
        </div>
      </div>
    )
  }

  // --------------------------------------------------------------------------
  // Desktop: render inline
  // --------------------------------------------------------------------------

  return sidebarContent
}

