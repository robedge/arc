<script lang="ts">
  import type { ReviewNote, ReviewPrComment } from '@shared/types/review'
  import { messageFor } from '../../ipc/messages'
  import ErrorText from '../ui/ErrorText.svelte'
  import { review } from '../../stores/review.svelte'
  import { toasts } from '../../stores/toasts.svelte'
  import Button from '../ui/Button.svelte'
  import { relativeTime } from '../../relative-time'
  import NoteComposer from './NoteComposer.svelte'

  interface Props {
    notes?: readonly ReviewNote[]
    /** Reviewers' comments from the request (variant `pr-comment`): no reply, resolve, edit or delete. */
    prComments?: readonly ReviewPrComment[]
    /** Names each note's line; for notes that are not shown under their line. */
    showLine?: boolean
  }

  let { notes = [], prComments = [], showLine = false }: Props = $props()

  let editing = $state<string | null>(null)
  let sendingId = $state<string | null>(null)
  let sendError = $state<string | null>(null)

  async function sendComment(comment: ReviewPrComment): Promise<void> {
    sendingId = comment.id
    sendError = null
    const error = await review.sendPrComment(comment)
    sendingId = null
    if (error) sendError = messageFor(error)
  }

  async function remove(note: ReviewNote): Promise<void> {
    const error = await review.deleteNote(note.id)
    if (error) toasts.show(messageFor(error), 'error')
  }
</script>

<ul class="m-0 flex list-none flex-col gap-2 p-0" data-note-thread>
  {#each notes as note (note.id)}
    <li
      class="rounded-control border border-border-strong bg-surface-panel p-2 text-sm text-text"
      data-note={note.state}
    >
      {#if editing === note.id}
        <NoteComposer
          id="note-edit-{note.id}"
          label="Edit note on line {note.line} ({note.side})"
          initial={note.body}
          onsave={async (body) => {
            const error = await review.updateNote(note.id, body)
            if (!error) editing = null
            return error
          }}
          oncancel={() => (editing = null)}
        />
      {:else}
        {#if showLine}
          <p class="m-0 mb-1 font-mono text-xs text-text-muted" data-note-line>
            line {note.line} ({note.side})
          </p>
        {/if}
        <p class="m-0 break-words whitespace-pre-wrap" data-note-body>{note.body}</p>
        <div class="mt-2 flex flex-wrap items-center gap-2">
          {#if note.state === 'sent'}
            <span
              class="rounded-control border border-border-strong px-1.5 text-xs font-semibold text-text-muted"
              data-note-sent>Sent</span
            >
          {/if}
          {#if note.stale}
            <span
              class="rounded-control border border-attention/60 bg-attention/10 px-1.5 text-xs font-semibold text-attention-text"
              data-note-stale>Changed since you wrote this</span
            >
          {/if}
          {#if note.state === 'draft'}
            <Button onclick={() => (editing = note.id)}>Edit</Button>
            <Button onclick={() => void remove(note)}>Delete</Button>
          {/if}
        </div>
      {/if}
    </li>
  {/each}
  {#each prComments as comment (comment.id)}
    <li
      class="rounded-control border border-accent/45 bg-surface-panel p-2 text-sm text-text"
      data-pr-comment={comment.status}
      data-line-gone={comment.lineGone ? '' : undefined}
    >
      <p class="m-0 mb-1 flex flex-wrap items-center gap-x-2 text-xs text-text-muted">
        <span class="font-semibold text-text" data-comment-author>{comment.author}</span>
        <span data-comment-on>on {comment.tag}</span>
        <span data-comment-time>{relativeTime(comment.createdAt)}</span>
        {#if showLine || comment.lineGone}
          <span class="font-mono" data-note-line>line {comment.line} ({comment.side})</span>
        {/if}
      </p>
      <p class="m-0 break-words whitespace-pre-wrap" data-comment-body>{comment.body}</p>
      <div class="mt-2 flex flex-wrap items-center gap-2">
        {#if comment.status === 'sent'}
          <span
            class="rounded-control border border-border-strong px-1.5 text-xs font-semibold text-text-muted"
            data-comment-sent>Sent</span
          >
        {/if}
        {#if comment.editedSinceSent}
          <span
            class="rounded-control border border-attention/60 bg-attention/10 px-1.5 text-xs font-semibold text-attention-text"
            data-comment-edited>Edited since sent</span
          >
        {/if}
        {#if comment.changedSince}
          <span
            class="rounded-control border border-attention/60 bg-attention/10 px-1.5 text-xs font-semibold text-attention-text"
            data-comment-changed>Changed since this comment</span
          >
        {/if}
        {#if !comment.isOwn}
          <Button
            ariaLabel="Send comment from {comment.author} to brain"
            busy={sendingId === comment.id}
            onclick={() => void sendComment(comment)}>Send to brain</Button
          >
        {/if}
      </div>
    </li>
  {/each}
  {#if sendError !== null}
    <li data-comment-error><ErrorText message={sendError} /></li>
  {/if}
</ul>
