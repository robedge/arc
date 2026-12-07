<script lang="ts">
  import { tick } from 'svelte'
  import { pullRequests } from '../../stores/pull-requests.svelte'
  import { messageFor } from '../../ipc/messages'
  import Button from '../ui/Button.svelte'
  import ErrorText from '../ui/ErrorText.svelte'
  import type { RequestCheckView, RequestView } from '@shared/types/forge'
  import Icon from '../ui/Icon.svelte'
  import { commentCountText } from '@shared/forge'
  import CheckRow from './CheckRow.svelte'
  import PrCommentList from './PrCommentList.svelte'
  import { REQUEST_STATE, requestTag } from './prs-style'

  interface Props {
    request: RequestView
    onopen: (url: string) => void
    onviewlog: (request: RequestView, check: RequestCheckView) => void
    /** Starts with the checks listed. */
    expanded?: boolean
  }

  let { request, onopen, onviewlog, expanded = false }: Props = $props()

  // svelte-ignore state_referenced_locally
  let open = $state(expanded)
  const badge = $derived(REQUEST_STATE[request.state])
  const listId = $derived(`pr-checks-${request.id}`)
  const hasFailed = $derived(request.checks.some((c) => c.state === 'failed'))
  let rerunning = $state(false)
  let rerunError = $state<string | null>(null)
  let toggle: HTMLButtonElement | undefined = $state()

  async function rerunFailed(): Promise<void> {
    rerunning = true
    rerunError = null
    const error = await pullRequests.rerun(request.id, 'failed')
    rerunning = false
    if (error) rerunError = messageFor(error)
    // The rerun button disappears once nothing is failed; keep focus inside the modal.
    await tick()
    if (!document.activeElement || document.activeElement === document.body) toggle?.focus()
  }

  const comments = $derived(request.comments ?? [])
  const freshComments = $derived(
    request.newComments ?? comments.filter((c) => c.status === 'new' && !c.isOwn).length
  )
  const commentText = $derived(commentCountText(comments.length, freshComments))
  let sendingComments = $state(false)
  let commentError = $state<string | null>(null)

  async function sendNewComments(): Promise<void> {
    sendingComments = true
    commentError = null
    const error = await pullRequests.sendComments(request.id)
    sendingComments = false
    if (error) commentError = messageFor(error)
  }

  const summary = $derived(
    request.noJobs
      ? 'No jobs'
      : request.checks.length === 1
        ? '1 check'
        : `${request.checks.length} checks`
  )
</script>

<li class="flex flex-col rounded-control border border-border bg-surface-raised" data-pr-row>
  <button
    bind:this={toggle}
    type="button"
    aria-expanded={open}
    aria-controls={listId}
    onclick={() => (open = !open)}
    class="flex min-h-[var(--size-hit)] w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-control px-3 py-2 text-left focus:outline-none focus-visible:shadow-focus"
  >
    <Icon name="chevron" size={14} class="text-text-muted {open ? 'rotate-90' : ''}" />
    <span class="font-mono text-xs text-text-muted" data-pr-repo>{request.repo}</span>
    <span class="font-mono text-xs font-semibold text-text" data-pr-tag-text
      >{requestTag(request)}</span
    >
    <span
      class="rounded-pill border px-2 text-xs font-semibold tracking-label uppercase {badge.tone}"
      data-pr-state>{badge.word}</span
    >
    <span class="ml-auto text-xs text-text-muted" data-pr-summary>{summary}</span>
    {#if comments.length > 0}
      <span class="text-xs text-text-muted" data-pr-comment-count>{commentText}</span>
    {/if}
    <span class="w-full min-w-0 truncate pl-5 text-sm text-text" data-pr-title>{request.title}</span
    >
  </button>
  {#if open && hasFailed}
    <div class="flex flex-wrap items-center gap-3 border-t border-line-faint px-3 py-1.5">
      <Button busy={rerunning} onclick={() => void rerunFailed()}>Rerun failed checks</Button>
      {#if rerunError !== null}
        <div class="min-w-0 flex-1" data-rerun-error><ErrorText message={rerunError} /></div>
      {/if}
    </div>
  {/if}
  {#if open}
    <ul id={listId} class="flex flex-col" data-pr-checks>
      {#if request.noJobs}
        <li class="border-t border-line-faint px-3 py-2 text-sm text-text-muted" data-no-jobs>
          No jobs
        </li>
      {:else}
        {#each request.checks as check (check.id)}
          <CheckRow
            {check}
            host={request.host}
            requestId={request.id}
            {onopen}
            onviewlog={(c) => onviewlog(request, c)}
          />
        {/each}
      {/if}
    </ul>
  {/if}
  {#if open && comments.length > 0}
    <div class="flex flex-wrap items-center gap-3 border-t border-line-faint px-3 py-1.5">
      <span class="text-xs text-text-muted" data-pr-comments-summary>{commentText}</span>
      {#if freshComments > 0}
        <Button busy={sendingComments} onclick={() => void sendNewComments()}
          >Send new comments to brain</Button
        >
      {/if}
      {#if commentError !== null}
        <div class="min-w-0 flex-1" data-comments-error><ErrorText message={commentError} /></div>
      {/if}
    </div>
    <PrCommentList requestId={request.id} {comments} />
  {/if}
</li>
