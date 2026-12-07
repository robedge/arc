<script lang="ts">
  import { tick } from 'svelte'
  import type { RequestCheckView, RequestView } from '@shared/types/forge'
  import Button from '../ui/Button.svelte'
  import Modal from '../ui/Modal.svelte'
  import PrRow from './PrRow.svelte'
  import CheckLogView from './CheckLogView.svelte'

  interface Props {
    /** Newest first. */
    requests: RequestView[]
    onclose: () => void
    /** Opens a check's page in the browser. */
    onopen: (url: string) => void
  }

  let { requests, onclose, onopen }: Props = $props()

  /** The check whose log replaces the list; the request is looked up again so its host stays current. */
  let logOf = $state<{ requestId: string; check: RequestCheckView } | null>(null)
  const logRequest = $derived(
    logOf === null ? undefined : requests.find((r) => r.id === logOf?.requestId)
  )
  /** The check whose log was last open: its request reopens expanded and its opener regains focus. */
  let lastOpened = $state<{ requestId: string; checkId: string } | null>(null)
  let host: HTMLDivElement | undefined = $state()

  async function back(): Promise<void> {
    lastOpened = logOf === null ? null : { requestId: logOf.requestId, checkId: logOf.check.id }
    logOf = null
    await tick()
    // The list was unmounted, which dropped focus to <body>: put it back inside the modal.
    const opener = lastOpened
      ? host?.querySelector<HTMLElement>(
          `[data-check-id="${CSS.escape(lastOpened.checkId)}"] button:is([data-check-name], [data-check-view-log])`
        )
      : null
    const target =
      opener ??
      host
        ?.closest<HTMLElement>('[role="dialog"]')
        ?.querySelector<HTMLElement>('button:not([disabled]), [href], input:not([disabled])')
    target?.focus()
  }
</script>

<Modal title="Pull requests" size="lg" onsubmit={onclose} oncancel={onclose}>
  <div data-prs-panel bind:this={host}>
    {#if logOf !== null && logRequest !== undefined}
      <CheckLogView
        check={logOf.check}
        host={logRequest.host}
        {onopen}
        onback={() => void back()}
      />
    {:else if requests.length === 0}
      <p class="text-sm text-text-muted" data-prs-empty>No pull or merge requests yet.</p>
    {:else}
      <ul class="flex max-h-[60vh] flex-col gap-2 overflow-auto" data-prs-list>
        {#each requests as request (request.id)}
          <PrRow
            {request}
            expanded={lastOpened?.requestId === request.id}
            {onopen}
            onviewlog={(r, check) => (logOf = { requestId: r.id, check })}
          />
        {/each}
      </ul>
    {/if}
  </div>
  <div class="flex justify-end">
    <Button type="submit">Close</Button>
  </div>
</Modal>
