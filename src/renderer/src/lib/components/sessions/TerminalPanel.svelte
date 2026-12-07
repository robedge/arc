<script lang="ts">
  import type { TerminalBuffer } from '../../stores/worker-terminals.svelte'
  import { isHelperLine } from './worker-status'
  import VirtualLog, { type LineStyle } from '../ui/VirtualLog.svelte'
  import ErrorText from '../ui/ErrorText.svelte'

  interface Props {
    buffer: TerminalBuffer
    label: string
  }

  let { buffer, label }: Props = $props()

  const lineStyle = (_index: number, text: string): LineStyle =>
    isHelperLine(text)
      ? { class: 'pr-3 pl-6 text-text-muted opacity-75', helper: true }
      : { class: 'px-3' }
</script>

<div class="relative flex min-h-0 min-w-0 flex-1 flex-col" data-terminal>
  {#if buffer.truncated}
    <p class="shrink-0 px-3 py-1 text-xs text-text-muted" data-terminal-trimmed>
      Earlier output trimmed
    </p>
  {/if}
  {#if buffer.error}
    <div class="p-3"><ErrorText message={buffer.error} /></div>
  {:else if !buffer.ready}
    <p class="p-3 text-sm text-text-muted" role="status">Loading output</p>
  {/if}
  <VirtualLog lines={buffer.lines} version={buffer.version} {label} {lineStyle} />
</div>
