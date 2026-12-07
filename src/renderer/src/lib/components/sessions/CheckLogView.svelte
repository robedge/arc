<script lang="ts">
  import { onMount } from 'svelte'
  import type { CheckLog, ForgeHostId, RequestCheckView } from '@shared/types/forge'
  import { pullRequests } from '../../stores/pull-requests.svelte'
  import { messageFor } from '../../ipc/messages'
  import ErrorText from '../ui/ErrorText.svelte'
  import Button from '../ui/Button.svelte'
  import Icon from '../ui/Icon.svelte'
  import VirtualLog, { type LineStyle } from '../ui/VirtualLog.svelte'
  import { CHECK_STATE, hostName } from './prs-style'

  interface Props {
    check: RequestCheckView
    host: ForgeHostId
    onback: () => void
    onopen: (url: string) => void
    /** Preview and tests: the log to show instead of asking the main process. */
    preloaded?: CheckLog | 'unavailable'
  }

  let { check, host, onback, onopen, preloaded }: Props = $props()

  type View =
    | { kind: 'loading' }
    | { kind: 'unavailable' }
    | { kind: 'error'; message: string }
    | { kind: 'log'; log: CheckLog }

  // svelte-ignore state_referenced_locally
  let view = $state<View>(
    preloaded === undefined
      ? { kind: 'loading' }
      : preloaded === 'unavailable'
        ? { kind: 'unavailable' }
        : { kind: 'log', log: preloaded }
  )
  let loadingFull = $state(false)
  let root: HTMLDivElement | undefined = $state()

  // The list the opener lived in is gone: move focus onto Back so Escape still reaches the modal.
  onMount(() => root?.querySelector<HTMLElement>('button')?.focus())

  const style = $derived(CHECK_STATE[check.state])
  const detailsUrl = $derived(check.detailsUrl)

  async function load(full: boolean): Promise<void> {
    loadingFull = full
    const result = await pullRequests.fetchLog(check.id, full)
    loadingFull = false
    if ('code' in result) {
      view =
        result.code === 'LOG_UNAVAILABLE'
          ? { kind: 'unavailable' }
          : { kind: 'error', message: messageFor(result) }
      return
    }
    view = { kind: 'log', log: result }
  }

  $effect(() => {
    if (preloaded === undefined) void load(false)
  })

  const lineStyle =
    (errorIndex: number | null) =>
    (index: number): LineStyle =>
      index === errorIndex
        ? { class: 'bg-danger/15 px-3 text-text', marked: true }
        : { class: 'px-3' }
</script>

<div class="flex flex-col gap-3" data-check-log-view bind:this={root}>
  <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
    <Button onclick={onback} ariaLabel="Back to checks">
      <Icon name="chevron" size={14} class="rotate-180" />Back
    </Button>
    <span class="min-w-0 flex-1 truncate text-sm font-semibold text-text" title={check.name}
      >{check.name}</span
    >
    <span
      class="inline-flex shrink-0 items-center gap-1 text-xs font-semibold tracking-label uppercase {style.text}"
      data-log-state
    >
      <Icon name={style.icon} size={14} />{style.word}
    </span>
    {#if detailsUrl !== null}
      <button
        type="button"
        onclick={() => onopen(detailsUrl)}
        data-check-open
        class="min-h-[var(--size-hit)] shrink-0 rounded-control px-2 text-xs text-accent underline-offset-2 hover:underline focus:outline-none focus-visible:shadow-focus"
        >Open on {hostName(host)}</button
      >
    {/if}
  </div>

  {#if view.kind === 'loading'}
    <p class="text-sm text-text-muted" role="status" data-log-loading>Loading log</p>
  {:else if view.kind === 'unavailable'}
    <p class="text-sm text-text-muted" data-log-unavailable>Log not available in Arc</p>
  {:else if view.kind === 'error'}
    <div data-log-error><ErrorText message={view.message} /></div>
  {:else}
    {#if view.log.truncated}
      <div class="flex flex-wrap items-center gap-3 text-xs text-text-muted" data-log-truncated>
        <span>Showing the last {view.log.lines.length} of {view.log.totalLines} lines</span>
        <Button busy={loadingFull} onclick={() => void load(true)}>Show full log</Button>
      </div>
    {/if}
    <div
      class="bg-surface flex h-[50vh] min-h-0 flex-col rounded-control border border-border select-text"
      data-log-body
    >
      {#key view.log}
        <VirtualLog
          lines={view.log.lines}
          label="{check.name} log"
          followTail={false}
          scrollToLine={view.log.firstErrorIndex ?? Math.max(0, view.log.lines.length - 1)}
          lineStyle={lineStyle(view.log.firstErrorIndex)}
        />
      {/key}
    </div>
  {/if}
</div>
