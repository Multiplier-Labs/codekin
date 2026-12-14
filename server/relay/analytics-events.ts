/**
 * Every product analytics event the hosted web app can send, and the only
 * values each property may hold (docs/ANALYTICS.md is the same list in prose).
 *
 * Imported by the relay (sender and `POST /api/telemetry/events`) and by the
 * web app (`src/lib/analytics.ts`), so the page and the relay's allowlist
 * cannot drift apart. No imports: it is compiled into both.
 *
 * Properties are fixed words, booleans and small integers. Never text a
 * person wrote, and never a name of something of theirs (session, repository,
 * branch, file, machine, model, skill).
 */

/** What a property may hold: a boolean, one of a set of words, or an integer in a range. */
type PropSpec = 'boolean' | readonly string[] | { readonly min: number; readonly max: number }
type EventSpecs = Record<string, Record<string, PropSpec>>

export type PropValue = string | number | boolean

const AGENTS = ['claude', 'opencode', 'codex', 'grok', 'gemini'] as const
const PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dangerouslySkipPermissions'] as const
const WORKSPACE_ROLES = ['owner', 'admin', 'member', 'viewer'] as const
const CANVAS_KINDS = ['markdown', 'table', 'diagram', 'image', 'chart', 'html', 'mcp_app', 'preview'] as const

/** The Settings pages (src/components/settings/sections.ts). */
export const SETTINGS_SECTIONS = [
  'profile', 'security', 'appearance', 'workspace', 'members', 'machines',
  'connection', 'remote', 'sessions', 'permissions', 'webhooks', 'accounts',
] as const

/** Route templates (src/hooks/useRouter.ts): the shape of an address, never an id or a name from it. */
export const SCREEN_ROUTES = [
  '/', '/s/:id', '/new', '/tasks', '/automations', '/joe', '/maintenance/:repo', '/settings',
  ...SETTINGS_SECTIONS.map(section => `/settings/${section}` as const),
] as const

/** Facts the relay records itself, after they happened. */
export const RELAY_FACTS = {
  user_signed_up: { invited: 'boolean' },
  user_logged_in: { method: ['github', 'passkey', 'device_link', 'desktop'] },
  user_logged_out: { scope: ['session', 'all'] },
  pairing_started: { flow: ['device_code', 'install_command'] },
  pairing_completed: {},
  machine_removed: { by: ['owner', 'workspace_admin'] },
  invitation_accepted: { role: WORKSPACE_ROLES },
  workspace_created: {},
} as const satisfies EventSpecs

/** Interface events the page reports through `POST /api/telemetry/events`. */
export const UI_EVENTS = {
  screen_viewed: { route: SCREEN_ROUTES },
  session_created: { agent: AGENTS, worktree: 'boolean' },
  prompt_sent: { agent: [...AGENTS, 'unknown'], first_message: 'boolean', has_attachments: 'boolean', queued: 'boolean' },
  tool_approval_answered: { decision: ['allow', 'always_allow', 'deny'] },
  model_changed: { agent: AGENTS },
  agent_changed: { agent: AGENTS, carry_context: 'boolean' },
  permission_mode_changed: { mode: PERMISSION_MODES },
  workflow_run_started: { kind: ['workflow', 'loop', 'routine'] },
  review_comments_sent: { comment_count: { min: 1, max: 500 } },
  changes_discarded: { target: ['all', 'file'] },
  canvas_item_opened: { kind: CANVAS_KINDS },
  skill_used: { source: ['custom', 'bundled'] },
  module_used: {},
  settings_changed: { section: SETTINGS_SECTIONS },
} as const satisfies EventSpecs

type ValueOf<S> = S extends 'boolean' ? boolean : S extends readonly (infer Word)[] ? Word : number
type PropsOf<E> = { -readonly [K in keyof E]: ValueOf<E[K]> }

export type RelayFactName = keyof typeof RELAY_FACTS
export type UiEventName = keyof typeof UI_EVENTS
export type EventName = RelayFactName | UiEventName
export type RelayFactProps<N extends RelayFactName> = PropsOf<(typeof RELAY_FACTS)[N]>
export type UiEventProps<N extends UiEventName> = PropsOf<(typeof UI_EVENTS)[N]>
export type ScreenRoute = (typeof SCREEN_ROUTES)[number]

/** How the action arrived: a browser, the desktop app's window onto this relay, or the connector on a machine. */
export type Surface = 'web' | 'desktop' | 'cli'

export const UI_EVENTS_PATH = '/api/telemetry/events'
/** Events the endpoint reads from one request; the page never sends more. */
export const MAX_UI_EVENTS_PER_REQUEST = 20

export interface CheckedUiEvent {
  name: UiEventName
  properties: Record<string, PropValue>
}

function fits(spec: PropSpec, value: unknown): value is PropValue {
  if (spec === 'boolean') return typeof value === 'boolean'
  if ('min' in spec) return typeof value === 'number' && Number.isInteger(value) && value >= spec.min && value <= spec.max
  return typeof value === 'string' && spec.includes(value)
}

/**
 * A UI event as the relay will forward it: null for a name that is not on the
 * list, and otherwise only the listed properties whose values fit. Anything
 * else in the input is dropped.
 */
export function checkUiEvent(name: unknown, properties: unknown): CheckedUiEvent | null {
  if (typeof name !== 'string' || !Object.hasOwn(UI_EVENTS, name)) return null
  const specs: Record<string, PropSpec> = UI_EVENTS[name as UiEventName]
  const given = properties && typeof properties === 'object' && !Array.isArray(properties)
    ? properties as Record<string, unknown>
    : {}
  const checked: Record<string, PropValue> = {}
  for (const [key, spec] of Object.entries(specs)) {
    const value = Object.hasOwn(given, key) ? given[key] : undefined
    if (fits(spec, value)) checked[key] = value
  }
  return { name: name as UiEventName, properties: checked }
}
