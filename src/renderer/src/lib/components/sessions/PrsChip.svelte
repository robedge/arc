<script lang="ts">
  import type { SessionPrs } from '@shared/types/session'
  import Icon from '../ui/Icon.svelte'
  import { CHIP_STATE } from './prs-style'

  interface Props {
    /** The header's `prs`; the chip shows only while it counts at least one request. */
    prs: SessionPrs | undefined
    onclick: () => void
  }

  let { prs, onclick }: Props = $props()

  const style = $derived(prs ? CHIP_STATE[prs.state] : null)
</script>

{#if prs && style && prs.count > 0}
  <button
    type="button"
    {onclick}
    aria-haspopup="dialog"
    aria-label="Pull requests, {prs.count}, {style.word}{prs.newComments > 0
      ? `, ${prs.newComments} new ${prs.newComments === 1 ? 'comment' : 'comments'}`
      : ''}"
    title="Pull requests: {style.word}"
    data-prs-chip
    data-state={prs.state}
    class="inline-flex min-h-[var(--size-hit)] shrink-0 items-center gap-1.5 rounded-control border border-border px-3 text-xs tracking-label text-text uppercase hover:border-border-strong focus:outline-none focus-visible:shadow-focus"
  >
    <span aria-hidden="true">PRs · {prs.count}</span>
    <span aria-hidden="true" class="size-2 shrink-0 rounded-full {style.dot}" data-prs-dot></span>
    <Icon name={style.icon} size={14} class={style.text} />
    {#if prs.newComments > 0}
      <span class="inline-flex items-center gap-1 text-accent" data-prs-comment-marker>
        <Icon name="info" size={14} />
        <span aria-hidden="true">{prs.newComments}</span>
      </span>
    {/if}
  </button>
{/if}
