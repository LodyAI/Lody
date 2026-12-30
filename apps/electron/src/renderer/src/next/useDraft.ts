import { useCallback, useEffect, useRef, useState } from 'react'
import { createDraftController, type DraftClient } from './draft-api'

export interface UseDraftOptions {
  client: DraftClient | null
  sessionId: string | null
  value: string
  setValue: (sid: string, value: string) => void
  pending: boolean
  onStored: (sid: string, body: string) => void
}

export function useDraft({
  client,
  sessionId,
  value,
  setValue,
  pending,
  onStored
}: UseDraftOptions): { error: string | null; clearSent: (sid: string, body?: string) => void } {
  const [error, setError] = useState<string | null>(null)
  const setValueRef = useRef(setValue)
  const onStoredRef = useRef(onStored)
  setValueRef.current = setValue
  onStoredRef.current = onStored

  const controllerRef = useRef<ReturnType<typeof createDraftController> | null>(null)
  if (!controllerRef.current) {
    controllerRef.current = createDraftController({
      setValue: (sid, body) => setValueRef.current(sid, body),
      onStored: (sid, body) => onStoredRef.current(sid, body),
      onError: setError
    })
  }

  useEffect(() => {
    controllerRef.current?.sync({ client, sessionId, value, pending })
  }, [client, pending, sessionId, value])

  useEffect(() => () => controllerRef.current?.dispose(), [])

  const clearSent = useCallback((sid: string, body?: string) => {
    controllerRef.current?.clearSent(sid, body)
  }, [])

  return { error, clearSent }
}
