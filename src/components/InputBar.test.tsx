// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { InputBar } from './InputBar'
import { resetPrefsForTest } from '../lib/prefs'
import type { PermissionMode } from '../types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let container: HTMLDivElement

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  container.remove()
})

describe('InputBar permission picker', () => {
  it('shows the current mode in the composer', async () => {
    await act(async () => {
      root.render(
        <InputBar
          onSendInput={vi.fn()} isWaiting={false} disabled={false} onEscape={vi.fn()}
          pendingFiles={[]} onAddFiles={vi.fn()} onRemoveFile={vi.fn()}
          sessionProvider="codex"
          currentPermissionMode="acceptEdits" onPermissionModeChange={vi.fn()}
        />,
      )
    })
    expect(container.textContent).toContain('Auto accept edits')
  })
})

describe('InputBar Shift+Tab mode cycling', () => {
  async function renderWith(mode: PermissionMode, onChange = vi.fn()) {
    await act(async () => {
      root.render(
        <InputBar
          onSendInput={vi.fn()} isWaiting={false} disabled={false} onEscape={vi.fn()}
          pendingFiles={[]} onAddFiles={vi.fn()} onRemoveFile={vi.fn()}
          currentPermissionMode={mode} onPermissionModeChange={onChange}
        />,
      )
    })
    return onChange
  }

  function shiftTab() {
    const textarea = container.querySelector('textarea')!
    const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    act(() => { textarea.dispatchEvent(event) })
    return event
  }

  afterEach(() => { resetPrefsForTest(); vi.restoreAllMocks() })

  it('switches to the next enabled mode and keeps focus in the field', async () => {
    resetPrefsForTest({ enabledPermissionModes: ['default', 'plan'] })
    const onChange = await renderWith('default')
    const event = shiftTab()
    expect(event.defaultPrevented).toBe(true)
    expect(onChange).toHaveBeenCalledWith('plan')
  })

  it('never lands on a dangerous mode, so it never has to ask', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const onChange = await renderWith('plan')  // every mode enabled (unset)
    shiftTab()
    expect(onChange).toHaveBeenCalledWith('default')
    await renderWith('acceptEdits', onChange)
    shiftTab()
    expect(onChange).toHaveBeenLastCalledWith('plan')
    expect(onChange.mock.calls.flat()).not.toContain('bypassPermissions')
    expect(onChange.mock.calls.flat()).not.toContain('dangerouslySkipPermissions')
    expect(confirm).not.toHaveBeenCalled()
  })

  it('steps out of a dangerous mode to the first safe one without asking', async () => {
    resetPrefsForTest({ enabledPermissionModes: ['plan', 'acceptEdits', 'bypassPermissions'] })
    const confirm = vi.spyOn(window, 'confirm')
    const onChange = await renderWith('bypassPermissions')
    shiftTab()
    expect(onChange).toHaveBeenCalledWith('acceptEdits')
    expect(confirm).not.toHaveBeenCalled()
  })

  it('does nothing when only dangerous modes are enabled besides the current one', async () => {
    resetPrefsForTest({ enabledPermissionModes: ['bypassPermissions', 'dangerouslySkipPermissions'] })
    const onChange = await renderWith('bypassPermissions')
    shiftTab()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('switches to a dangerous mode without a confirm, and explains it in a note', async () => {
    const confirm = vi.spyOn(window, 'confirm')
    const onChange = await renderWith('default')
    const item = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes(label))
    act(() => { container.querySelector<HTMLButtonElement>('button[title^="Permission mode:"]')!.click() })
    act(() => { item('Bypass permissions')!.click() })
    expect(confirm).not.toHaveBeenCalled()
    expect(onChange).toHaveBeenCalledWith('bypassPermissions')
    // The parent applies the change; the note shows once the session is in that mode.
    await renderWith('bypassPermissions', onChange)
    const note = container.querySelector('[role="dialog"][aria-label="Bypass permissions is on"]')
    expect(note?.textContent).toContain('red corner')
    act(() => { item('Got it')!.click() })
    expect(container.querySelector('[role="dialog"]')).toBeNull()
  })

  it('offers the way back to Default from the note', async () => {
    const onChange = await renderWith('default')
    const item = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes(label))
    act(() => { container.querySelector<HTMLButtonElement>('button[title^="Permission mode:"]')!.click() })
    act(() => { item('Skip permissions')!.click() })
    await renderWith('dangerouslySkipPermissions', onChange)
    act(() => { item('Switch to Default')!.click() })
    expect(onChange).toHaveBeenLastCalledWith('default')
    expect(container.querySelector('[role="dialog"]')).toBeNull()
  })

  it('marks the card with the danger tone in both dangerous modes only', async () => {
    await renderWith('plan')
    expect(container.querySelector('.composer-card')?.getAttribute('data-mode-tone')).toBe('plan')
    await renderWith('dangerouslySkipPermissions')
    expect(container.querySelector('.composer-card')?.getAttribute('data-mode-tone')).toBe('danger')
    await renderWith('bypassPermissions')
    expect(container.querySelector('.composer-card')?.getAttribute('data-mode-tone')).toBe('danger')
    // Arriving in a dangerous mode (a default, a restored session) shows the corner, not the note.
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    await renderWith('acceptEdits')
    expect(container.querySelector('.composer-card')?.hasAttribute('data-mode-tone')).toBe(false)
  })
})

describe('InputBar addressing Joe', () => {
  async function renderBar(props: Partial<Parameters<typeof InputBar>[0]> = {}) {
    const onSendInput = vi.fn()
    await act(async () => {
      root.render(
        <InputBar
          onSendInput={onSendInput} isWaiting={false} disabled={false} onEscape={vi.fn()}
          pendingFiles={[]} onAddFiles={vi.fn()} onRemoveFile={vi.fn()}
          joeName="Joe"
          {...props}
        />,
      )
    })
    return onSendInput
  }

  function type(text: string) {
    const textarea = container.querySelector('textarea')!
    return act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(textarea, text)
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  it('shows the recipient before sending', async () => {
    await renderBar()
    expect(container.querySelector('[role="status"]')).toBeNull()
    await type('@Joe run the security review every Monday')
    expect(container.querySelector('[role="status"]')?.textContent).toContain('To Agent Joe')
  })

  it('Ask Joe addresses the draft to Joe and back', async () => {
    await renderBar()
    await type('what are you monitoring?')
    const plus = () => container.querySelector('button[title="Attach, Canvas, skills, Joe"]') as HTMLButtonElement
    await act(async () => { plus().click() })
    const ask = container.querySelector('button[title="Ask Agent Joe"]') as HTMLButtonElement
    await act(async () => { ask.click() })
    expect(container.querySelector('textarea')!.value).toBe('@Joe what are you monitoring?')
    await act(async () => { plus().click() })
    const back = container.querySelector('button[title="Send to the coding agent instead"]') as HTMLButtonElement
    await act(async () => { back.click() })
    expect(container.querySelector('textarea')!.value).toBe('what are you monitoring?')
  })

  it('pauses ordinary messages while Joe controls the session, but still reaches Joe', async () => {
    const onSendInput = await renderBar({ lockedReason: 'Joe is coordinating this session.' })
    await type('keep going')
    const send = container.querySelector('button[title="Send (Enter)"]') as HTMLButtonElement
    expect(send.disabled).toBe(true)
    expect(container.textContent).toContain('Joe is coordinating this session.')
    await type('@Joe how is it going?')
    expect(send.disabled).toBe(false)
    await act(async () => { send.click() })
    expect(onSendInput).toHaveBeenCalledWith('@Joe how is it going?')
  })
})

describe('InputBar refocus on window return', () => {
  async function renderBar(props: Partial<Parameters<typeof InputBar>[0]> = {}) {
    await act(async () => {
      root.render(
        <InputBar
          onSendInput={vi.fn()} isWaiting={false} disabled={false} onEscape={vi.fn()}
          pendingFiles={[]} onAddFiles={vi.fn()} onRemoveFile={vi.fn()}
          {...props}
        />,
      )
    })
    const textarea = container.querySelector('textarea')!
    textarea.blur()
    return textarea
  }

  const returnToWindow = () => act(async () => { window.dispatchEvent(new Event('focus')) })

  it('focuses the composer when nothing else holds focus', async () => {
    const textarea = await renderBar()
    expect(document.activeElement).toBe(document.body)
    await returnToWindow()
    expect(document.activeElement).toBe(textarea)
  })

  it('leaves focus alone when another control has it', async () => {
    await renderBar()
    const other = document.createElement('input')
    container.appendChild(other)
    other.focus()
    await returnToWindow()
    expect(document.activeElement).toBe(other)
  })

  it('does not steal focus from an open dialog', async () => {
    const textarea = await renderBar()
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    container.appendChild(dialog)
    await returnToWindow()
    expect(document.activeElement).not.toBe(textarea)
  })

  it('does nothing on mobile', async () => {
    const textarea = await renderBar({ isMobile: true })
    await returnToWindow()
    expect(document.activeElement).not.toBe(textarea)
  })
})

describe('InputBar effort picker', () => {
  const models = [
    { id: 'claude-opus-5', label: 'Opus 5', efforts: [{ id: 'low' }, { id: 'high' }, { id: 'xhigh' }] },
    { id: 'glm', label: 'GLM' },
  ]

  async function renderBar(props: Partial<Parameters<typeof InputBar>[0]> = {}) {
    const onEffortChange = vi.fn()
    await act(async () => {
      root.render(
        <InputBar
          onSendInput={vi.fn()} isWaiting={false} disabled={false} onEscape={vi.fn()}
          pendingFiles={[]} onAddFiles={vi.fn()} onRemoveFile={vi.fn()}
          sessionProvider="claude"
          currentModel="claude-opus-5" onModelChange={vi.fn()} availableModels={models}
          currentEffort="high" onEffortChange={onEffortChange}
          {...props}
        />,
      )
    })
    return onEffortChange
  }

  const chip = () => container.querySelector('button[title*="change model, effort"]') as HTMLButtonElement
  const buttonByText = (text: string) =>
    Array.from(container.querySelectorAll('button')).find(b => b.textContent?.trim().startsWith(text)) as HTMLButtonElement

  it('names the effort on the chip and beside the model', async () => {
    await renderBar()
    expect(chip().textContent).toContain('High')
    await act(async () => { chip().click() })
    expect(buttonByText('Opus 5').textContent).toContain('High')
    // A model without effort control shows no level.
    expect(buttonByText('GLM').textContent).toBe('GLM')
  })

  it('picks a level from the Effort pane', async () => {
    const onEffortChange = await renderBar()
    await act(async () => { chip().click() })
    await act(async () => { buttonByText('Effort').click() })
    await act(async () => { buttonByText('Extra high').click() })
    expect(onEffortChange).toHaveBeenCalledWith('xhigh')
  })

  it('offers Default for a harness whose default is unknown', async () => {
    const onEffortChange = await renderBar()
    await act(async () => { chip().click() })
    await act(async () => { buttonByText('Effort').click() })
    await act(async () => { buttonByText('Default').click() })
    expect(onEffortChange).toHaveBeenCalledWith(null)
  })

  it('cycles effort with Mod+Shift+E', async () => {
    const onEffortChange = await renderBar()
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'E', shiftKey: true, metaKey: true, ctrlKey: true }))
    })
    // high → xhigh: the next level in the model's cycle.
    expect(onEffortChange).toHaveBeenCalledWith('xhigh')
  })

  it('hides the Effort row for models without effort control', async () => {
    await renderBar({ currentModel: 'glm' })
    await act(async () => { chip().click() })
    expect(buttonByText('Effort')).toBeUndefined()
    expect(container.textContent).not.toContain('Cycle effort')
  })
})

describe('InputBar Ctrl+C', () => {
  async function renderBar(props: Partial<Parameters<typeof InputBar>[0]> = {}) {
    const onSendInput = vi.fn()
    await act(async () => {
      root.render(
        <InputBar
          onSendInput={onSendInput} isWaiting={false} disabled={false} onEscape={vi.fn()}
          pendingFiles={[]} onAddFiles={vi.fn()} onRemoveFile={vi.fn()}
          {...props}
        />,
      )
    })
    return onSendInput
  }

  function pressCtrlC(text: string, selection: [number, number]) {
    const textarea = container.querySelector('textarea')!
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    setter.call(textarea, text)
    textarea.setSelectionRange(selection[0], selection[1])
    const event = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true })
    textarea.dispatchEvent(event)
    return event
  }

  it('stops the turn while the agent works, without sending anything', async () => {
    const onInterrupt = vi.fn()
    const onSendInput = await renderBar({ onInterrupt })
    const event = pressCtrlC('half a thought', [3, 3])
    expect(onInterrupt).toHaveBeenCalledTimes(1)
    expect(event.defaultPrevented).toBe(true)
    expect(onSendInput).not.toHaveBeenCalled()
  })

  it('copies instead when text is selected', async () => {
    const onInterrupt = vi.fn()
    await renderBar({ onInterrupt })
    const event = pressCtrlC('copy this', [0, 4])
    expect(onInterrupt).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  it('is left to the browser when the agent is idle', async () => {
    const onSendInput = await renderBar()
    const event = pressCtrlC('', [0, 0])
    expect(event.defaultPrevented).toBe(false)
    expect(onSendInput).not.toHaveBeenCalled()
  })
})

describe('InputBar stopping the agent', () => {
  async function renderBar(props: Partial<Parameters<typeof InputBar>[0]> = {}) {
    const onSendInput = vi.fn()
    const onEscape = vi.fn()
    await act(async () => {
      root.render(
        <InputBar
          onSendInput={onSendInput} isWaiting={false} disabled={false} onEscape={onEscape}
          pendingFiles={[]} onAddFiles={vi.fn()} onRemoveFile={vi.fn()}
          joeName="Joe"
          {...props}
        />,
      )
    })
    return { onSendInput, onEscape }
  }

  const stopButton = () => container.querySelector('button[aria-label="Stop the agent"]') as HTMLButtonElement | null

  function type(text: string) {
    const textarea = container.querySelector('textarea')!
    return act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(textarea, text)
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  function press(key: string) {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    return act(async () => { container.querySelector('textarea')!.dispatchEvent(event) }).then(() => event)
  }

  it('shows a Stop button only while the agent works', async () => {
    await renderBar()
    expect(stopButton()).toBeNull()
    const onInterrupt = vi.fn()
    await renderBar({ onInterrupt })
    await act(async () => { stopButton()!.click() })
    expect(onInterrupt).toHaveBeenCalledTimes(1)
  })

  it('Stop replaces Send while the composer is empty; typing brings Send back', async () => {
    const sendButton = () => container.querySelector('button[title="Send (Enter)"]')
    await renderBar({ onInterrupt: vi.fn() })
    expect(stopButton()).not.toBeNull()
    expect(sendButton()).toBeNull()
    await type('one more thing')
    expect(stopButton()).toBeNull()
    expect(sendButton()).not.toBeNull()
    await type('   ')
    expect(stopButton()).not.toBeNull()
  })

  it('Escape stops the agent while it works, and blurs otherwise', async () => {
    const onInterrupt = vi.fn()
    const { onEscape } = await renderBar({ onInterrupt })
    await press('Escape')
    expect(onInterrupt).toHaveBeenCalledTimes(1)
    expect(onEscape).not.toHaveBeenCalled()

    const idle = await renderBar()
    await press('Escape')
    expect(idle.onEscape).toHaveBeenCalledTimes(1)
  })

  it('a bare "stop" while the agent works stops it instead of queueing a message', async () => {
    const onInterrupt = vi.fn()
    const { onSendInput } = await renderBar({ onInterrupt })
    await type('Stop!')
    await press('Enter')
    expect(onInterrupt).toHaveBeenCalledTimes(1)
    expect(onSendInput).not.toHaveBeenCalled()
    expect(container.querySelector('textarea')!.value).toBe('')
  })

  it('sends "stop" as a message when idle, answering a prompt, or written to Joe', async () => {
    const idle = await renderBar()
    await type('stop')
    await press('Enter')
    expect(idle.onSendInput).toHaveBeenCalledWith('stop')

    const onInterrupt = vi.fn()
    const answering = await renderBar({ onInterrupt, isWaiting: true })
    await type('stop')
    await press('Enter')
    expect(answering.onSendInput).toHaveBeenCalledWith('stop')

    const joe = await renderBar({ onInterrupt })
    await type('@Joe stop')
    await press('Enter')
    expect(joe.onSendInput).toHaveBeenCalledWith('@Joe stop')
    expect(onInterrupt).not.toHaveBeenCalled()
  })

  it('a longer message mentioning stop is sent normally while the agent works', async () => {
    const onInterrupt = vi.fn()
    const { onSendInput } = await renderBar({ onInterrupt })
    await type('stop using tabs')
    await press('Enter')
    expect(onSendInput).toHaveBeenCalledWith('stop using tabs')
    expect(onInterrupt).not.toHaveBeenCalled()
  })
})

describe('InputBar draft agent picker', () => {
  const models = [
    { id: 'claude-opus-5', label: 'Opus 5', efforts: [{ id: 'low' }, { id: 'high' }] },
    { id: 'claude-sonnet-5', label: 'Sonnet 5' },
  ]

  async function renderDraft(onProviderChange = vi.fn()) {
    await act(async () => {
      root.render(
        <InputBar
          variant="draft"
          onSendInput={vi.fn()} isWaiting={false} disabled={false} onEscape={vi.fn()}
          pendingFiles={[]} onAddFiles={vi.fn()} onRemoveFile={vi.fn()}
          sessionProvider="claude" onProviderChange={onProviderChange}
          currentModel="claude-opus-5" onModelChange={vi.fn()} availableModels={models}
          currentEffort="high" onEffortChange={vi.fn()}
        />,
      )
    })
    const chip = container.querySelector('button[title*="choose the agent"]') as HTMLButtonElement
    await act(async () => { chip.click() })
    return onProviderChange
  }

  it('opens the composer at more than two lines', async () => {
    await renderDraft()
    expect(container.querySelector('textarea')!.classList.contains('composer-textarea-draft')).toBe(true)
  })

  it('lists the agents as one segmented row and the models below it', async () => {
    const onProviderChange = await renderDraft()
    const radios = Array.from(container.querySelectorAll('[role="radiogroup"][aria-label="Agent"] [role="radio"]'))
    expect(radios.map(r => r.textContent)).toEqual(['Claude', 'OpenCode', 'Codex', 'Grok', 'Gemini'])
    expect(radios[0].getAttribute('aria-checked')).toBe('true')
    // Every model is reachable without scrolling past the agents.
    const buttons = Array.from(container.querySelectorAll('button')).map(b => b.textContent ?? '')
    expect(buttons.some(t => t.startsWith('Sonnet 5'))).toBe(true)
    // The effort shortcut lives on the Effort row, not a footer of its own.
    expect(container.textContent).not.toContain('Cycle effort')
    await act(async () => { (radios[2] as HTMLButtonElement).click() })
    expect(onProviderChange).toHaveBeenCalledWith('codex', false)
  })
})

describe('InputBar session toolbar', () => {
  const models = [{ id: 'claude-opus-5', label: 'Opus 5', efforts: ['low', 'medium', 'high'] }]
  async function renderBar(props: Partial<Parameters<typeof InputBar>[0]> = {}) {
    const onPermissionModeChange = vi.fn()
    await act(async () => {
      root.render(
        <InputBar
          onSendInput={vi.fn()} isWaiting={false} disabled={false} onEscape={vi.fn()}
          pendingFiles={[]} onAddFiles={vi.fn()} onRemoveFile={vi.fn()}
          sessionProvider="claude" onProviderChange={vi.fn()}
          currentModel="claude-opus-5" onModelChange={vi.fn()} availableModels={models}
          currentPermissionMode="acceptEdits" onPermissionModeChange={onPermissionModeChange}
          joeName="Joe" skillGroups={[{ label: 'Repo', skills: [{ id: 's', name: 'review', description: 'Review', command: '/review' }] }] as never}
          {...props}
        />,
      )
    })
    return onPermissionModeChange
  }
  const chip = () => container.querySelector('button[title*="change model, effort, permissions"]') as HTMLButtonElement
  const byText = (text: string) => Array.from(container.querySelectorAll('button')).find(b => b.textContent?.trim().startsWith(text)) as HTMLButtonElement

  it('has three controls: +, the session chip and Send', async () => {
    await renderBar()
    expect(container.querySelector('button[title="Attach, Canvas, skills, Joe"]')).not.toBeNull()
    expect(chip()).not.toBeNull()
    expect(container.querySelector('button[title="Send (Enter)"]')).not.toBeNull()
    // Joe, skills and the separate permission chip are no longer toolbar buttons.
    expect(container.querySelector('button[title="Ask Agent Joe"]')).toBeNull()
    expect(container.querySelector('button[title="Claude Skills"]')).toBeNull()
    expect(container.querySelector('button[title^="Permission mode:"]')).toBeNull()
  })

  it('changes the permission mode from the session chip', async () => {
    const onChange = await renderBar()
    expect(chip().title).toMatch(/Permission mode: \w/)
    await act(async () => { chip().click() })
    await act(async () => { byText('Permissions').click() })
    await act(async () => { byText('Plan').click() })
    expect(onChange).toHaveBeenCalledWith('plan')
  })

  it('keeps a dangerous mode visible on the chip', async () => {
    await renderBar({ currentPermissionMode: 'bypassPermissions' })
    expect(chip().textContent).toContain('Bypass')
    expect(chip().title).toContain('Permission mode: Bypass permissions')
  })

  it('offers Add from Canvas and Skills from the + menu', async () => {
    const onSelectInCanvas = vi.fn()
    await renderBar({ onSelectInCanvas })
    await act(async () => { (container.querySelector('button[title="Attach, Canvas, skills, Joe"]') as HTMLButtonElement).click() })
    await act(async () => { byText('Add from Canvas').click() })
    expect(onSelectInCanvas).toHaveBeenCalled()
    await act(async () => { (container.querySelector('button[title="Attach, Canvas, skills, Joe"]') as HTMLButtonElement).click() })
    await act(async () => { byText('Skills').click() })
    expect(container.textContent).toContain('/review')
  })

  it('leaves the worktree to the bar above the chat when that bar shows it', async () => {
    await renderBar({ worktreePath: '/r/.worktrees/wt-1', worktreeInHeader: true })
    expect(container.querySelector('[title^="In a worktree"]')).toBeNull()
    await renderBar({ worktreePath: '/r/.worktrees/wt-1' })
    expect(container.querySelector('[title^="In a worktree"]')).not.toBeNull()
  })
})
