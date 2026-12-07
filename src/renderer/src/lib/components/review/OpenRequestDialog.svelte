<script lang="ts">
  import type { AppError } from '@shared/errors'
  import { FORGE_LABELS, type ForgeHostId } from '@shared/forge'
  import { messageFor } from '../../ipc/messages'
  import Button from '../ui/Button.svelte'
  import Checkbox from '../ui/Checkbox.svelte'
  import ErrorText from '../ui/ErrorText.svelte'
  import Modal from '../ui/Modal.svelte'
  import Select from '../ui/Select.svelte'
  import TextArea from '../ui/TextArea.svelte'
  import TextField from '../ui/TextField.svelte'

  interface Props {
    repoName: string
    host: ForgeHostId
    /** Remote branch names; the session branch is not among them. */
    branches: readonly string[]
    /** The branch the session started from; Into starts empty when the remote does not have it. */
    baseBranch: string | null
    /** The starting title and description; empty when the brain drafts them. */
    template?: { title: string; body: string }
    /** Where the brain drafts from; without it nothing is drafted (Design Preview). */
    draftFor?: { sessionId: string; projectId: string }
    /** The exact command for the current fields; null when it cannot be previewed. */
    onpreview: (base: string, title: string, draft: boolean) => Promise<string | null>
    /** Opens the request; resolves to the error, or null on success. */
    onconfirm: (fields: {
      base: string
      title: string
      body: string
      draft: boolean
    }) => Promise<AppError | null>
    oncancel: () => void
    /** Called after the request was opened so the caller can close and restore focus. */
    ondone: () => void
    /** Design Preview only: show the drafting placeholders without calling anything. */
    drafting?: boolean
    /** Design Preview only: show the note that the template was used. */
    usedTemplate?: boolean
    /** Design Preview only: show the busy state without calling anything. */
    busy?: boolean
    /** Design Preview only: show this failure from the start. */
    failure?: AppError
    /** Design Preview only: the command to show without asking. */
    command?: string
  }

  let {
    repoName,
    host,
    branches,
    baseBranch,
    template = { title: '', body: '' },
    draftFor,
    onpreview,
    onconfirm,
    oncancel,
    ondone,
    drafting: forcedDrafting = false,
    usedTemplate: forcedUsedTemplate = false,
    busy: forcedBusy = false,
    failure,
    command: forcedCommand
  }: Props = $props()

  const labels = $derived(FORGE_LABELS[host])
  const heading = $derived(host === 'github' ? 'Open pull request' : 'Open merge request')

  let base = $state(untrackedBase())
  let title = $state(untrackedTemplate().title)
  let body = $state(untrackedTemplate().body)
  let draft = $state(false)
  // Set when the user types, so text that arrives later (the brain's draft) never overwrites it.
  let titleTouched = $state(false)
  let bodyTouched = $state(false)
  let command = $state<string | null>(null)
  let working = $state(false)
  let draftingNow = $state(false)
  let templateUsed = $state(false)
  let failed = $state<AppError | null>(null)

  function untrackedBase(): string {
    return baseBranch !== null && branches.includes(baseBranch) ? baseBranch : ''
  }
  function untrackedTemplate(): { title: string; body: string } {
    return template
  }

  const showDrafting = $derived(draftingNow || forcedDrafting)
  const showTemplateNote = $derived(templateUsed || forcedUsedTemplate)
  const busy = $derived(working || forcedBusy)
  const shown = $derived(failed ?? failure ?? null)
  const shownCommand = $derived(forcedCommand ?? command)
  const options = $derived([
    ...(base === '' ? [{ value: '', label: 'Choose a branch' }] : []),
    ...branches.map((b) => ({ value: b, label: b }))
  ])
  const canOpen = $derived(base !== '' && title.trim() !== '' && !busy)

  // The command follows the fields, after a short pause so typing is not one call per key.
  $effect(() => {
    const [b, t, d] = [base, title, draft]
    if (forcedCommand !== undefined || b === '') {
      command = null
      return
    }
    const timer = setTimeout(() => {
      void onpreview(b, t, d).then((c) => {
        if (b === base && t === title && d === draft) command = c
      })
    }, 200)
    return () => clearTimeout(timer)
  })

  // The brain drafts the fields while the dialog is open. A chunk or the template only fills a field the user
  // has not typed in; the draft is cancelled when the dialog goes away.
  $effect(() => {
    const source = draftFor
    if (!source) return
    let draftId: string | null = null
    let ended = false
    let early: Array<() => void> = []
    const guard = (id: string, apply: () => void): void => {
      if (draftId === null) early.push(() => id === draftId && apply())
      else if (id === draftId) apply()
    }
    const finish = (): void => {
      ended = true
      draftingNow = false
    }
    const offChunk = window.arc.on('forge:draft-chunk', (e) =>
      guard(e.draftId, () => {
        if (e.field === 'title' && !titleTouched) title += e.text
        if (e.field === 'body' && !bodyTouched) body += e.text
      })
    )
    const offDone = window.arc.on('forge:draft-done', (e) =>
      guard(e.draftId, () => {
        if (e.fallback) {
          if (!titleTouched && e.title !== undefined) title = e.title
          if (!bodyTouched && e.body !== undefined) body = e.body
          templateUsed = true
        }
        finish()
      })
    )
    draftingNow = true
    void window.arc
      .invoke('forge:draft-start', source)
      .then((res) => {
        if (!res.ok) {
          finish()
          return
        }
        draftId = res.data.draftId
        const queued = early
        early = []
        for (const run of queued) run()
      })
      .catch(finish)
    return () => {
      offChunk()
      offDone()
      draftingNow = false
      if (draftId !== null && !ended) void window.arc.invoke('forge:draft-cancel', { draftId })
    }
  })

  async function onsubmit(): Promise<void> {
    if (!canOpen) return
    working = true
    failed = null
    try {
      const err = await onconfirm({ base, title, body, draft })
      if (err) failed = err
      else ondone()
    } finally {
      working = false
    }
  }
</script>

<Modal title={heading} {onsubmit} {oncancel} size="lg" {busy}>
  <p class="text-sm text-text">
    {repoName}: {labels.request} from your session branch
  </p>
  <!-- The touched flags are the hook for the brain's draft: a chunk only fills a field the user has not typed in. -->
  <div
    class="flex flex-col gap-3"
    data-title-touched={titleTouched}
    data-body-touched={bodyTouched}
  >
    <Select id="open-request-base" label="Into" bind:value={base} {options} disabled={busy} />
    <TextField
      id="open-request-title"
      label="Title"
      bind:value={title}
      placeholder={showDrafting ? 'The brain is drafting…' : undefined}
      oninput={() => (titleTouched = true)}
      disabled={busy}
    />
    <TextArea
      id="open-request-body"
      label="Description"
      bind:value={body}
      placeholder={showDrafting ? 'The brain is drafting…' : undefined}
      oninput={() => (bodyTouched = true)}
      rows={8}
      disabled={busy}
    />
    <Checkbox id="open-request-draft" label="Draft" bind:checked={draft} disabled={busy} />
  </div>
  {#if showTemplateNote}
    <p class="text-xs text-text-muted" data-draft-note>
      Drafted from the session's commits; the brain couldn't draft this time.
    </p>
  {/if}
  {#if shownCommand}
    <code
      class="block rounded-control border border-border bg-surface-code px-3 py-2 font-mono text-sm break-all text-text-bright"
      data-request-command>{shownCommand}</code
    >
  {/if}
  {#if shown}
    <div class="flex flex-col gap-2" data-request-error>
      <ErrorText message={messageFor(shown)} />
    </div>
  {/if}
  <div class="flex justify-end gap-2">
    <Button onclick={oncancel} disabled={busy}>Cancel</Button>
    <Button type="submit" variant="primary" {busy} disabled={!canOpen}>Open</Button>
  </div>
</Modal>
