/**
 * Prompt routing and tool approval logic extracted from SessionManager.
 *
 * Handles:
 * - Tool approval requests (PreToolUse hook path)
 * - Control request handling (abort/interrupt/auth via control_request path)
 * - Pending prompt tracking (pendingToolApprovals, pendingControlRequests)
 * - Auto-approval resolution (registry, session allowedTools, headless)
 * - Prompt UI message construction and broadcast
 */

import { randomUUID } from 'crypto'
import fs from 'fs'
import path from 'path'
import { ApprovalManager } from './approval-manager.js'
import type { CodingProcess } from './coding-process.js'
import type { PromptQuestion, Session, WsServerMessage } from './types.js'
import { jsonParse } from './json-parse.js'
import { approvalSegments, isHarmlessSegment, unwrapShellCommand } from './shell-command.js'

/** Dependencies injected by SessionManager so PromptRouter can interact with session state. */
export interface PromptRouterDeps {
  getSession(id: string): Session | undefined
  allSessions(): Iterable<Session>
  broadcast(session: Session, msg: WsServerMessage): void
  addToHistory(session: Session, msg: WsServerMessage): void
  globalBroadcast(msg: WsServerMessage): void
  approvalManager: ApprovalManager
  promptListeners: Array<(sessionId: string, promptType: 'permission' | 'question', toolName: string | undefined, requestId: string | undefined) => void>
  /** Notified after a pending prompt is removed — answered, auto-approved, or timed out. */
  promptResolvedListeners?: Array<(sessionId: string, requestId: string) => void>
  /** Called after the user approves a plan, so the session can transition out of plan mode. */
  onPlanApproved(session: Session): void
}

/** Whether a prompt response reached anything; `reason` is shown to whoever sent it. */
export type PromptResponseOutcome = { delivered: true } | { delivered: false; reason: string }

const DELIVERED: PromptResponseOutcome = { delivered: true }

/**
 * The same tool call seen by both approval paths (the PreToolUse hook and
 * the CLI's can_use_tool): same tool and same input. Matching on the tool
 * name alone would let one pending prompt approve a different call.
 */
function sameCall(pending: { toolName: string; toolInput: Record<string, unknown> }, toolName: string, toolInput: Record<string, unknown>): boolean {
  if (pending.toolName !== toolName) return false
  if (toolName === 'Bash') return unwrapShellCommand(String(pending.toolInput.command ?? '')) === unwrapShellCommand(String(toolInput.command ?? ''))
  return JSON.stringify(pending.toolInput) === JSON.stringify(toolInput)
}

export class PromptRouter {
  private deps: PromptRouterDeps

  constructor(deps: PromptRouterDeps) {
    this.deps = deps
  }

  // ---------------------------------------------------------------------------
  // Pending prompts query
  // ---------------------------------------------------------------------------

  /** Get all sessions that have pending prompts (waiting for approval or answer). */
  getPendingPrompts(): Array<{
    sessionId: string
    sessionName: string
    source: string
    prompts: Array<{ requestId: string; promptType: 'permission' | 'question'; toolName: string; toolInput: Record<string, unknown> }>
  }> {
    const results: Array<{
      sessionId: string
      sessionName: string
      source: string
      prompts: Array<{ requestId: string; promptType: 'permission' | 'question'; toolName: string; toolInput: Record<string, unknown> }>
    }> = []

    for (const session of this.deps.allSessions()) {
      const prompts: Array<{ requestId: string; promptType: 'permission' | 'question'; toolName: string; toolInput: Record<string, unknown> }> = []

      for (const [reqId, pending] of session.pendingToolApprovals) {
        prompts.push({
          requestId: reqId,
          promptType: pending.toolName === 'AskUserQuestion' ? 'question' : 'permission',
          toolName: pending.toolName,
          toolInput: pending.toolInput,
        })
      }
      for (const [reqId, pending] of session.pendingControlRequests) {
        prompts.push({
          requestId: reqId,
          promptType: pending.toolName === 'AskUserQuestion' ? 'question' : 'permission',
          toolName: pending.toolName,
          toolInput: pending.toolInput,
        })
      }

      if (prompts.length > 0) {
        results.push({ sessionId: session.id, sessionName: session.name, source: session.source, prompts })
      }
    }
    return results
  }

  // ---------------------------------------------------------------------------
  // Event handlers (wired by SessionManager in wireClaudeEvents)
  // ---------------------------------------------------------------------------

  /** Handle a Claude process 'prompt' event. */
  onPromptEvent(
    session: Session,
    promptType: 'permission' | 'question',
    question: string,
    options: Array<{ label: string; value: string; description?: string }>,
    multiSelect: boolean | undefined,
    toolName: string | undefined,
    toolInput: Record<string, unknown> | undefined,
    requestId: string | undefined,
    questions: PromptQuestion[] | undefined,
  ): void {
    const promptMsg: WsServerMessage = {
      type: 'prompt',
      promptType,
      question,
      options,
      multiSelect,
      toolName,
      toolInput,
      requestId,
      ...(questions ? { questions } : {}),
    }
    if (requestId) {
      session.pendingControlRequests.set(requestId, { requestId, toolName: 'AskUserQuestion', toolInput: toolInput || {}, promptMsg })
    }
    this.deps.broadcast(session, promptMsg)

    // Notify prompt listeners (orchestrator, child monitor, etc.)
    for (const listener of this.deps.promptListeners) {
      try { listener(session.id, promptType, toolName, requestId) } catch { /* listener error */ }
    }
  }

  /** Handle a Claude process 'control_request' event. */
  onControlRequestEvent(
    cp: CodingProcess,
    session: Session,
    sessionId: string,
    requestId: string,
    toolName: string,
    toolInput: Record<string, unknown>,
  ): void {
    if (typeof requestId !== 'string' || !/^[\w-]{1,64}$/.test(requestId)) {
      console.warn(`[control_request] Rejected invalid requestId: ${JSON.stringify(requestId)}`)
      return
    }
    console.log(`[control_request] session=${sessionId} tool=${toolName} requestId=${requestId}`)
    // Show and remember the command the user would recognise, not the
    // harness wrapper (`/bin/bash -lc '…'`).
    if (toolName === 'Bash' && typeof toolInput.command === 'string') {
      toolInput = { ...toolInput, command: unwrapShellCommand(toolInput.command) }
    }

    const autoResult = this.resolveAutoApproval(session, toolName, toolInput)
    if (autoResult === 'planDeny') {
      console.log(`[control_request] denied (plan mode active): ${toolName}`)
      cp.sendControlResponse(requestId, 'deny', undefined, PromptRouter.PLAN_MODE_DENY_MESSAGE)
      return
    }
    if (autoResult !== 'prompt') {
      console.log(`[control_request] auto-approved (${autoResult}): ${toolName}`)
      cp.sendControlResponse(requestId, 'allow')
      return
    }

    // Prevent double-gating: if a PreToolUse hook is already handling approval
    // for this tool, auto-approve the control_request to avoid duplicate entries.
    for (const pending of session.pendingToolApprovals.values()) {
      if (sameCall(pending, toolName, toolInput)) {
        console.log(`[control_request] auto-approving ${toolName} (PreToolUse hook already handling approval)`)
        cp.sendControlResponse(requestId, 'allow')
        return
      }
    }

    const question = this.summarizeToolPermission(toolName, toolInput)
    const neverAutoApprove = ApprovalManager.NEVER_AUTO_APPROVE_TOOLS.has(toolName)
    const options = [
      { label: 'Allow', value: 'allow' },
      ...(!neverAutoApprove ? [{ label: 'Always Allow', value: 'always_allow' }] : []),
      { label: 'Deny', value: 'deny' },
    ]
    const promptMsg: WsServerMessage = {
      type: 'prompt',
      promptType: 'permission',
      question,
      options,
      toolName,
      toolInput,
      requestId,
    }
    session.pendingControlRequests.set(requestId, { requestId, toolName, toolInput, promptMsg })

    if (session.clients.size > 0) {
      this.deps.broadcast(session, promptMsg)
    } else {
      console.log(`[control_request] no clients connected, waiting for client to join: ${toolName}`)
      this.deps.globalBroadcast({
        ...promptMsg,
        sessionId,
        sessionName: session.name,
      })
    }

    // Notify prompt listeners (orchestrator, child monitor, etc.)
    for (const listener of this.deps.promptListeners) {
      try { listener(sessionId, 'permission', toolName, requestId) } catch { /* listener error */ }
    }
  }

  // ---------------------------------------------------------------------------
  // Prompt response routing
  // ---------------------------------------------------------------------------

  /**
   * Route a user's prompt response to the correct handler: pending tool approval
   * (from PermissionRequest hook), pending control request (from control_request
   * fallback path), or plain message fallback.
   *
   * Returns why a response went nowhere, so the caller can tell the client
   * that sent it (which has already dismissed its prompt and is showing the
   * agent as busy).
   */
  sendPromptResponse(sessionId: string, value: string | string[], requestId?: string): PromptResponseOutcome {
    const session = this.deps.getSession(sessionId)
    if (!session) return { delivered: false, reason: 'The session no longer exists, so the response was not sent.' }
    session._lastActivityAt = Date.now()

    // Check for pending tool approval from PreToolUse hook
    if (!requestId) {
      const totalPending = session.pendingToolApprovals.size + session.pendingControlRequests.size
      if (totalPending === 1) {
        // Exactly one pending prompt — safe to infer the target
        const soleApproval = session.pendingToolApprovals.size === 1
          ? session.pendingToolApprovals.values().next().value
          : undefined
        if (soleApproval) {
          console.warn(`[prompt_response] no requestId, routing to sole pending tool approval: ${soleApproval.toolName}`)
          this.resolveToolApproval(session, soleApproval, value)
          return DELIVERED
        }
        const soleControl = session.pendingControlRequests.size === 1
          ? session.pendingControlRequests.values().next().value
          : undefined
        if (soleControl) {
          console.warn(`[prompt_response] no requestId, routing to sole pending control request: ${soleControl.toolName}`)
          requestId = soleControl.requestId
        }
      } else if (totalPending > 1) {
        console.warn(`[prompt_response] no requestId with ${totalPending} pending prompts — rejecting to prevent misrouted response`)
        return { delivered: false, reason: 'Prompt response could not be routed: multiple prompts pending. Please refresh and try again.' }
      } else {
        console.warn(`[prompt_response] no requestId, no pending prompts — forwarding as user message`)
      }
    }
    const approval = requestId ? session.pendingToolApprovals.get(requestId) : undefined
    if (approval) {
      this.resolveToolApproval(session, approval, value)
      return DELIVERED
    }

    if (!session.claudeProcess?.isAlive()) {
      return { delivered: false, reason: 'The agent is not running, so the response was not sent.' }
    }

    // Find matching pending control request
    const pending = requestId ? session.pendingControlRequests.get(requestId) : undefined

    if (pending) {
      session.pendingControlRequests.delete(pending.requestId)
      // Dismiss prompt on all other clients viewing this session
      this.dismissPrompt(session, pending.requestId)

      if (pending.toolName === 'AskUserQuestion') {
        this.handleAskUserQuestion(session, pending, value)
      } else {
        this.sendControlResponseForRequest(session, pending, value)
      }
    } else if (requestId) {
      // An answer to a prompt that was already settled (answered elsewhere,
      // timed out, or never existed). Delivering it as a message would let
      // an "approval" become an arbitrary prompt, so it goes nowhere.
      console.warn(`[prompt_response] requestId ${requestId} matches no pending prompt — dropping`)
      return { delivered: false, reason: 'That prompt was already answered or has expired, so the response was not sent.' }
    } else {
      // Fallback: no prompt at all, send as plain user message
      const answer = Array.isArray(value) ? value.join(', ') : value
      session.claudeProcess.sendMessage(answer)
    }
    return DELIVERED
  }

  // ---------------------------------------------------------------------------
  // Tool approval (PreToolUse hook path)
  // ---------------------------------------------------------------------------

  /**
   * Called by the PermissionRequest hook HTTP endpoint. Sends a prompt to clients
   * and returns a Promise that resolves when the user approves/denies.
   */
  requestToolApproval(sessionId: string, toolName: string, toolInput: Record<string, unknown>): Promise<{ allow: boolean; always: boolean; answer?: string }> {
    const session = this.deps.getSession(sessionId)
    if (!session) {
      console.log(`[tool-approval] session not found: ${sessionId}`)
      return Promise.resolve({ allow: false, always: false })
    }

    const autoResult = this.resolveAutoApproval(session, toolName, toolInput)
    if (autoResult === 'planDeny') {
      console.log(`[tool-approval] denied (plan mode active): ${toolName}`)
      return Promise.resolve({ allow: false, always: false, answer: PromptRouter.PLAN_MODE_DENY_MESSAGE })
    }
    if (autoResult === 'readOnly') {
      console.log(`[tool-approval] auto-approved (read-only in project): ${toolName}`)
      return Promise.resolve({ allow: true, always: false })
    }
    if (autoResult === 'permissionMode') {
      console.log(`[tool-approval] auto-approved (permissionMode=${session.permissionMode}): ${toolName}`)
      return Promise.resolve({ allow: true, always: false })
    }
    if (autoResult === 'registry') {
      console.log(`[tool-approval] auto-approved (registry): ${toolName}`)
      return Promise.resolve({ allow: true, always: true })
    }
    if (autoResult === 'session') {
      console.log(`[tool-approval] auto-approved (session allowedTools): ${toolName}`)
      return Promise.resolve({ allow: true, always: false })
    }
    if (autoResult === 'headless') {
      console.log(`[tool-approval] auto-approved (headless ${session.source}): ${toolName}`)
      return Promise.resolve({ allow: true, always: false })
    }

    // Agent child sessions with no browser client: register the prompt and
    // continue — the orchestrator is notified via promptListeners and can
    // approve/deny through the API. The 5-minute approval timeout below is
    // the backstop deny if nobody (orchestrator or user) responds.

    console.log(`[tool-approval] requesting approval: session=${sessionId} tool=${toolName} clients=${session.clients.size}`)

    // ExitPlanMode: route through PlanManager state machine for plan-specific
    // approval UI. The hook blocks until we resolve the promise.
    if (toolName === 'ExitPlanMode') {
      return this.handleExitPlanModeApproval(session, sessionId)
    }

    // Prevent double-gating: if a control_request already created a pending
    // entry for this tool, auto-approve the control_request and let the hook
    // take over as the sole approval gate.
    for (const [reqId, pending] of session.pendingControlRequests) {
      if (sameCall(pending, toolName, toolInput)) {
        console.log(`[tool-approval] auto-approving control_request for ${toolName} (PreToolUse hook taking over)`)
        session.claudeProcess?.sendControlResponse(reqId, 'allow')
        session.pendingControlRequests.delete(reqId)
        this.dismissPrompt(session, reqId)
        break
      }
    }

    // AskUserQuestion: show a question prompt and collect the answer text,
    // rather than a permission prompt with Allow/Deny buttons.
    const isQuestion = toolName === 'AskUserQuestion'

    return new Promise<{ allow: boolean; always: boolean; answer?: string }>((resolve) => {
      // Holder lets wrappedResolve reference the timeout before it's assigned
      const timer: { id: ReturnType<typeof setTimeout> | null } = { id: null }

      const wrappedResolve = (result: { allow: boolean; always: boolean; answer?: string }) => {
        if (timer.id) clearTimeout(timer.id)
        resolve(result)
      }

      const approvalRequestId = randomUUID()

      // Timeout to prevent leaked promises if client disconnects after prompt is sent
      timer.id = setTimeout(() => {
        if (session.pendingToolApprovals.has(approvalRequestId)) {
          console.log(`[tool-approval] timed out for ${toolName}`)
          session.pendingToolApprovals.delete(approvalRequestId)
          // Dismiss the stale prompt in all clients so they don't inject
          // "allow"/"deny" as plain text after the timeout
          this.dismissPrompt(session, approvalRequestId)
          this.notifyAutoDeny(session, `Approval request for ${toolName} timed out after 5 minutes and was automatically denied.`)
          resolve({ allow: false, always: false })
        }
      }, 300_000) // 5 min for all approval types

      let promptMsg: WsServerMessage
      if (isQuestion) {
        // AskUserQuestion: extract structured questions from toolInput.questions
        const rawQuestions = toolInput.questions as Array<{ question: string; options?: Array<{ label: string; description?: string }>; multiSelect?: boolean; header?: string }> | undefined
        const structuredQuestions = Array.isArray(rawQuestions)
          ? rawQuestions.map(q => ({
            question: q.question,
            header: q.header,
            multiSelect: q.multiSelect ?? false,
            options: (q.options || []).map((opt: { label: string; value?: string; description?: string }) => ({
              label: opt.label,
              value: opt.value ?? opt.label,
              description: opt.description,
            })),
          }))
          : undefined
        const firstQ = structuredQuestions?.[0]
        promptMsg = {
          type: 'prompt',
          promptType: 'question',
          question: firstQ?.question || 'Answer the question',
          options: firstQ?.options || [],
          multiSelect: firstQ?.multiSelect,
          toolName,
          toolInput,
          requestId: approvalRequestId,
          ...(structuredQuestions ? { questions: structuredQuestions } : {}),
        }
      } else {
        const question = this.summarizeToolPermission(toolName, toolInput)
        const approvePattern = this.deps.approvalManager.derivePattern(toolName, toolInput)
        const neverAutoApprove = ApprovalManager.NEVER_AUTO_APPROVE_TOOLS.has(toolName)
        const options = [
          { label: 'Allow', value: 'allow' },
          ...(!neverAutoApprove ? [{ label: 'Always Allow', value: 'always_allow' }] : []),
          { label: 'Deny', value: 'deny' },
        ]
        promptMsg = {
          type: 'prompt',
          promptType: 'permission',
          question,
          options,
          toolName,
          toolInput,
          requestId: approvalRequestId,
          ...(approvePattern ? { approvePattern } : {}),
        }
      }

      session.pendingToolApprovals.set(approvalRequestId, { resolve: wrappedResolve, toolName, toolInput, requestId: approvalRequestId, promptMsg })

      if (session.clients.size > 0) {
        this.deps.broadcast(session, promptMsg)
      } else {
        // No clients connected — DON'T auto-deny. Instead, wait for a client
        // to join this session (the prompt will be re-broadcast in join()).
        console.log(`[tool-approval] no clients connected, waiting for client to join (timeout 300s): ${toolName}`)
        this.deps.globalBroadcast({
          ...promptMsg,
          sessionId,
          sessionName: session.name,
        })
      }

      // Notify prompt listeners (orchestrator, child monitor, etc.)
      for (const listener of this.deps.promptListeners) {
        try { listener(sessionId, isQuestion ? 'question' : 'permission', toolName, approvalRequestId) } catch { /* listener error */ }
      }
    })
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  /**
   * Dismiss a resolved prompt on every client and tell resolution listeners
   * (e.g. the child monitor, which resumes a child's working clock).
   */
  private dismissPrompt(session: Session, requestId: string): void {
    this.deps.broadcast(session, { type: 'prompt_dismiss', requestId })
    for (const listener of this.deps.promptResolvedListeners ?? []) {
      try { listener(session.id, requestId) } catch { /* listener error */ }
    }
  }

  /**
   * Surface an automatic denial to the user as a visible system message
   * (broadcast + history), so silent timeouts/disconnect denials are explained.
   */
  private notifyAutoDeny(session: Session, text: string): void {
    const msg: WsServerMessage = { type: 'system_message', subtype: 'error', text }
    this.deps.addToHistory(session, msg)
    this.deps.broadcast(session, msg)
    // Nobody saw it happen; the next client to join is told (SessionManager.join).
    if (session.clients.size === 0) {
      session._missedAutoDenials = [...(session._missedAutoDenials ?? []), text].slice(-20)
    }
  }

  /** Decode the allow/deny/always/pattern intent from a prompt response value. */
  private decodeApprovalValue(value: string | string[]): { isDeny: boolean; isAlwaysAllow: boolean; isApprovePattern: boolean } {
    const first = Array.isArray(value) ? value[0] : value
    return {
      isDeny: first === 'deny',
      isAlwaysAllow: first === 'always_allow',
      isApprovePattern: first === 'approve_pattern',
    }
  }

  /** Resolve a pending PreToolUse hook approval and update auto-approval registries. */
  private resolveToolApproval(
    session: Session,
    approval: { resolve: (r: { allow: boolean; always: boolean; answer?: string }) => void; toolName: string; toolInput: Record<string, unknown>; requestId: string },
    value: string | string[],
  ): void {
    // AskUserQuestion: the value IS the user's answer, not a permission decision
    if (approval.toolName === 'AskUserQuestion') {
      const answer = Array.isArray(value) ? value.join(', ') : value
      console.log(`[tool-approval] resolving AskUserQuestion: answer=${answer.slice(0, 100)}`)
      approval.resolve({ allow: true, always: false, answer })
      session.pendingToolApprovals.delete(approval.requestId)
      this.dismissPrompt(session, approval.requestId)
      return
    }

    // ExitPlanMode: route through PlanManager for state tracking.
    if (approval.toolName === 'ExitPlanMode') {
      const first = Array.isArray(value) ? value[0] : value
      const isDeny = first === 'deny'
      if (isDeny) {
        const feedback = Array.isArray(value) && value.length > 1 ? value[1] : undefined
        const reason = session.planManager.deny(approval.requestId, feedback)
        console.log(`[plan-approval] denied: ${reason}`)
        approval.resolve({ allow: false, always: false, answer: reason || undefined })
      } else {
        session.planManager.approve(approval.requestId)
        console.log(`[plan-approval] approved`)
        approval.resolve({ allow: true, always: false })
        // Transition the session out of plan mode (plan → acceptEdits) so the
        // implementation phase doesn't prompt on every file edit and process
        // restarts don't re-enter plan mode mid-implementation.
        this.deps.onPlanApproved(session)
      }
      session.pendingToolApprovals.delete(approval.requestId)
      this.dismissPrompt(session, approval.requestId)
      return
    }

    const { isDeny, isAlwaysAllow, isApprovePattern } = this.decodeApprovalValue(value)

    if (isAlwaysAllow && !isDeny) {
      this.deps.approvalManager.saveAlwaysAllow(session.groupDir ?? session.workingDir, approval.toolName, approval.toolInput)
    }
    if (isApprovePattern && !isDeny) {
      this.deps.approvalManager.savePatternApproval(session.groupDir ?? session.workingDir, approval.toolName, approval.toolInput)
    }

    console.log(`[tool-approval] resolving: allow=${!isDeny} always=${isAlwaysAllow} pattern=${isApprovePattern} tool=${approval.toolName}`)
    approval.resolve({ allow: !isDeny, always: isAlwaysAllow || isApprovePattern })
    session.pendingToolApprovals.delete(approval.requestId)
    this.dismissPrompt(session, approval.requestId)
  }

  /**
   * Handle ExitPlanMode approval through PlanManager.
   */
  private handleExitPlanModeApproval(session: Session, sessionId: string): Promise<{ allow: boolean; always: boolean; answer?: string }> {
    const reviewId = session.planManager.onExitPlanModeRequested()
    if (!reviewId) {
      console.log(`[plan-approval] ExitPlanMode but PlanManager not in planning state, allowing`)
      return Promise.resolve({ allow: true, always: false })
    }

    return new Promise<{ allow: boolean; always: boolean; answer?: string }>((resolve) => {
      const timer: { id: ReturnType<typeof setTimeout> | null } = { id: null }

      const wrappedResolve = (result: { allow: boolean; always: boolean; answer?: string }) => {
        if (timer.id) clearTimeout(timer.id)
        resolve(result)
      }

      // Timeout: auto-deny after 5 minutes to prevent leaked promises
      timer.id = setTimeout(() => {
        if (session.pendingToolApprovals.has(reviewId)) {
          console.log(`[plan-approval] timed out, auto-denying`)
          session.pendingToolApprovals.delete(reviewId)
          session.planManager.deny(reviewId)
          this.dismissPrompt(session, reviewId)
          this.notifyAutoDeny(session, 'Plan approval request timed out after 5 minutes — the plan was automatically rejected.')
          resolve({ allow: false, always: false })
        }
      }, 300_000)

      const promptMsg: WsServerMessage = {
        type: 'prompt',
        promptType: 'permission',
        question: 'Approve plan and start implementation?',
        options: [
          { label: 'Approve', value: 'allow' },
          { label: 'Reject', value: 'deny' },
        ],
        toolName: 'ExitPlanMode',
        requestId: reviewId,
      }

      session.pendingToolApprovals.set(reviewId, {
        resolve: wrappedResolve,
        toolName: 'ExitPlanMode',
        toolInput: {},
        requestId: reviewId,
        promptMsg,
      })

      this.deps.broadcast(session, promptMsg)

      if (session.clients.size === 0) {
        this.deps.globalBroadcast({ ...promptMsg, sessionId, sessionName: session.name })
      }

      for (const listener of this.deps.promptListeners) {
        try { listener(sessionId, 'permission', 'ExitPlanMode', reviewId) } catch { /* listener error */ }
      }
    })
  }

  /**
   * Send an AskUserQuestion control response, mapping the user's answer(s) into
   * the structured answers map the tool expects.
   */
  private handleAskUserQuestion(
    session: Session,
    pending: { requestId: string; toolInput: Record<string, unknown> },
    value: string | string[],
  ): void {
    const questions = pending.toolInput?.questions as Array<{ question: string }> | undefined
    const updatedInput: Record<string, unknown> = { ...pending.toolInput }

    let answers: Record<string, string> = {}
    if (typeof value === 'string') {
      // Try parsing as JSON answers map (multi-question flow)
      try {
        const parsed: unknown = jsonParse(value)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          answers = parsed as Record<string, string>
        } else if (Array.isArray(questions) && questions.length > 0) {
          answers[questions[0].question] = value
        }
      } catch {
        // Plain string answer — map to first question
        if (Array.isArray(questions) && questions.length > 0) {
          answers[questions[0].question] = value
        }
      }
    } else if (Array.isArray(value) && Array.isArray(questions) && questions.length > 0) {
      // Array of answers — map to first question (multi-select single question)
      answers[questions[0].question] = value.join(', ')
    }

    updatedInput.answers = answers
    if (!session.claudeProcess?.isAlive()) return
    session.claudeProcess.sendControlResponse(pending.requestId, 'allow', updatedInput)
  }

  /** Send a permission control response (allow/always_allow/approve_pattern/deny). */
  private sendControlResponseForRequest(
    session: Session,
    pending: { requestId: string; toolName: string; toolInput: Record<string, unknown> },
    value: string | string[],
  ): void {
    const { isDeny, isAlwaysAllow, isApprovePattern } = this.decodeApprovalValue(value)

    if (isAlwaysAllow) {
      this.deps.approvalManager.saveAlwaysAllow(session.groupDir ?? session.workingDir, pending.toolName, pending.toolInput)
    }
    if (isApprovePattern) {
      this.deps.approvalManager.savePatternApproval(session.groupDir ?? session.workingDir, pending.toolName, pending.toolInput)
    }

    // 'allow_always' lets providers persist the grant natively (OpenCode maps
    // it to its 'always' reply; Claude treats it as a plain allow — Codekin's
    // ApprovalManager handles persistence there).
    const behavior = isDeny ? 'deny' : isAlwaysAllow ? 'allow_always' : 'allow'
    if (!session.claudeProcess?.isAlive()) return
    session.claudeProcess.sendControlResponse(pending.requestId, behavior)
  }

  /**
   * Check if a tool invocation can be auto-approved without prompting the user.
   * Returns 'registry' if matched by auto-approval rules, 'session' if matched
   * by the session's allowedTools list, 'headless' if the session has no clients
   * and is a non-interactive source, or 'prompt' if the user needs to decide.
   */
  /** Tools that are controlled by permission mode rather than per-tool approval. */
  private static readonly FILE_TOOLS = new Set(['Read', 'Write', 'Edit', 'Glob', 'Grep', 'NotebookEdit'])

  /** Permission modes that auto-approve file-editing tools. */
  private static readonly EDIT_MODES = new Set(['acceptEdits', 'bypassPermissions', 'dangerouslySkipPermissions'])

  /** Permission modes in which every tool runs without asking. */
  private static readonly BYPASS_MODES = new Set(['bypassPermissions', 'dangerouslySkipPermissions'])

  /** Tools that are a question to the user, not a permission: asked in every mode. */
  private static readonly USER_INTERACTION_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode'])

  /** Read-only tools that are safe in every permission mode (including plan). */
  private static readonly READ_ONLY_TOOLS = new Set(['Read', 'Glob', 'Grep'])

  /** File-mutating tools that must be denied (not prompted) while plan mode is active. */
  private static readonly WRITE_TOOLS = new Set(['Write', 'Edit', 'NotebookEdit'])

  /** Denial reason sent back to Claude when a write tool is blocked during planning. */
  static readonly PLAN_MODE_DENY_MESSAGE =
    'Plan mode is active — file modifications are blocked until the plan is approved. Present your plan with ExitPlanMode first.'

  /** True while the session is in plan mode (by permission mode or active plan state machine). */
  private isPlanModeActive(session: Session): boolean {
    return session.permissionMode === 'plan' || session.planManager.state !== 'idle'
  }

  /**
   * True if the tool input's target path resolves inside the session's working
   * directory, its group repo, or a folder attached to it. Inputs without a path target the cwd and count
   * as in-project.
   */
  private isPathInProject(session: Session, toolInput: Record<string, unknown>): boolean {
    const raw = toolInput.file_path ?? toolInput.notebook_path ?? toolInput.path
    if (raw === undefined || raw === null) return true // defaults to cwd
    if (typeof raw !== 'string') return false
    // Compare real paths: `repo/link/x` with `link → /elsewhere` is outside.
    const resolved = PromptRouter.realPath(path.resolve(session.workingDir, raw))
    if (resolved === null) return false
    const roots = [session.workingDir, session.groupDir, ...(session.addDirs ?? [])]
      .filter((r): r is string => !!r)
      .map(r => PromptRouter.realPath(path.resolve(r)))
      .filter((r): r is string => r !== null)
    return roots.some(root => resolved === root || resolved.startsWith(root.endsWith(path.sep) ? root : root + path.sep))
  }

  /**
   * The path with every symlink resolved. A path that doesn't exist yet (a
   * new file) resolves through its nearest existing parent. Null when that
   * can't be done safely — a dangling symlink, which a write would follow
   * to wherever it points, or an unreadable parent — so the caller asks.
   */
  private static realPath(absolute: string): string | null {
    const rest: string[] = []
    let current = absolute
    for (;;) {
      try {
        return path.join(fs.realpathSync.native(current), ...rest)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null
      }
      // Missing, unless it is a symlink whose target is missing.
      try { fs.lstatSync(current); return null } catch { /* really missing */ }
      const parent = path.dirname(current)
      if (parent === current) return null
      rest.unshift(path.basename(current))
      current = parent
    }
  }

  resolveAutoApproval(session: Session, toolName: string, toolInput: Record<string, unknown>): 'registry' | 'session' | 'headless' | 'permissionMode' | 'readOnly' | 'planDeny' | 'prompt' {
    // Plan mode is read-only: deny write tools outright instead of prompting,
    // so the user can't accidentally approve an edit during planning and
    // Claude gets a clear, parseable reason.
    if (PromptRouter.WRITE_TOOLS.has(toolName) && this.isPlanModeActive(session)) {
      return 'planDeny'
    }
    // Read-only tools on in-project paths are safe in every mode — without
    // this, plan mode (a research mode) prompts on every Glob/Grep.
    if (PromptRouter.READ_ONLY_TOOLS.has(toolName) && this.isPathInProject(session, toolInput)) {
      return 'readOnly'
    }
    // File tools are governed by permission mode, not per-tool approval.
    // The PreToolUse hook intercepts them before Claude's native permission
    // logic runs, so we must enforce permission mode here.
    // "Accept edits" covers edits inside the session's folders only, as in
    // Claude Code: a write elsewhere (~/.bashrc, another repo) is asked about.
    if (PromptRouter.FILE_TOOLS.has(toolName) && PromptRouter.EDIT_MODES.has(session.permissionMode ?? '')) {
      const anywhere = PromptRouter.BYPASS_MODES.has(session.permissionMode ?? '') || !PromptRouter.WRITE_TOOLS.has(toolName)
      if (anywhere || this.isPathInProject(session, toolInput)) return 'permissionMode'
    }
    // Bypass modes accept every tool. The PreToolUse hook asks here before
    // Claude's own permission logic runs, so the mode is enforced here too:
    // the hook only knows the mode the process was started with.
    if (PromptRouter.BYPASS_MODES.has(session.permissionMode ?? '') && !PromptRouter.USER_INTERACTION_TOOLS.has(toolName) && !this.isPlanModeActive(session)) {
      return 'permissionMode'
    }
    if (toolName === 'Bash') {
      const bash = this.resolveBashApproval(session, toolInput)
      if (bash) return bash
    } else {
      if (this.deps.approvalManager.checkAutoApproval(session.groupDir ?? session.workingDir, toolName, toolInput)) {
        return 'registry'
      }
      if (session.allowedTools && this.matchesAllowedTools(session.allowedTools, toolName, toolInput)) {
        return 'session'
      }
    }
    // Agent child sessions: only auto-approve tools in their allowedTools list,
    // never blanket headless. This ensures AGENT_CHILD_ALLOWED_TOOLS is the
    // actual permission boundary, not just a hint for when a browser is open.
    if (session.clients.size === 0 && session.source === 'agent') {
      return 'prompt'
    }
    if (session.clients.size === 0 && (session.source === 'webhook' || session.source === 'workflow' || session.source === 'stepflow' || session.source === 'orchestrator')) {
      return 'headless'
    }
    return 'prompt'
  }

  /**
   * Bash auto-approval, one segment at a time. The command is unwrapped from
   * harness shell wrappers (Codex sends `/bin/bash -lc '<cmd>'`) and split on
   * control operators; every segment must be approved by the repo registry
   * or the session allowlist (`cd` needs no approval). A command that cannot
   * be split safely — substitution, redirection, subshells — only passes as
   * an exact "Always allow" match.
   */
  private resolveBashApproval(session: Session, toolInput: Record<string, unknown>): 'registry' | 'session' | null {
    const repo = session.groupDir ?? session.workingDir
    const raw = typeof toolInput.command === 'string' ? toolInput.command : ''
    const command = unwrapShellCommand(raw)
    if (this.deps.approvalManager.hasExactCommand(repo, command) || this.deps.approvalManager.hasExactCommand(repo, raw)) {
      return 'registry'
    }
    const segments = approvalSegments(raw)
    if (!segments) return null
    let viaRegistry = false
    for (const segment of segments) {
      if (isHarmlessSegment(segment)) continue
      const input = { ...toolInput, command: segment }
      if (this.deps.approvalManager.checkAutoApproval(repo, 'Bash', input)) { viaRegistry = true; continue }
      if (session.allowedTools && this.matchesAllowedTools(session.allowedTools, 'Bash', input)) continue
      return null
    }
    return viaRegistry ? 'registry' : 'session'
  }

  /**
   * Check if a tool invocation matches any of the session's allowedTools patterns.
   * Patterns follow Claude CLI format: 'ToolName' or 'ToolName(prefix:*)'.
   */
  private matchesAllowedTools(allowedTools: string[], toolName: string, toolInput: Record<string, unknown>): boolean {
    for (const pattern of allowedTools) {
      // Simple tool name match: 'WebFetch', 'Read', etc.
      if (pattern === toolName) return true

      // MCP prefix match: 'mcp__notes__*' (a whole server) or
      // 'mcp__notes__get_*'. Only MCP names take a wildcard, and only
      // after the server part, so a pattern can never cover built-in tools.
      if (pattern.endsWith('*') && /^mcp__[A-Za-z0-9_-]+__/.test(pattern)) {
        if (toolName.startsWith('mcp__') && toolName.startsWith(pattern.slice(0, -1))) return true
        continue
      }

      // Parameterized match: 'Bash(curl:*)' → toolName=Bash, command starts with 'curl'
      const match = pattern.match(/^(\w+)\(([^:]+):\*\)$/)
      if (match) {
        const [, patternTool, prefix] = match
        if (patternTool !== toolName) continue
        // For Bash, check command prefix
        if (toolName === 'Bash') {
          const cmd = String(toolInput.command || '').trimStart()
          if (cmd === prefix || cmd.startsWith(prefix + ' ')) return true
        }
      }
    }
    return false
  }

  /** Build a human-readable prompt string for a tool permission dialog. */
  summarizeToolPermission(toolName: string, toolInput: Record<string, unknown>): string {
    switch (toolName) {
      case 'Bash': {
        const cmd = String(toolInput.command || '')
        const firstLine = cmd.split('\n')[0]
        const display = firstLine.length < cmd.length ? `${firstLine}...` : cmd
        return `Allow Bash? \`$ ${display}\``
      }
      case 'Task':
        return `Allow Task? ${String(toolInput.description || toolName)}`
      case 'Read': {
        const filePath = String(toolInput.file_path || '')
        return `Allow Read? \`${filePath}\``
      }
      // OpenCode permission types — toolInput carries {permission, ...metadata, patterns}
      case 'external_directory': {
        const target = String(toolInput.filepath || toolInput.parentDir || '')
        const patterns = Array.isArray(toolInput.patterns) && toolInput.patterns.length
          ? ` (${(toolInput.patterns as unknown[]).map(String).join(', ')})`
          : ''
        return target
          ? `Allow access outside the project directory? \`${target}\`${patterns}`
          : `Allow access outside the project directory?${patterns}`
      }
      case 'doom_loop':
        return 'The agent appears to be repeating itself (possible loop). Allow it to continue?'
      default: {
        const patterns = Array.isArray(toolInput.patterns) && toolInput.patterns.length
          ? ` \`${(toolInput.patterns as unknown[]).map(String).join(', ')}\``
          : ''
        return `Allow ${toolName}?${patterns}`
      }
    }
  }
}
