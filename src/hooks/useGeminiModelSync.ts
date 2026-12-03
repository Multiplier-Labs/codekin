import { useState, useEffect, useRef, useCallback } from 'react'
import { fetchGeminiModels, type GeminiModelEntry } from '../lib/ccApi'
import type { ModelOption, CodingProvider } from '../types'
import { getPref } from '../lib/prefs'

/** Map a /api/gemini/models entry to a picker option, keeping its effort levels. */
function toModelOption(m: GeminiModelEntry): ModelOption {
  return {
    id: m.id,
    label: m.name,
    ...(m.efforts?.length ? { efforts: m.efforts } : {}),
    ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
  }
}

interface UseGeminiModelSyncOptions {
  token: string
  /** Null while the active session's harness is not yet known: no syncing. */
  activeSessionProvider: CodingProvider | null
  currentModel: string | null
  setModel: (model: string) => void
  geminiDisabled: boolean
}

/**
 * Manages Gemini model list and connectivity state.
 * - Probes Gemini availability on startup.
 * - Fetches models when switching to a Gemini session.
 * - Auto-selects an appropriate default model when current selection is invalid.
 */
export function useGeminiModelSync({
  token,
  activeSessionProvider,
  currentModel,
  setModel,
  geminiDisabled,
}: UseGeminiModelSyncOptions) {
  const [geminiModels, setGeminiModels] = useState<ModelOption[]>([])
  const [geminiConnected, setGeminiConnected] = useState<boolean | null>(null)
  const currentModelRef = useRef(currentModel)
  useEffect(() => { currentModelRef.current = currentModel }, [currentModel])
  const providerRef = useRef(activeSessionProvider)
  useEffect(() => { providerRef.current = activeSessionProvider }, [activeSessionProvider])

  // Probe Gemini availability on startup
  useEffect(() => {
    if (!token || geminiDisabled) return
    fetchGeminiModels(token).then(result => {
      setGeminiConnected(result.models.length > 0)
    }).catch(() => { setGeminiConnected(false) })
  }, [token, geminiDisabled])

  // Fetch models when switching to a Gemini session
  useEffect(() => {
    if (activeSessionProvider !== 'gemini' || !token) return
    const currentIsValidGemini = currentModelRef.current && geminiModels.some(m => m.id === currentModelRef.current)
    if (geminiModels.length > 0 && currentIsValidGemini) return
    fetchGeminiModels(token).then(result => {
      const models: ModelOption[] = result.models.map(toModelOption)
      setGeminiModels(models)
      setGeminiConnected(models.length > 0)
      const currentIsGemini = currentModelRef.current && models.some(m => m.id === currentModelRef.current)
      // The user may have moved to another harness's session while this
      // was in flight; its model must not be pushed onto that session.
      if (providerRef.current !== 'gemini') return
      if (!currentIsGemini) {
        const savedModel = getPref('geminiModel')
        const savedIsValid = savedModel && models.some(m => m.id === savedModel)
        if (savedIsValid) {
          setModel(savedModel)
        } else {
          const defaultModel = result.models.find(m => m.isDefault)
          if (defaultModel) setModel(defaultModel.id)
          else if (models.length > 0) setModel(models[0].id)
        }
      }
    }).catch(() => { setGeminiConnected(false) })
  }, [activeSessionProvider, token, geminiModels.length, setModel])

  /** Re-fetch models to check connection (used when re-enabling Gemini). */
  const reconnect = useCallback(() => {
    if (!token) return
    fetchGeminiModels(token).then(result => {
      const models: ModelOption[] = result.models.map(toModelOption)
      setGeminiModels(models)
      setGeminiConnected(models.length > 0)
    }).catch(() => { setGeminiConnected(false) })
  }, [token])

  return { geminiModels, geminiConnected, setGeminiConnected, reconnect }
}
