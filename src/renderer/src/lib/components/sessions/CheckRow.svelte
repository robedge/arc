<script lang="ts">
  import { pullRequests } from '../../stores/pull-requests.svelte'
  import { messageFor } from '../../ipc/messages'
  import Button from '../ui/Button.svelte'
  import ErrorText from '../ui/ErrorText.svelte'
  import type { ForgeHostId, RequestCheckView } from '@shared/types/forge'
  import Icon from '../ui/Icon.svelte'
  import { CHECK_STATE, checkDuration, hostName } from './prs-style'

  interface Props {
    check: RequestCheckView
    host: ForgeHostId
    requestId: string
    onopen: (url: string) => void
    /** Opens the check's log in the panel. */
    onviewlog: (check: RequestCheckView) => void
  }

  let { check, host, requestId, onopen, onviewlog }: Props = $props()

  const style = $derived(CHECK_STATE[check.state])
  const detailsUrl = $derived(check.detailsUrl)
  const canRerun = $derived(check.state === 'failed' || check.state === 'cancelled')

  let rerunning = $state(false)
  let rerunError = $state<string | null>(null)

  let sending = $state(false)
  let sendError = $state<string | null>(null)

  async function sendToBrain(): Promise<void> {
    sending = true
    sendError = null
    const error = await pullRequests.sendCheck(requestId, check.id)
    sending = false
    if (error) sendError = messageFor(error)
  }

  async function rerun(): Promise<void> {
    rerunning = true
    rerunError = null
    const error = await pullRequests.rerun(requestId, check.id)
    rerunning = false
    if (error) rerunError = messageFor(error)
  }
</script>

<li
  class="flex min-h-[var(--size-hit)] flex-wrap items-center gap-x-3 gap-y-1 border-t border-line-faint px-3 py-1.5"
  data-check-row
  data-check-id={check.id}
  data-state={check.state}
>
  {#if check.state === 'failed'}
    <button
      type="button"
      onclick={() => onviewlog(check)}
      title={check.name}
      aria-label="View log of {check.name}"
      data-check-name
      class="min-h-[var(--size-hit)] min-w-0 flex-1 truncate rounded-control text-left text-sm text-text underline-offset-2 hover:underline focus:outline-none focus-visible:shadow-focus"
      >{check.name}</button
    >
  {:else}
    <span class="min-w-0 flex-1 truncate text-sm text-text" title={check.name} data-check-name
      >{check.name}</span
    >
  {/if}
  <span
    class="inline-flex shrink-0 items-center gap-1 text-xs font-semibold tracking-label uppercase {style.text}"
    data-check-state
  >
    <Icon name={style.icon} size={14} />{style.word}
  </span>
  <span class="w-16 shrink-0 text-right font-mono text-xs text-text-muted" data-check-duration
    >{checkDuration(check)}</span
  >
  {#if detailsUrl !== null}
    <button
      type="button"
      onclick={() => onopen(detailsUrl)}
      aria-label="Open {check.name} on {hostName(host)}"
      data-check-open
      class="min-h-[var(--size-hit)] shrink-0 rounded-control px-2 text-xs text-accent underline-offset-2 hover:underline focus:outline-none focus-visible:shadow-focus"
      >Open on {hostName(host)}</button
    >
  {/if}
  {#if check.state !== 'failed' && check.hasLog}
    <button
      type="button"
      onclick={() => onviewlog(check)}
      aria-label="View log of {check.name}"
      data-check-view-log
      class="min-h-[var(--size-hit)] shrink-0 rounded-control px-2 text-xs text-accent underline-offset-2 hover:underline focus:outline-none focus-visible:shadow-focus"
      >View log</button
    >
  {/if}
  {#if canRerun}
    <Button busy={rerunning} ariaLabel="Rerun {check.name}" onclick={() => void rerun()}
      >Rerun</Button
    >
  {/if}
  {#if check.state === 'failed'}
    <Button busy={sending} ariaLabel="Send {check.name} to brain" onclick={() => void sendToBrain()}
      >Send to brain</Button
    >
  {/if}
  {#if sendError !== null}
    <div class="w-full" data-send-error><ErrorText message={sendError} /></div>
  {/if}
  {#if rerunError !== null}
    <div class="w-full" data-rerun-error><ErrorText message={rerunError} /></div>
  {/if}
</li>
