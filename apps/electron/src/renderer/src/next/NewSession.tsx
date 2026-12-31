import { lazy, Suspense, useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import type { Client } from './client'
import {
  COMPOSER_TITLE_MAX_CHARS,
  awaitPendingComposerFlush,
  classifyNextNewError,
  composerDraftsEqual,
  createSessionInputsEqual,
  emptyComposerDraft,
  isComposerDraftEmpty,
  isStaleComposerError,
  isValidComposerId,
  isValidComposerTitle,
  mergeLoadedComposerDraft,
  resolvePendingCreate,
  shouldConsumeDraftOnCreate,
  trackComposerFlush,
  type ComposerDraft,
  type ComposerSnapshot,
  type PendingCreateAttempt,
  type ReservedCreateAttempt
} from './composer-api'
import { createInputId } from './helpers'
import type { Copy } from './i18n'

type ChoiceKind = 'project' | 'agent'
type ChoiceItem = { id: string; name: string }
type ChoiceState = {
  items: ChoiceItem[]
  after: string | undefined
  next: string | null
  failedAfter: string | undefined
  selected: ChoiceItem | null
  loading: boolean
  loaded: boolean
  error: string | null
}

const SAVE_DEBOUNCE_MS = 250

const LazyProviderSetup = lazy(() =>
  import('./ProviderSetup').then((mod) => ({ default: mod.ProviderSetup }))
)

function emptyChoices(): ChoiceState {
  return {
    items: [],
    after: undefined,
    next: null,
    failedAfter: undefined,
    selected: null,
    loading: false,
    loaded: false,
    error: null
  }
}

interface NewSessionProps {
  client: Client | null
  copy: Copy
  onCreated: (sessionId: string) => void
  onClose: () => void
}

type ConflictState = {
  remote: ComposerSnapshot
}

type PendingLoadState = 'loading' | 'ready' | 'error'

export function NewSession({ client, copy, onCreated, onClose }: NewSessionProps) {
  const isZh = copy.send === '发送'
  const labels = isZh
    ? {
        draftSaved: '草稿已保存在本机',
        draftSaveFailed: '草稿保存失败。',
        draftLoadFailed: '读取草稿失败。',
        draftConflict: (rev: number) => `草稿已在其他窗口更新（v${rev}），已保留当前输入。`,
        keepMine: (rev: number) => `覆盖为当前草稿 (v${rev})`,
        useSaved: '采用已保存草稿',
        discardDraft: '放弃草稿',
        addProject: '添加项目',
        addingProject: '选择中…',
        addProjectFailed: '添加项目失败。',
        createUnconfirmedSame: '创建结果未确认，再次点击将按原 ID 重查/创建。',
        createUnconfirmedChanged: '有未确认的创建请求，当前表单已修改。',
        pendingLoadFailed: '读取待确认创建失败。',
        pendingReserveFailed: '无法记录待确认创建，未发送新建请求。',
        pendingForgetFailed: '无法清除待确认创建，请重试。',
        retryCreate: '重试创建',
        retryOriginal: '重试原请求',
        startNewCreate: '改用新请求'
      }
    : {
        draftSaved: 'Draft saved locally',
        draftSaveFailed: 'Could not save draft.',
        draftLoadFailed: 'Could not load draft.',
        draftConflict: (rev: number) => `Draft updated elsewhere (v${rev}). Your input is kept.`,
        keepMine: (rev: number) => `Save mine on v${rev}`,
        useSaved: 'Use saved',
        discardDraft: 'Discard draft',
        addProject: 'Add project',
        addingProject: 'Choosing…',
        addProjectFailed: 'Could not add project.',
        createUnconfirmedSame: 'Create outcome unconfirmed. Clicking again reuses the original ID.',
        createUnconfirmedChanged: 'A previous create is unconfirmed and inputs have changed.',
        pendingLoadFailed: 'Could not load pending create.',
        pendingReserveFailed: 'Could not reserve pending create. Request was not sent.',
        pendingForgetFailed: 'Could not clear pending create. Please try again.',
        retryCreate: 'Retry create',
        retryOriginal: 'Retry original',
        startNewCreate: 'Start new'
      }

  // A Meta update may have already selected and opened the new conversation
  // while the create reply or draft cleanup was in flight. Use the current
  // selection callback so the older render cannot tear down that live view.
  const createdRef = useRef(onCreated)
  createdRef.current = onCreated
  const genRef = useRef(0)
  const mountedRef = useRef(true)
  const editGenRef = useRef(0)
  const dirtyRef = useRef(false)
  const revisionRef = useRef(0)
  const loadedRef = useRef(false)
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const saveInFlightRef = useRef<Promise<void> | undefined>(undefined)
  const pendingSaveRef = useRef<{ draft: ComposerDraft; gen: number } | null>(null)
  const conflictRef = useRef(false)
  const clientRef = useRef<Client | null>(client)
  clientRef.current = client

  const [title, setTitle] = useState('')
  const [project, setProject] = useState<ChoiceState>(emptyChoices)
  const [agent, setAgent] = useState<ChoiceState>(emptyChoices)
  const [creating, setCreating] = useState(false)
  const [resolving, setResolving] = useState(false)
  const [addingProject, setAddingProject] = useState(false)
  const [projectAddError, setProjectAddError] = useState<string | null>(null)
  const [createError, setCreateError] = useState<string | null>(null)
  const [draftError, setDraftError] = useState<string | null>(null)
  const [draftSaved, setDraftSaved] = useState(false)
  const [hasRemoteDraft, setHasRemoteDraft] = useState(false)
  const [conflict, setConflict] = useState<ConflictState | null>(null)
  const [pendingCreate, setPendingCreateState] = useState<PendingCreateAttempt | null>(null)
  const [pendingLoad, setPendingLoad] = useState<PendingLoadState>('loading')
  const pendingCreateRef = useRef<PendingCreateAttempt | null>(pendingCreate)
  pendingCreateRef.current = pendingCreate
  const pendingSeqRef = useRef(0)
  const pendingActionGenRef = useRef<number | null>(null)

  const updatePendingCreate = useCallback((next: PendingCreateAttempt | null) => {
    pendingSeqRef.current += 1
    pendingCreateRef.current = next
    setPendingCreateState(next)
  }, [])

  // Keep refs synchronized on every edit/selection so rapid back-to-back input never drops fields.
  const titleRef = useRef(title)
  const projectRef = useRef(project)
  const agentRef = useRef(agent)
  titleRef.current = title
  projectRef.current = project
  agentRef.current = agent
  conflictRef.current = conflict !== null

  const currentDraft = useCallback(
    (): ComposerDraft => ({
      title: titleRef.current,
      projectId: projectRef.current.selected?.id ?? null,
      agentConfigId: agentRef.current.selected?.id ?? null
    }),
    []
  )

  const setKindState = (kind: ChoiceKind, updater: (prev: ChoiceState) => ChoiceState) => {
    if (kind === 'project') setProject(updater)
    else setAgent(updater)
  }

  const applyDraftToForm = useCallback((draft: ComposerDraft) => {
    titleRef.current = draft.title
    setTitle(draft.title)
    setProject((prev) => {
      const selected = !draft.projectId
        ? null
        : (prev.items.find((item) => item.id === draft.projectId) ?? {
            id: draft.projectId,
            name: draft.projectId
          })
      const next = { ...prev, selected }
      projectRef.current = next
      return next
    })
    setAgent((prev) => {
      const selected = !draft.agentConfigId
        ? null
        : (prev.items.find((item) => item.id === draft.agentConfigId) ?? {
            id: draft.agentConfigId,
            name: draft.agentConfigId
          })
      const next = { ...prev, selected }
      agentRef.current = next
      return next
    })
  }, [])

  const isLive = (active: Client, gen: number): boolean =>
    mountedRef.current && genRef.current === gen && clientRef.current === active

  const loadRemoteForConflict = useCallback(
    async (active: Client, gen: number) => {
      try {
        const latest = await active.composer.load()
        if (!isLive(active, gen)) return
        revisionRef.current = latest.revision
        setHasRemoteDraft(latest.draft !== null)
        setConflict({ remote: latest })
      } catch {
        if (!isLive(active, gen)) return
        setDraftError(labels.draftSaveFailed)
      }
    },
    [labels.draftSaveFailed]
  )

  const flushSaveQueue = useCallback(
    (active: Client, gen: number, expectedBase?: number) => {
      if (saveInFlightRef.current) return saveInFlightRef.current
      let localRev = expectedBase ?? revisionRef.current
      const run = (async () => {
        while (pendingSaveRef.current && !conflictRef.current) {
          // Stop if the client changed; allow unmount flush for the same client to finish.
          if (clientRef.current !== active && mountedRef.current) break
          const item = pendingSaveRef.current
          pendingSaveRef.current = null
          if (!isValidComposerTitle(item.draft.title)) {
            if (isLive(active, gen)) {
              setDraftError(labels.draftSaveFailed)
            }
            continue
          }
          if (
            (item.draft.projectId && !isValidComposerId(item.draft.projectId)) ||
            (item.draft.agentConfigId && !isValidComposerId(item.draft.agentConfigId))
          ) {
            continue
          }
          try {
            const snap = await active.composer.save(localRev, item.draft)
            localRev = snap.revision
            if (isLive(active, gen)) {
              revisionRef.current = snap.revision
              setHasRemoteDraft(snap.draft !== null)
              setDraftError(null)
              setDraftSaved(snap.draft !== null && !pendingSaveRef.current)
            }
          } catch (err) {
            // Preserve the failed edit unless a newer edit already superseded it.
            if (!pendingSaveRef.current) {
              pendingSaveRef.current = item
            }
            if (!isLive(active, gen)) break
            if (isStaleComposerError(err)) {
              conflictRef.current = true
              await loadRemoteForConflict(active, gen)
            } else {
              // Timeout/busy: leave draft editable and require explicit retry or conflict choice.
              setDraftSaved(false)
              setDraftError(labels.draftSaveFailed)
            }
            break
          }
        }
      })().finally(() => {
        saveInFlightRef.current = undefined
      })
      saveInFlightRef.current = run
      return run
    },
    [labels.draftSaveFailed, loadRemoteForConflict]
  )

  const scheduleDraftSave = useCallback(
    (draft: ComposerDraft, gen: number, immediate = false) => {
      const active = clientRef.current
      if (!active || !loadedRef.current || conflictRef.current) return
      pendingSaveRef.current = { draft, gen: editGenRef.current }
      clearTimeout(saveTimerRef.current)
      setDraftSaved(false)
      if (immediate) {
        void flushSaveQueue(active, gen)
      } else {
        saveTimerRef.current = setTimeout(() => {
          const live = clientRef.current
          if (live && genRef.current === gen) void flushSaveQueue(live, gen)
        }, SAVE_DEBOUNCE_MS)
      }
    },
    [flushSaveQueue]
  )

  const markUserEdit = useCallback(
    (draft: ComposerDraft, immediate = false) => {
      dirtyRef.current = true
      editGenRef.current += 1
      setDraftError(null)
      setCreateError(null)
      scheduleDraftSave(draft, genRef.current, immediate)
    },
    [scheduleDraftSave]
  )

  const loadDraft = useCallback(
    async (active: Client, gen: number) => {
      // Wait for any previous mount's unmount flush on this client before reading revision.
      await awaitPendingComposerFlush(active)
      if (!isLive(active, gen)) return
      try {
        const snapshot = await active.composer.load()
        if (!isLive(active, gen)) return
        loadedRef.current = true
        setHasRemoteDraft(snapshot.draft !== null)
        setDraftError(null)
        const merged = mergeLoadedComposerDraft(snapshot, dirtyRef.current, currentDraft())
        revisionRef.current = merged.revision
        if (merged.conflict) {
          conflictRef.current = true
          setConflict({ remote: snapshot })
          return
        }
        if (merged.source === 'remote') {
          if (snapshot.draft) applyDraftToForm(merged.draft)
          setDraftSaved(snapshot.draft !== null)
        } else if (!isComposerDraftEmpty(merged.draft)) {
          scheduleDraftSave(merged.draft, gen, true)
        }
      } catch {
        if (!isLive(active, gen)) return
        // Allow typing even if draft load failed, without fabricating a persisted revision.
        setDraftError(labels.draftLoadFailed)
      }
    },
    [applyDraftToForm, currentDraft, labels.draftLoadFailed, scheduleDraftSave]
  )

  const loadPendingCreate = useCallback(
    async (active: Client, gen: number) => {
      const seq = ++pendingSeqRef.current
      setPendingLoad('loading')
      try {
        const res = await active.composer.pendingCreate()
        if (!isLive(active, gen) || pendingSeqRef.current !== seq) return
        setPendingLoad('ready')
        // Restored reservations are strictly prompts; never auto-resend nextNew.
        updatePendingCreate(res.attempt ? { ...res.attempt, unconfirmed: true } : null)
      } catch {
        if (!isLive(active, gen) || pendingSeqRef.current !== seq) return
        setPendingLoad('error')
      }
    },
    [updatePendingCreate]
  )

  const loadPage = async (active: Client, gen: number, kind: ChoiceKind, after?: string) => {
    setKindState(kind, (prev) => ({ ...prev, loading: true, error: null, failedAfter: undefined }))
    try {
      const res = await active.choices(kind, after)
      if (!isLive(active, gen)) return
      setKindState(kind, (prev) => {
        // Hydrate the display name of a draft selection saved before this page loaded.
        const hydrated = prev.selected
          ? (res.items.find((item) => item.id === prev.selected?.id) ?? prev.selected)
          : null
        // Default only when the entire catalog fits on the first page with one item.
        const selected =
          hydrated ??
          (!after && res.items.length === 1 && res.next === null ? (res.items[0] ?? null) : null)
        return {
          items: res.items,
          after,
          next: res.next,
          failedAfter: undefined,
          selected,
          loading: false,
          loaded: true,
          error: null
        }
      })
    } catch {
      if (!isLive(active, gen)) return
      setKindState(kind, (prev) => ({
        ...prev,
        failedAfter: after,
        loading: false,
        loaded: true,
        error: copy.choicesLoadFailed
      }))
    }
  }

  useEffect(() => {
    mountedRef.current = true
    const gen = ++genRef.current
    loadedRef.current = false
    pendingSeqRef.current += 1
    pendingActionGenRef.current = null
    dirtyRef.current = false
    conflictRef.current = false
    pendingSaveRef.current = null
    clearTimeout(saveTimerRef.current)

    setCreateError(null)
    setDraftError(null)
    setDraftSaved(false)
    setConflict(null)
    setHasRemoteDraft(false)
    setCreating(false)
    setResolving(false)
    setAddingProject(false)
    setProjectAddError(null)
    setPendingLoad('loading')
    pendingCreateRef.current = null
    setPendingCreateState(null)
    setProject(() => {
      const next = emptyChoices()
      projectRef.current = next
      return next
    })
    setAgent(() => {
      const next = emptyChoices()
      agentRef.current = next
      return next
    })
    if (!client) return

    void loadPage(client, gen, 'project')
    void loadPage(client, gen, 'agent')
    void loadDraft(client, gen)
    void loadPendingCreate(client, gen)

    return () => {
      mountedRef.current = false
      genRef.current += 1
      clearTimeout(saveTimerRef.current)
      // Serialize any in-flight or queued save with the next mount on this client.
      const baseRev = revisionRef.current
      if (saveInFlightRef.current) {
        const chained = saveInFlightRef.current.then(() => {
          if (pendingSaveRef.current && loadedRef.current && !conflictRef.current) {
            return flushSaveQueue(client, gen, baseRev)
          }
          return undefined
        })
        trackComposerFlush(client, chained)
      } else if (pendingSaveRef.current && loadedRef.current && !conflictRef.current) {
        trackComposerFlush(client, flushSaveQueue(client, gen, baseRev))
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client])

  const trimmedTitle = title.trim()
  const titleValid =
    trimmedTitle.length > 0 &&
    [...trimmedTitle].length <= COMPOSER_TITLE_MAX_CHARS &&
    isValidComposerTitle(trimmedTitle)
  const currentCreateInput =
    titleValid && project.selected && agent.selected
      ? {
          title: trimmedTitle,
          projectId: project.selected.id,
          agentConfigId: agent.selected.id
        }
      : null
  const pendingMatchesForm = Boolean(
    pendingCreate &&
    currentCreateInput &&
    createSessionInputsEqual(pendingCreate, currentCreateInput)
  )
  const pendingCreateBlocked = Boolean(pendingCreate?.unconfirmed && !pendingMatchesForm)
  const canSubmit = Boolean(
    client &&
    !creating &&
    !resolving &&
    pendingLoad === 'ready' &&
    currentCreateInput &&
    !pendingCreateBlocked
  )
  const draftHasContent =
    title !== '' || project.selected !== null || agent.selected !== null || hasRemoteDraft

  const applyForgetResult = (
    active: Client,
    gen: number,
    targetId: string,
    res: { attempt: ReservedCreateAttempt | null }
  ): 'cleared' | 'adopted' | 'mismatch' => {
    if (res.attempt && res.attempt.sessionId !== targetId) {
      if (isLive(active, gen)) {
        updatePendingCreate({ ...res.attempt, unconfirmed: true })
      }
      return 'adopted'
    }
    if (!res.attempt) {
      if (isLive(active, gen) && pendingCreateRef.current?.sessionId === targetId) {
        updatePendingCreate(null)
      }
      return 'cleared'
    }
    return 'mismatch'
  }

  const refreshPendingOnConflict = async (active: Client, gen: number) => {
    const seq = ++pendingSeqRef.current
    try {
      const latest = await active.composer.pendingCreate()
      if (!isLive(active, gen) || pendingSeqRef.current !== seq) return
      setPendingLoad('ready')
      if (latest.attempt) {
        updatePendingCreate({ ...latest.attempt, unconfirmed: true })
        setCreateError(null)
      } else {
        updatePendingCreate(null)
        setCreateError(labels.pendingReserveFailed)
      }
    } catch {
      if (!isLive(active, gen) || pendingSeqRef.current !== seq) return
      setPendingLoad('error')
      setCreateError(labels.pendingReserveFailed)
    }
  }

  const runCreateAttempt = async (
    active: Client,
    attempt: PendingCreateAttempt,
    submittedGen: number,
    submittedDraft: ComposerDraft
  ) => {
    const gen = genRef.current
    if (pendingActionGenRef.current === gen) return
    pendingActionGenRef.current = gen
    setCreating(true)
    setCreateError(null)
    try {
      // composer-api serializes only the 4 protocol fields and verifies the echoed attempt.
      // Reserve must succeed before invoking nextNew; never send on reserve failure or conflict.
      try {
        await active.composer.reserveCreate(attempt)
      } catch (err) {
        if (!isLive(active, gen)) return
        if (isStaleComposerError(err)) {
          await refreshPendingOnConflict(active, gen)
        } else {
          setCreateError(labels.pendingReserveFailed)
        }
        return
      }
      if (!isLive(active, gen)) return
      updatePendingCreate(attempt)

      let sessionId: string
      try {
        sessionId = await active.create(
          attempt.title,
          attempt.projectId,
          attempt.agentConfigId,
          attempt.sessionId
        )
      } catch (err) {
        const kind = classifyNextNewError(err)
        if (kind === 'rejected') {
          let forgetOutcome: 'cleared' | 'adopted' | 'mismatch' | 'failed' = 'failed'
          try {
            const res = await active.composer.forgetCreate(attempt.sessionId)
            forgetOutcome = applyForgetResult(active, gen, attempt.sessionId, res)
          } catch {
            if (isLive(active, gen) && pendingCreateRef.current?.sessionId === attempt.sessionId) {
              updatePendingCreate({ ...attempt, unconfirmed: true })
            }
          }
          if (!isLive(active, gen)) return
          setCreateError(
            forgetOutcome === 'adopted'
              ? null
              : forgetOutcome === 'cleared'
                ? copy.createFailed
                : labels.pendingForgetFailed
          )
        } else if (isLive(active, gen)) {
          if (
            !pendingCreateRef.current ||
            pendingCreateRef.current.sessionId === attempt.sessionId
          ) {
            updatePendingCreate({ ...attempt, unconfirmed: true })
          } else {
            setCreateError(labels.createUnconfirmedSame)
          }
        }
        return
      }

      let canForget = isLive(active, gen)
      // Clear the exact submitted draft before forgetting the pending marker so a
      // crash, unmount, or clear I/O failure keeps the guard against resending it.
      if (
        canForget &&
        shouldConsumeDraftOnCreate(submittedGen, editGenRef.current, submittedDraft, currentDraft())
      ) {
        clearTimeout(saveTimerRef.current)
        pendingSaveRef.current = null
        if (saveInFlightRef.current) {
          await saveInFlightRef.current.catch(() => undefined)
        }
        if (!isLive(active, gen)) {
          canForget = false
        } else if (
          !conflictRef.current &&
          shouldConsumeDraftOnCreate(
            submittedGen,
            editGenRef.current,
            submittedDraft,
            currentDraft()
          )
        ) {
          if (!loadedRef.current) {
            canForget = false
          } else {
            try {
              const cleared = await active.composer.clear(revisionRef.current)
              if (isLive(active, gen)) {
                revisionRef.current = cleared.revision
                setHasRemoteDraft(false)
                setDraftSaved(false)
              } else {
                canForget = false
              }
            } catch (err) {
              // Confirmed newer remote version must not be deleted, but the succeeded
              // marker can be forgotten. Any other I/O error keeps the pending guard.
              if (!isStaleComposerError(err)) {
                canForget = false
              }
            }
          }
        }
      }

      if (canForget && isLive(active, gen)) {
        try {
          const res = await active.composer.forgetCreate(attempt.sessionId)
          applyForgetResult(active, gen, attempt.sessionId, res)
        } catch {
          // Do not fail an already-created session; leave matching local marker unconfirmed if live.
          if (isLive(active, gen) && pendingCreateRef.current?.sessionId === attempt.sessionId) {
            updatePendingCreate({ ...attempt, unconfirmed: true })
          }
        }
      } else if (isLive(active, gen) && pendingCreateRef.current?.sessionId === attempt.sessionId) {
        updatePendingCreate({ ...attempt, unconfirmed: true })
      }
      if (!isLive(active, gen)) return
      createdRef.current(sessionId)
      onClose()
    } finally {
      if (pendingActionGenRef.current === gen) {
        pendingActionGenRef.current = null
      }
      if (isLive(active, gen)) setCreating(false)
    }
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!client || !canSubmit || !currentCreateInput) return
    const resolution = resolvePendingCreate(
      pendingCreateRef.current,
      currentCreateInput,
      createInputId
    )
    if (resolution.kind === 'conflict') {
      setCreateError(labels.createUnconfirmedChanged)
      return
    }
    const submittedGen = editGenRef.current
    const submittedDraft: ComposerDraft = {
      title,
      projectId: currentCreateInput.projectId,
      agentConfigId: currentCreateInput.agentConfigId
    }
    await runCreateAttempt(client, resolution.attempt, submittedGen, submittedDraft)
  }

  const handleRetryOriginalCreate = async () => {
    if (!client || creating || resolving || pendingLoad !== 'ready' || !pendingCreateRef.current) {
      return
    }
    const attempt = pendingCreateRef.current
    const submittedDraft: ComposerDraft = {
      title: attempt.title,
      projectId: attempt.projectId,
      agentConfigId: attempt.agentConfigId
    }
    await runCreateAttempt(client, attempt, editGenRef.current, submittedDraft)
  }

  const handleStartNewCreate = async () => {
    if (!client || creating || resolving) return
    const current = pendingCreateRef.current
    if (!current) {
      setCreateError(null)
      return
    }
    const active = client
    const gen = genRef.current
    if (pendingActionGenRef.current === gen) return
    pendingActionGenRef.current = gen
    setResolving(true)
    setCreateError(null)
    try {
      const res = await active.composer.forgetCreate(current.sessionId)
      const outcome = applyForgetResult(active, gen, current.sessionId, res)
      if (!isLive(active, gen)) return
      if (outcome !== 'cleared' && outcome !== 'adopted') {
        setCreateError(labels.pendingForgetFailed)
      }
    } catch {
      if (!isLive(active, gen)) return
      setCreateError(labels.pendingForgetFailed)
    } finally {
      if (pendingActionGenRef.current === gen) {
        pendingActionGenRef.current = null
      }
      if (isLive(active, gen)) setResolving(false)
    }
  }

  const handleDiscardDraft = async () => {
    if (!client || creating || resolving) return
    const gen = genRef.current
    clearTimeout(saveTimerRef.current)
    pendingSaveRef.current = null
    setResolving(true)
    try {
      if (saveInFlightRef.current) {
        await saveInFlightRef.current.catch(() => undefined)
      }
      if (!isLive(client, gen)) return
      if (loadedRef.current) {
        try {
          const cleared = await client.composer.clear(revisionRef.current)
          if (!isLive(client, gen)) return
          revisionRef.current = cleared.revision
          setHasRemoteDraft(false)
        } catch (err) {
          if (!isLive(client, gen)) return
          if (isStaleComposerError(err)) {
            conflictRef.current = true
            await loadRemoteForConflict(client, gen)
            return
          }
          setDraftError(labels.draftSaveFailed)
          return
        }
      }
      dirtyRef.current = false
      editGenRef.current += 1
      conflictRef.current = false
      setConflict(null)
      setDraftError(null)
      setDraftSaved(false)
      applyDraftToForm(emptyComposerDraft())
    } finally {
      if (isLive(client, gen)) setResolving(false)
    }
  }

  const handleKeepMine = async () => {
    if (!client || !conflict || resolving) return
    const gen = genRef.current
    const savedEditGen = editGenRef.current
    const draft = currentDraft()
    setResolving(true)
    try {
      const snap = await client.composer.save(conflict.remote.revision, draft)
      if (!isLive(client, gen)) return
      revisionRef.current = snap.revision
      conflictRef.current = false
      setConflict(null)
      setDraftError(null)
      setHasRemoteDraft(snap.draft !== null)
      if (editGenRef.current === savedEditGen) {
        pendingSaveRef.current = null
        setDraftSaved(snap.draft !== null)
      } else {
        scheduleDraftSave(currentDraft(), gen, false)
      }
    } catch (err) {
      if (!isLive(client, gen)) return
      if (isStaleComposerError(err)) {
        await loadRemoteForConflict(client, gen)
      } else {
        setDraftError(labels.draftSaveFailed)
      }
    } finally {
      if (isLive(client, gen)) setResolving(false)
    }
  }

  const handleUseSaved = () => {
    if (!conflict || resolving) return
    clearTimeout(saveTimerRef.current)
    pendingSaveRef.current = null
    revisionRef.current = conflict.remote.revision
    dirtyRef.current = false
    conflictRef.current = false
    editGenRef.current += 1
    setConflict(null)
    setDraftError(null)
    setHasRemoteDraft(conflict.remote.draft !== null)
    setDraftSaved(conflict.remote.draft !== null)
    applyDraftToForm(conflict.remote.draft ?? emptyComposerDraft())
  }

  const handleRetryDraft = () => {
    if (!client || creating || resolving) return
    setDraftError(null)
    if (!loadedRef.current) {
      void loadDraft(client, genRef.current)
    } else if (pendingSaveRef.current && !conflictRef.current) {
      void flushSaveQueue(client, genRef.current)
    }
  }

  const handleAddProject = async () => {
    if (!client || creating || resolving || addingProject) return
    const active = client
    const gen = genRef.current
    setAddingProject(true)
    setProjectAddError(null)
    try {
      const projectId = await active.chooseProject()
      if (!isLive(active, gen)) return
      setAddingProject(false)
      if (!projectId) return
      const prevDraft = currentDraft()
      const selected: ChoiceItem = { id: projectId, name: projectId }
      projectRef.current = { ...projectRef.current, selected }
      setProject((prev) => ({ ...prev, selected }))
      markUserEdit({ ...prevDraft, projectId }, true)
      void loadPage(active, gen, 'project')
    } catch {
      if (!isLive(active, gen)) return
      setAddingProject(false)
      setProjectAddError(labels.addProjectFailed)
    }
  }

  const handleProviderReady = (choice: ChoiceItem) => {
    const active = clientRef.current
    const gen = genRef.current
    if (!active || !isLive(active, gen)) return
    const prevDraft = currentDraft()
    agentRef.current = { ...agentRef.current, selected: choice }
    setAgent((prev) => ({ ...prev, selected: choice }))
    markUserEdit({ ...prevDraft, agentConfigId: choice.id }, true)
    void loadPage(active, gen, 'agent')
  }

  const missingProject =
    project.loaded && !project.error && project.items.length === 0 && !project.selected
  const missingAgent = agent.loaded && !agent.error && agent.items.length === 0 && !agent.selected

  const renderSelect = (
    kind: ChoiceKind,
    state: ChoiceState,
    testId: string,
    label: string,
    placeholder: string,
    emptyText: string
  ) => {
    const selectedOnPage =
      state.selected !== null && state.items.some((item) => item.id === state.selected?.id)
    const disabled =
      !client || creating || resolving || (state.items.length === 0 && state.selected === null)
    return (
      <div className="nx-new-field">
        <div className="nx-new-select-row">
          <select
            data-testid={testId}
            className="nx-select nx-focusable"
            aria-label={label}
            value={state.selected?.id ?? ''}
            disabled={disabled}
            onChange={(event) => {
              const value = event.target.value
              const nextSelected =
                state.items.find((item) => item.id === value) ??
                (state.selected?.id === value ? state.selected : null)
              const prevDraft = currentDraft()
              const nextRef = kind === 'project' ? projectRef : agentRef
              nextRef.current = { ...nextRef.current, selected: nextSelected }
              setKindState(kind, (prev) => ({ ...prev, selected: nextSelected }))
              const updatedDraft: ComposerDraft =
                kind === 'project'
                  ? { ...prevDraft, projectId: nextSelected?.id ?? null }
                  : { ...prevDraft, agentConfigId: nextSelected?.id ?? null }
              if (!composerDraftsEqual(prevDraft, updatedDraft)) {
                markUserEdit(updatedDraft, true)
              }
            }}
          >
            <option value="" disabled>
              {state.loaded && state.items.length === 0 && !state.selected
                ? emptyText
                : placeholder}
            </option>
            {state.selected && !selectedOnPage ? (
              <option value={state.selected.id}>{state.selected.name}</option>
            ) : null}
            {state.items.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
          {state.after !== undefined ? (
            <button
              type="button"
              className="nx-btn-ghost nx-focusable nx-new-more"
              title={copy.firstPage}
              aria-label={copy.firstPage}
              disabled={!client || state.loading || creating || resolving}
              onClick={() => {
                if (client) void loadPage(client, genRef.current, kind)
              }}
            >
              ↺
            </button>
          ) : null}
          {state.next !== null ? (
            <button
              type="button"
              className="nx-btn-ghost nx-focusable nx-new-more"
              disabled={!client || state.loading || creating || resolving}
              onClick={() => {
                if (client && state.next !== null) {
                  void loadPage(client, genRef.current, kind, state.next)
                }
              }}
            >
              {state.loading ? copy.loadingMoreBody : copy.nextPage}
            </button>
          ) : null}
        </div>
        {state.error ? (
          <div className="nx-new-select-row">
            <span className="nx-new-error">{state.error}</span>
            <button
              type="button"
              className="nx-btn-ghost nx-focusable nx-new-more"
              disabled={!client || state.loading || creating || resolving}
              onClick={() => {
                if (client) void loadPage(client, genRef.current, kind, state.failedAfter)
              }}
            >
              {copy.retry}
            </button>
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <form className="nx-new-form nx-no-drag" onSubmit={(event) => void handleSubmit(event)}>
      <input
        data-testid="next-new-title"
        className="nx-new-input nx-focusable"
        type="text"
        value={title}
        maxLength={COMPOSER_TITLE_MAX_CHARS}
        placeholder={copy.newTitlePlaceholder}
        aria-label={copy.newTitlePlaceholder}
        disabled={creating || resolving}
        autoFocus
        onChange={(event) => {
          const nextTitle = event.target.value
          titleRef.current = nextTitle
          setTitle(nextTitle)
          markUserEdit({ ...currentDraft(), title: nextTitle }, false)
        }}
      />
      {renderSelect(
        'project',
        project,
        'next-new-project',
        copy.newProjectLabel,
        copy.selectProject,
        copy.noProjects
      )}
      {renderSelect(
        'agent',
        agent,
        'next-new-agent',
        copy.newAgentLabel,
        copy.selectAgent,
        copy.noAgents
      )}
      {missingProject ? (
        <div className="nx-new-select-row">
          <button
            type="button"
            data-testid="next-new-project-add"
            className="nx-btn-ghost nx-focusable"
            disabled={!client || creating || resolving || addingProject}
            onClick={() => void handleAddProject()}
          >
            {addingProject ? labels.addingProject : labels.addProject}
          </button>
          {projectAddError ? <span className="nx-new-error">{projectAddError}</span> : null}
        </div>
      ) : null}
      {missingAgent && client ? (
        <Suspense fallback={null}>
          <LazyProviderSetup client={client} copy={copy} onReady={handleProviderReady} />
        </Suspense>
      ) : null}
      {conflict ? (
        <div className="nx-new-error" data-testid="next-new-conflict">
          <div>{labels.draftConflict(conflict.remote.revision)}</div>
          <div className="nx-new-actions">
            <button
              type="button"
              className="nx-btn-ghost nx-focusable"
              disabled={creating || resolving}
              onClick={handleUseSaved}
            >
              {labels.useSaved}
            </button>
            <button
              type="button"
              className="nx-btn-ghost nx-focusable"
              disabled={creating || resolving}
              onClick={() => void handleKeepMine()}
            >
              {labels.keepMine(conflict.remote.revision)}
            </button>
          </div>
        </div>
      ) : null}
      {draftError ? (
        <div className="nx-new-select-row">
          <span className="nx-new-error">{draftError}</span>
          {!conflict ? (
            <button
              type="button"
              className="nx-btn-ghost nx-focusable nx-new-more"
              disabled={!client || creating || resolving}
              onClick={handleRetryDraft}
            >
              {copy.retry}
            </button>
          ) : null}
        </div>
      ) : null}
      {pendingLoad === 'error' ? (
        <div className="nx-new-select-row" data-testid="next-new-pending-error">
          <span className="nx-new-error">{labels.pendingLoadFailed}</span>
          <button
            type="button"
            data-testid="next-new-pending-retry-load"
            className="nx-btn-ghost nx-focusable nx-new-more"
            disabled={!client || creating || resolving}
            onClick={() => {
              if (client) void loadPendingCreate(client, genRef.current)
            }}
          >
            {copy.retry}
          </button>
        </div>
      ) : null}
      {pendingCreate?.unconfirmed ? (
        <div className="nx-new-error" data-testid="next-new-pending">
          <div>
            {pendingMatchesForm ? labels.createUnconfirmedSame : labels.createUnconfirmedChanged}
          </div>
          <div className="nx-new-actions">
            {!pendingMatchesForm ? (
              <button
                type="button"
                data-testid="next-new-retry-pending"
                className="nx-btn-ghost nx-focusable"
                disabled={creating || resolving || pendingLoad !== 'ready'}
                onClick={() => void handleRetryOriginalCreate()}
              >
                {labels.retryOriginal}
              </button>
            ) : null}
            <button
              type="button"
              data-testid="next-new-reset-pending"
              className="nx-btn-ghost nx-focusable"
              disabled={creating || resolving}
              onClick={() => void handleStartNewCreate()}
            >
              {labels.startNewCreate}
            </button>
          </div>
        </div>
      ) : null}
      {createError ? (
        <div className="nx-new-error" data-testid="next-new-create-error">
          {createError}
        </div>
      ) : null}
      <div className="nx-new-actions">
        {draftHasContent ? (
          <button
            type="button"
            data-testid="next-new-discard"
            className="nx-btn-ghost nx-focusable"
            disabled={creating || resolving}
            onClick={() => void handleDiscardDraft()}
          >
            {labels.discardDraft}
          </button>
        ) : null}
        {draftSaved && !draftError && !conflict ? (
          <span className="nx-new-error" style={{ color: 'var(--nx-label-3)' }}>
            {labels.draftSaved}
          </span>
        ) : null}
        <button
          type="button"
          className="nx-btn-ghost nx-focusable"
          disabled={creating || resolving}
          onClick={onClose}
        >
          {copy.dismiss}
        </button>
        <button
          type="submit"
          data-testid="next-create"
          className="nx-send nx-new-submit nx-focusable"
          disabled={!canSubmit}
        >
          {creating
            ? copy.creatingSession
            : pendingCreate?.unconfirmed && pendingMatchesForm
              ? labels.retryCreate
              : copy.createSession}
        </button>
      </div>
    </form>
  )
}
