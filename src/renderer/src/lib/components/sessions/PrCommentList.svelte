<script lang="ts">
  import type { RequestCommentView } from '@shared/types/forge'
  import { messageFor } from '../../ipc/messages'
  import ErrorText from '../ui/ErrorText.svelte'
  import { relativeTime } from '../../relative-time'
  import { pullRequests } from '../../stores/pull-requests.svelte'
  import Button from '../ui/Button.svelte'

  interface Props {
    requestId: string
    comments: readonly RequestCommentView[]
  }

  let { requestId, comments }: Props = $props()

  let sendingId = $state<string | null>(null)
  let sendError = $state<string | null>(null)

  async function send(comment: RequestCommentView): Promise<void> {
    sendingId = comment.id
    sendError = null
    const error = await pullRequests.sendComments(requestId, [comment.id])
    sendingId = null
    if (error) sendError = messageFor(error)
  }
</script>

<ul class="m-0 flex list-none flex-col p-0" data-pr-comments>
  {#each comments as comment (comment.id)}
    <li
      class="flex flex-col gap-1 border-t border-line-faint px-3 py-2 text-sm"
      data-pr-comment={comment.status}
      data-own={comment.isOwn ? '' : undefined}
    >
      <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-text-muted">
        <span class="font-semibold text-text" data-comment-author>{comment.author}</span>
        {#if comment.isOwn}<span data-comment-own>(you)</span>{/if}
        <span data-comment-time>{relativeTime(comment.createdAt)}</span>
        {#if comment.path !== null}
          <span class="min-w-0 font-mono break-all" data-comment-where
            >{comment.path}{comment.line !== null ? `:${comment.line}` : ''}</span
          >
        {/if}
        {#if comment.status === 'new'}
          <span
            class="rounded-control border border-accent/45 px-1.5 font-semibold text-accent"
            data-comment-new>New</span
          >
        {/if}
        {#if comment.status === 'sent'}
          <span
            class="rounded-control border border-border-strong px-1.5 font-semibold text-text-muted"
            data-comment-sent>Sent</span
          >
        {/if}
        {#if comment.editedSinceSent}
          <span
            class="rounded-control border border-attention/60 bg-attention/10 px-1.5 font-semibold text-attention-text"
            data-comment-edited>Edited since sent</span
          >
        {/if}
      </div>
      <p class="m-0 break-words whitespace-pre-wrap text-text" data-comment-body>{comment.body}</p>
      {#if !comment.isOwn}
        <div>
          <Button
            ariaLabel="Send comment from {comment.author} to brain"
            busy={sendingId === comment.id}
            onclick={() => void send(comment)}>Send to brain</Button
          >
        </div>
      {/if}
    </li>
  {/each}
  {#if sendError !== null}
    <li class="px-3 py-1" data-comment-error><ErrorText message={sendError} /></li>
  {/if}
</ul>
