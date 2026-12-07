import { z } from 'zod'
import type {
  CheckLog,
  ForgeCreatePreview,
  ForgeDraftChunk,
  ForgeDraftDone,
  ForgeDraftText,
  ForgeHostStatus,
  ForgeProjectStatus,
  RequestView,
  SessionRequests
} from '../types/forge'
import type {
  ReviewFileDiff,
  ReviewNote,
  ReviewPushPreview,
  ReviewPushResult,
  ReviewRequestSummary,
  ReviewSnapshot,
  ReviewUndoPreview
} from '../types/review'
import { IMPORT_MAX_BYTES } from '../limits'
import { ATTACHMENTS_MAX_PER_MESSAGE } from '../attachments'
import type { MessageAttachmentView, StageResult } from '../attachments'
import { PROVIDER_IDS } from '../types/provider'
import type {
  AppSettings,
  BypassReport,
  ProviderModels,
  ProviderStatusMap
} from '../types/provider'
import {
  agentLoadOffSchema,
  modelRefSchema,
  voiceEndPauseMsSchema,
  voiceIdSchema,
  voiceSpeakPolicySchema,
  voiceSpeedSchema,
  workersPrefSchema
} from '../provider-schemas'
import type { CodexLoadData, CursorLoadData, LoadCatalogueData } from '../types/agent-load'
import type { CommandInfo } from '../types/commands'
import type { PluginProgress, PluginRow } from '../types/plugins'
import type { PlanSnapshot, SessionUsage, UsageReport } from '../types/usage'
import type { Group } from '../types/group'
import type {
  MicStatus,
  VoiceEngineState,
  VoiceErrorCode,
  VoiceModelProgress,
  VoiceModelStatus
} from '../types/voice'
import type {
  AcceptAllResult,
  AcceptOutcome,
  KnowledgeSuggestionView
} from '../types/knowledge-suggestion'
import type { Section } from '../types/section'
import type { ImportReport, ItemContent, ItemSummary } from '../types/item'
import type { AddProjectsResult, Project } from '../types/project'
import type {
  BrainState,
  AttentionView,
  CreateSessionResult,
  OpenSessionResult,
  ResolveDirtyResult,
  AnswerBranchQuestionResult,
  SessionEventEntry,
  PlanView,
  SessionHeader,
  SessionMessage,
  SessionSummary,
  WorkerDetails,
  WorkerView
} from '../types/session'
import type {
  StorageExportPickResult,
  StorageExportResult,
  StorageLocateResult,
  StoragePickResult,
  StorageProgressPhase,
  StorageState
} from '../types/storage'

/** The longest line `workers:send-input` accepts. */
export const WORKER_INPUT_MAX_CHARS = 20_000

/**
 * Request schemas, one entry per channel. Adding a channel is one entry here
 * plus one entry in `ChannelResponses`; main validates with these schemas and
 * the preload derives its allowlist from the keys.
 */
/** A ULID made by the main process. */
const draftIdSchema = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/)
/** The attachment fields of a message: shared by `sessions:send-message` and `sessions:create`. */
const attachmentFields = {
  draftId: draftIdSchema.optional(),
  attachmentIds: z
    .array(draftIdSchema)
    .max(ATTACHMENTS_MAX_PER_MESSAGE)
    .refine((ids) => new Set(ids).size === ids.length, 'duplicate attachment id')
    .optional()
}
/** Ids need their draft, and a message needs text or files. */
function checkMessageFiles(
  v: { draftId?: string | undefined; attachmentIds?: string[] | undefined },
  text: string,
  textPath: string,
  ctx: z.RefinementCtx
): void {
  const hasFiles = (v.attachmentIds?.length ?? 0) > 0
  if (hasFiles && v.draftId === undefined) {
    ctx.addIssue({ code: 'custom', path: ['draftId'], message: 'draftId is required' })
  }
  if (text.trim() === '' && !hasFiles) {
    ctx.addIssue({ code: 'custom', path: [textPath], message: `${textPath} is required` })
  }
}

const voiceUtteranceIdSchema = z.string().min(1).max(64)

export const channelSchemas = {
  'app:ping': z.object({}).strict(),
  // The renderer finished flushing unsaved work after `app:before-close`.
  'app:close-ready': z.object({}).strict(),
  'groups:list': z.object({}).strict(),
  // Shape only; GroupService owns the name rules so callers get specific error codes.
  'groups:create': z.object({ name: z.string() }).strict(),
  'groups:rename': z.object({ groupId: z.string(), name: z.string() }).strict(),
  // `exportTo` is a token from `storage:pick-export-folder`: the knowledge is exported and verified first; if that fails nothing is deleted.
  'groups:delete': z.object({ groupId: z.string(), exportTo: z.string().optional() }).strict(),
  // The renderer calls this when the user selects a group; drives availability checks.
  'groups:open': z.object({ groupId: z.string() }).strict(),
  'projects:list': z.object({ groupId: z.string() }).strict(),
  'projects:pick': z.object({ groupId: z.string() }).strict(),
  'projects:add': z.object({ groupId: z.string(), paths: z.array(z.string()) }).strict(),
  'projects:remove': z.object({ groupId: z.string(), projectId: z.string() }).strict(),
  'projects:relocate': z.object({ groupId: z.string(), projectId: z.string() }).strict(),
  'sections:list': z.object({ groupId: z.string() }).strict(),
  // Shape only; SectionService owns the name rules.
  'sections:create': z.object({ groupId: z.string(), name: z.string() }).strict(),
  'sections:rename': z.object({ sectionId: z.string(), name: z.string() }).strict(),
  'sections:delete': z.object({ sectionId: z.string() }).strict(),
  // Shape only; KnowledgeService owns the title/description rules.
  'items:list': z.object({ sectionId: z.string() }).strict(),
  'items:read': z.object({ itemId: z.string() }).strict(),
  'items:create': z
    .object({ sectionId: z.string(), title: z.string(), description: z.string().optional() })
    .strict(),
  'items:save': z
    .object({ itemId: z.string(), content: z.string(), baseRevision: z.string() })
    .strict(),
  'items:rename': z.object({ itemId: z.string(), title: z.string() }).strict(),
  'items:set-description': z.object({ itemId: z.string(), description: z.string() }).strict(),
  'items:delete': z.object({ itemId: z.string() }).strict(),
  'items:pick-import': z.object({ sectionId: z.string() }).strict(),
  'items:import': z
    .object({
      sectionId: z.string(),
      paths: z.array(z.string()),
      onConflict: z.record(z.string(), z.enum(['replace', 'keepBoth', 'skip'])).optional()
    })
    .strict(),
  // Shape only; KnowledgeService owns the url/title/description rules.
  'links:upsert': z
    .object({
      sectionId: z.string(),
      itemId: z.string().optional(),
      url: z.string(),
      title: z.string().optional(),
      description: z.string().optional()
    })
    .strict(),
  'shell:open-link': z.object({ itemId: z.string() }).strict(),
  'shell:open-url': z.object({ url: z.string() }).strict(),
  // Ids only: main resolves the path itself (itemId > sectionId > the group's knowledge root).
  'shell:reveal': z
    .object({
      groupId: z.string(),
      sectionId: z.string().optional(),
      itemId: z.string().optional()
    })
    .strict(),
  'storage:get': z.object({ groupId: z.string() }).strict(),
  // Opens the native folder picker in main and preflights the choice; the path never comes from the renderer.
  'storage:pick-folder': z.object({ groupId: z.string() }).strict(),
  // `token` is the one returned by `storage:pick-folder` for this group.
  'storage:link': z
    .object({
      groupId: z.string(),
      token: z.string(),
      choice: z.enum(['move', 'folder-only'])
    })
    .strict(),
  // Linked groups only. The linked folder is never modified. `restore-kept` needs earlier in-app
  // knowledge kept aside; `keep-current` needs the linked folder to be available.
  'storage:unlink': z
    .object({ groupId: z.string(), choice: z.enum(['keep-current', 'restore-kept']) })
    .strict(),
  // Opens the native folder picker in main; relinks the group to the chosen folder.
  'storage:locate': z.object({ groupId: z.string() }).strict(),
  // The linked folder is missing: switch to app storage (restores kept-aside knowledge, else starts empty).
  'storage:use-app-storage': z.object({ groupId: z.string() }).strict(),
  // Opens the native folder picker in main for an export destination; the path never comes from the renderer.
  'storage:pick-export-folder': z.object({ groupId: z.string() }).strict(),
  // Copies the whole knowledge root (including .arc/) to `<chosen>/<group name>-knowledge/` and verifies it.
  'storage:export': z.object({ groupId: z.string(), token: z.string() }).strict(),
  'providers:get': z.object({}).strict(),
  // Re-runs the login-shell PATH resolve and the check for one provider, or for all of them.
  'providers:check': z.object({ provider: z.enum(PROVIDER_IDS).optional() }).strict(),
  // The user dismissed the one-time update notice for this version (`providers.update_dismissed.<provider>`).
  // Pushes `providers:changed`; the Providers page still shows the update.
  'providers:dismiss-update': z
    .object({ provider: z.enum(PROVIDER_IDS), version: z.string().min(1) })
    .strict(),
  // Restart Arc (the "Restart Arc to finish updating" modal): `app.relaunch()`, then the normal quit path.
  'app:relaunch': z.object({}).strict(),
  // The models each provider offers, for the pickers. Tech spec 2.8 folds them into `providers:get`; they
  // are a separate channel because the status map is keyed by provider id. Codex lists nothing unless its
  // status is ok; the Codex list is loaded here when it is missing or older than 24 hours.
  'providers:models': z.object({}).strict(),
  // What can skip Arc's approvals (the user's allow-capable Claude hook events and the Codex allow
  // rules Arc's own rules do not cover), for the warning in Settings. Read from disk on each call.
  'providers:bypass': z.object({}).strict(),
  // The defaults that new sessions copy. Existing sessions never change when these do.
  'settings:get': z.object({}).strict(),
  // Any subset of the keys; returns every key and pushes `settings:changed`.
  'settings:set': z
    .object({
      'providers.brain': modelRefSchema.optional(),
      'providers.workers': workersPrefSchema.optional(),
      'usage.checkClaudePlanOnLaunch': z.boolean().optional(),
      'knowledge.suggestOnFinish': z.boolean().optional(),
      'approvals.skipAllByDefault': z.boolean().optional(),
      'agents.loadOff': agentLoadOffSchema.optional(),
      'voice.voiceId': voiceIdSchema.optional(),
      'voice.speed': voiceSpeedSchema.optional(),
      'voice.speakPolicy': voiceSpeakPolicySchema.optional(),
      'voice.muted': z.boolean().optional(),
      'voice.endPauseMs': voiceEndPauseMsSchema.optional()
    })
    .strict(),
  'sessions:list': z.object({ groupId: z.string() }).strict(),
  'sessions:attention-summary': z.object({}).strict(),
  // The user's answer: approve or deny a permission request, or text, structured answers or a decline for a question.
  'attention:answer': z.union([
    // `always` (only with approve: true) also stores a rule that approves matching requests for the rest of the session.
    z
      .object({ requestId: z.string(), approve: z.boolean(), always: z.boolean().optional() })
      .strict()
      .refine((v) => v.always !== true || v.approve),
    z.object({ requestId: z.string(), text: z.string().min(1) }).strict(),
    // A structured question (`AttentionView.questions`): per question text, the chosen labels, or one
    // typed string. Several questions of one call are answered together.
    z
      .object({
        requestId: z.string(),
        answers: z.record(z.string(), z.array(z.string().min(1).max(4000)).min(1).max(50))
      })
      .strict(),
    // Dismissing a command's question: the command is told "The user declined to answer."
    z.object({ requestId: z.string(), decline: z.literal(true) }).strict()
  ]),
  'sessions:create': z
    .object({
      groupId: z.string(),
      // Empty only when attachments come with it.
      request: z.string(),
      mode: z.enum(['plan_first', 'autonomous']),
      workerLimit: z.number().int().min(1).max(6),
      // The brain picked in the dialog; saved as the Settings brain default.
      brainModel: modelRefSchema.optional(),
      // Start with Skip all approvals on; left out, the Settings default applies.
      skipApprovals: z.boolean().optional(),
      ...attachmentFields
    })
    .strict()
    .superRefine((v, ctx) => checkMessageFiles(v, v.request, 'request', ctx)),
  'sessions:open': z.object({ sessionId: z.string() }).strict(),
  'commands:list': z.object({ sessionId: z.string() }).strict(),
  'commands:refresh': z.object({ sessionId: z.string() }).strict(),
  // What Arc agents can load, with size estimates (spec 009); the switches themselves are the `agents.loadOff` setting.
  'agent-load:get': z.object({}).strict(),
  // The user's Codex MCP servers for the same page; asked apart because Codex has to start to list them.
  'agent-load:codex': z.object({}).strict(),
  // The user's Cursor MCP servers (their mcp.json files), asked apart so a slow Cursor check never holds the page.
  'agent-load:cursor': z.object({}).strict(),
  'plugins:list': z.object({}).strict(),
  'plugins:install': z
    .object({
      name: z.string().trim().min(1).max(200),
      marketplace: z.string().trim().min(1).max(200).optional()
    })
    .strict(),
  'plugins:update': z.object({ id: z.string().min(1).max(400) }).strict(),
  'plugins:uninstall': z.object({ id: z.string().min(1).max(400) }).strict(),
  'plugins:check-updates': z.object({}).strict(),
  'review:get': z.object({ sessionId: z.string() }).strict(),
  'review:set-reviewed': z
    .object({
      sessionId: z.string(),
      projectId: z.string(),
      path: z.string().min(1),
      reviewed: z.boolean()
    })
    .strict(),
  'review:undo-preview': z
    .object({ sessionId: z.string(), projectId: z.string(), path: z.string().min(1) })
    .strict(),
  'review:undo': z
    .object({ sessionId: z.string(), projectId: z.string(), path: z.string().min(1) })
    .strict(),
  'review:push-preview': z.object({ sessionId: z.string(), projectId: z.string() }).strict(),
  'review:push': z
    .object({ sessionId: z.string(), projectId: z.string(), confirm: z.literal(true) })
    .strict(),
  'review:note-create': z
    .object({
      sessionId: z.string(),
      projectId: z.string(),
      path: z.string().min(1),
      side: z.enum(['old', 'new']),
      line: z.number().int().min(1),
      lineText: z.string(),
      body: z.string()
    })
    .strict(),
  'review:note-update': z.object({ noteId: z.string(), body: z.string() }).strict(),
  'review:note-delete': z.object({ noteId: z.string() }).strict(),
  'review:send-notes': z.object({ sessionId: z.string() }).strict(),
  'review:file': z
    .object({
      sessionId: z.string(),
      projectId: z.string(),
      path: z.string().min(1),
      source: z.enum(['session', 'uncommitted']).optional(),
      showAnyway: z.boolean().optional()
    })
    .strict(),
  // Pull and merge requests (spec 017). The renderer never supplies an address: `forge:open-external` names a stored request.
  'forge:status': z.object({ sessionId: z.string() }).strict(),
  'forge:recheck-auth': z.object({ host: z.enum(['github', 'gitlab']) }).strict(),
  'forge:open-external': z.object({ requestId: z.string().min(1) }).strict(),
  'forge:branches': z.object({ sessionId: z.string(), projectId: z.string() }).strict(),
  'forge:draft-template': z.object({ sessionId: z.string(), projectId: z.string() }).strict(),
  // The brain drafts the title and description; chunks come back as `forge:draft-chunk` and `forge:draft-done`.
  'forge:draft-start': z.object({ sessionId: z.string(), projectId: z.string() }).strict(),
  'forge:draft-cancel': z.object({ draftId: z.string().min(1) }).strict(),
  'forge:create-preview': z
    .object({
      sessionId: z.string(),
      projectId: z.string(),
      base: z.string().min(1).max(250),
      title: z.string().max(256),
      draft: z.boolean()
    })
    .strict(),
  // Opens a request on the host: only the user's click on Open sends `confirm: true`.
  'forge:create': z
    .object({
      sessionId: z.string(),
      projectId: z.string(),
      base: z.string().min(1).max(250),
      title: z.string().trim().min(1).max(256),
      body: z.string().max(60_000),
      draft: z.boolean(),
      confirm: z.literal(true)
    })
    .strict(),
  // The session's requests and their checks (spec 017). `forge:refresh` reads the host now; `forge:watch` names the session on screen.
  'forge:list': z.object({ sessionId: z.string() }).strict(),
  'forge:refresh': z.object({ sessionId: z.string() }).strict(),
  'forge:watch': z.object({ sessionId: z.string().nullable() }).strict(),
  // A check's log is fetched when the user opens it and never stored. `full: false` is the last 500 lines.
  'forge:log': z.object({ checkId: z.string().min(1), full: z.boolean() }).strict(),
  // Starts a check, or every failed check of a request, again: only the user's click on Rerun sends this.
  'forge:rerun': z
    .object({
      requestId: z.string().min(1),
      checkId: z.union([z.literal('failed'), z.string().min(1)])
    })
    .strict(),
  // One failed check as a message to the brain: ids only, the log is read in the main process (spec 017, 2.6).
  'forge:send-check': z
    .object({
      sessionId: z.string().min(1),
      requestId: z.string().min(1),
      checkId: z.string().min(1)
    })
    .strict(),
  // Reviewers' comments as a message to the brain: ids only, the text comes from what Arc stored (spec 017, 2.3). No `commentIds` means every comment not sent yet and not the user's own.
  'forge:send-comments': z
    .object({
      sessionId: z.string().min(1),
      requestId: z.string().min(1),
      commentIds: z.array(z.string().min(1)).min(1).max(200).optional()
    })
    .strict(),
  // `token` comes from a `needsDirtyChoice` result of `sessions:open`. A missing choice for a dirty repo counts as 'cancel'.
  'sessions:resolve-dirty': z
    .object({
      token: z.string(),
      choices: z.record(z.string(), z.enum(['stash', 'commit', 'carry', 'cancel']))
    })
    .strict(),
  // The user's choice for a Needs attention card "Unsaved changes in <project>" (spec 013).
  'sessions:answer-branch-question': z
    .object({
      questionId: z.string(),
      choice: z.enum(['stash', 'commit', 'carry', 'skip'])
    })
    .strict(),
  'sessions:rename': z.object({ sessionId: z.string(), name: z.string() }).strict(),
  // Any subset; a `brainModel` change applies from the brain's next turn, `workers` from the next worker.
  // `brainModel` must be a model its provider offers (a Claude alias or reported id, a listed Codex or
  // Cursor model); anything else is refused with `VALIDATION_FAILED`.
  'sessions:set-config': z
    .object({
      sessionId: z.string(),
      mode: z.enum(['plan_first', 'autonomous']).optional(),
      workerLimit: z.number().int().min(1).max(6).optional(),
      workers: workersPrefSchema.optional(),
      brainModel: modelRefSchema.optional(),
      // Approve every protected request automatically, except pushes and merge/pull requests.
      autoApprove: z.boolean().optional(),
      // Skip every approval except pushes, merge/pull requests and questions.
      skipApprovals: z.boolean().optional()
    })
    .strict(),
  // Removes one "Always allow this in this session" rule; returns the updated header.
  'sessions:remove-allow-rule': z.object({ sessionId: z.string(), ruleId: z.string() }).strict(),
  // Text may be empty only with attachments; `attachmentIds` are staged under `draftId`.
  'sessions:send-message': z
    .object({
      sessionId: z.string(),
      text: z.string(),
      // Set by Nova for a message typed by voice; the brain is not told.
      spoken: z.boolean().optional(),
      ...attachmentFields
    })
    .strict()
    .superRefine((v, ctx) => checkMessageFiles(v, v.text, 'text', ctx)),
  'sessions:stop-reply': z.object({ sessionId: z.string() }).strict(),
  'sessions:delete': z.object({ sessionId: z.string() }).strict(),
  // `models` maps a proposed worker's name to the provider and model picked on the plan card.
  'sessions:plan-decision': z
    .object({
      sessionId: z.string(),
      planId: z.string(),
      decision: z.enum(['approve', 'ask-changes', 'reject']),
      models: z.record(z.string(), modelRefSchema).optional()
    })
    .strict(),
  'workers:get': z.object({ workerId: z.string() }).strict(),
  // The session's token usage: total and one entry per agent. Kept live by `usage:session-changed`.
  'usage:get-session': z.object({ sessionId: z.string() }).strict(),
  // The Usage page's data for a range. Kept fresh by the `usage:changed` invalidation push.
  'usage:get-report': z.object({ range: z.enum(['today', '7d', '30d', 'all']) }).strict(),
  // Dismisses a suggestion for good; the session's snapshot and `usage:changed` follow as pushes.
  'usage:dismiss-suggestion': z.object({ id: z.string() }).strict(),
  // The speech models: what is on disk, then start (or join) the download, then remove them all.
  'voice:models-status': z.object({}).strict(),
  'voice:download-models': z.object({}).strict(),
  'voice:delete-models': z.object({}).strict(),
  // The microphone: macOS status, the system prompt (only while undecided), the Privacy settings pane.
  'voice:mic-status': z.object({}).strict(),
  'voice:ask-mic': z.object({}).strict(),
  'voice:open-mic-settings': z.object({}).strict(),
  // The speech engine and one utterance at a time; audio itself goes over the `voice:pcm` send channel.
  'voice:open': z.object({}).strict(),
  'voice:close': z.object({}).strict(),
  'voice:begin-utterance': z.object({ utteranceId: voiceUtteranceIdSchema }).strict(),
  'voice:end-utterance': z.object({ utteranceId: voiceUtteranceIdSchema }).strict(),
  'voice:cancel-utterance': z.object({ utteranceId: voiceUtteranceIdSchema }).strict(),
  'knowledge-suggestions:list': z.object({ sessionId: z.string() }).strict(),
  'knowledge-suggestions:discard': z.object({ id: z.string() }).strict(),
  'attachments:new-draft': z.object({}).strict(),
  'attachments:stage-paths': z
    .object({ draftId: draftIdSchema, paths: z.array(z.string()).min(1).max(100) })
    .strict(),
  // One pasted image. Arrives structured-cloned as a Uint8Array (a Buffer is one too); the size and
  // the real type are checked in the service, so the claimed mime is only a bounded string.
  'attachments:stage-bytes': z
    .object({ draftId: draftIdSchema, bytes: z.instanceof(Uint8Array), mime: z.string().max(100) })
    .strict(),
  'attachments:pick': z.object({ draftId: draftIdSchema }).strict(),
  'attachments:remove': z.object({ draftId: draftIdSchema, id: draftIdSchema }).strict(),
  'attachments:discard-draft': z.object({ draftId: draftIdSchema }).strict(),
  'knowledge-suggestions:accept-all': z.object({ sessionId: z.string() }).strict(),
  'knowledge-suggestions:discard-all': z.object({ sessionId: z.string() }).strict(),
  'knowledge-suggestions:current': z.object({ id: z.string() }).strict(),
  'knowledge-suggestions:result-text': z.object({ id: z.string() }).strict(),
  'knowledge-suggestions:accept': z
    .object({
      id: z.string(),
      edits: z
        .object({
          text: z.string().max(IMPORT_MAX_BYTES).optional(),
          name: z.string().min(1).max(80).optional(),
          sectionId: z.string().min(1).optional()
        })
        .strict()
        .optional()
    })
    .strict(),
  // The plan meters per set-up provider and the open plan notices. Kept live by `plan:changed`.
  'plan:get': z.object({}).strict(),
  // Reads the Codex limits now (Claude's come from the agents' own events); answers like `plan:get`.
  'plan:refresh': z.object({}).strict(),
  // Dismisses one plan notice by its key and pushes `plan:changed`.
  'plan:dismiss-notice': z.object({ key: z.string() }).strict(),
  'workers:open-terminal': z.object({ workerId: z.string() }).strict(),
  'workers:stop': z.object({ workerId: z.string() }).strict(),
  'workers:remove': z.object({ workerId: z.string() }).strict(),
  'workers:step-in': z.object({ workerId: z.string() }).strict(),
  'workers:hand-back': z.object({ workerId: z.string() }).strict(),
  'workers:send-input': z
    .object({ workerId: z.string(), text: z.string().min(1).max(WORKER_INPUT_MAX_CHARS) })
    .strict(),
  'workers:interrupt': z.object({ workerId: z.string() }).strict(),
  // One worker, or every worker of the session that can be continued.
  'workers:continue': z.union([
    z.object({ workerId: z.string() }).strict(),
    z.object({ sessionId: z.string(), all: z.literal(true) }).strict()
  ]),
  // "Not now" on a prompt message (`SessionMessage.prompt`).
  'sessions:dismiss-prompt': z
    .object({ sessionId: z.string(), messageId: z.number().int() })
    .strict(),
  'sessions:page-messages': z
    .object({
      sessionId: z.string(),
      beforeId: z.number().int(),
      limit: z.number().int().min(1).max(200)
    })
    .strict()
}

/** Response payload (the `data` of the Result) per channel. */
export interface ChannelResponses {
  'app:ping': { version: string }
  'app:close-ready': void
  'groups:list': Group[]
  'groups:create': Group
  'groups:rename': Group
  'groups:delete': void
  'groups:open': void
  'projects:list': Project[]
  'projects:pick': AddProjectsResult
  'projects:add': AddProjectsResult
  'projects:remove': void
  'projects:relocate': Project
  'sections:list': Section[]
  'sections:create': Section
  'sections:rename': Section
  'sections:delete': { removed: number }
  'items:list': ItemSummary[]
  'items:read': ItemContent
  'items:create': ItemSummary
  'items:save': { revision: string }
  'items:rename': ItemSummary
  'items:set-description': void
  'items:delete': void
  'items:pick-import': ImportReport
  'items:import': ImportReport
  'links:upsert': ItemSummary
  'shell:open-link': void
  'shell:open-url': void
  'shell:reveal': void
  'storage:get': StorageState
  'storage:pick-folder': StoragePickResult
  'storage:link': StorageState
  'storage:unlink': StorageState
  'storage:locate': StorageLocateResult
  'storage:use-app-storage': StorageState
  'storage:pick-export-folder': StorageExportPickResult
  'storage:export': StorageExportResult
  'providers:get': ProviderStatusMap
  'providers:check': ProviderStatusMap
  'providers:dismiss-update': ProviderStatusMap
  'app:relaunch': void
  'providers:models': ProviderModels
  'providers:bypass': BypassReport
  'settings:get': AppSettings
  'settings:set': AppSettings
  'sessions:list': SessionSummary[]
  /** Pending requests with the user per group, and the groups with a failed check on an open request, for the sidebar dots. */
  'sessions:attention-summary': { byGroup: Record<string, number>; failedChecksGroups: string[] }
  'attention:answer': void
  'sessions:create': CreateSessionResult
  /** The snapshot, or `needsDirtyChoice` when a repo with unsaved changes is not on the session branch yet; nothing is switched until `sessions:resolve-dirty`. */
  'sessions:open': OpenSessionResult
  /** The `/` list of a session: user and plugin commands plus its repositories' saved commands. Error `SESSION_NOT_FOUND`, `INTERNAL` when every probe failed. */
  'commands:list': CommandInfo[]
  /** Rebuilds the plugin view and probes again, ignoring the cache. Same errors as `commands:list`. */
  'commands:refresh': CommandInfo[]
  /** What Claude loads for the user: plugins, user-level servers and tools, with each item's on/off state. */
  'agent-load:get': LoadCatalogueData
  'agent-load:codex': CodexLoadData
  'agent-load:cursor': CursorLoadData
  /** The user's installed plugins (user scope) with description, counts and flags. Error `PLUGIN_FAILED` (`details.reason` is the CLI's message). */
  'plugins:list': PluginRow[]
  /** Starts `claude plugin install`; progress arrives as `plugins:progress`. Error `PLUGIN_BUSY` while another change runs. */
  'plugins:install': { opId: string }
  /** Starts `claude plugin update <id>`. Same errors and progress. */
  'plugins:update': { opId: string }
  /** Starts `claude plugin uninstall <id>`. Same errors and progress. */
  'plugins:uninstall': { opId: string }
  /** Starts `claude plugin marketplace update` (refreshes what the Update badges compare with). Same errors and progress. */
  'plugins:check-updates': { opId: string }
  /** What the session changed per repository since its branch started. Error `SESSION_NOT_FOUND` for an unknown session. */
  'review:get': ReviewSnapshot
  /** One file's change, parsed into hunks. Errors `SESSION_NOT_FOUND`, `REVIEW_FILE_NOT_FOUND` (not a changed file of that project). */
  'review:file': ReviewFileDiff
  /** Ticks (`reviewed: true`) or unticks a changed session file. Errors `SESSION_NOT_FOUND`, `REVIEW_FILE_NOT_FOUND` (not a changed file of that project). */
  'review:set-reviewed': void
  /** Labels ("W2") of running workers that changed the file since their base. Errors `SESSION_NOT_FOUND`, `REVIEW_FILE_NOT_FOUND`. */
  'review:undo-preview': ReviewUndoPreview
  /** Puts the file back as it was when the session started, as a new commit on the session branch. Errors `SESSION_NOT_FOUND`, `REVIEW_FILE_NOT_FOUND`, `BRANCH_DIVERGED`, `IO_FAILED`. */
  'review:undo': void
  /** The exact command Push branch will run. Errors `SESSION_NOT_FOUND`, `NO_REMOTE`, `WAITING_FOR_CHECKOUT`. */
  'review:push-preview': ReviewPushPreview
  /** Pushes the session branch to its remote (`confirm: true` only). Errors `SESSION_NOT_FOUND`, `NO_REMOTE`, `WAITING_FOR_CHECKOUT`, `PUSH_FAILED` (`details.reason` is git's message). */
  'review:push': ReviewPushResult
  /** Saves a draft note on a line of the diff. Errors `SESSION_NOT_FOUND`, `REVIEW_FILE_NOT_FOUND`, `VALIDATION_FAILED` (empty or over-long body, or the line is not in the current diff), `TOO_MANY_NOTES` (50 drafts). */
  'review:note-create': ReviewNote
  /** Errors `NOTE_NOT_FOUND`, `NOT_DRAFT` (already sent), `VALIDATION_FAILED` (empty or over-long body). */
  'review:note-update': ReviewNote
  /** Errors `NOTE_NOT_FOUND`, `NOT_DRAFT`. */
  'review:note-delete': void
  /** Posts every draft as one conversation message and marks them sent. Errors `SESSION_NOT_FOUND`, `VALIDATION_FAILED` (no drafts), `CLI_UNAVAILABLE`. */
  'review:send-notes': { messageId: number; count: number }
  /** Per repository of the session: its host and whether the user is signed in to it (spec 017). `unsupported` for another host or no remote. */
  'forge:status': ForgeProjectStatus[]
  /** "Check again": forgets what is known about the host's sign-in and asks the CLI again. */
  'forge:recheck-auth': ForgeHostStatus
  /** Opens a stored request's address in the browser (the renderer sends an id, never an address). Error `VALIDATION_FAILED` for an unknown request. */
  'forge:open-external': void
  /** Remote branches of a repository for the Into list, the branch the session started from first. Errors `SESSION_NOT_FOUND`. */
  'forge:branches': string[]
  /** The title and description the Open dialog starts with: the first request and the commit subjects, plus the Related line. Errors `SESSION_NOT_FOUND`. */
  'forge:draft-template': ForgeDraftText
  /** Starts drafting and returns at once; the draft arrives as `forge:draft-chunk` events and ends with `forge:draft-done`. One draft per repository of a session: a new one cancels the old. Errors `SESSION_NOT_FOUND`. */
  'forge:draft-start': { draftId: string }
  /** Stops a draft (the dialog closed): its process is killed and no further events are sent. */
  'forge:draft-cancel': void
  /** The exact command Open will run. Errors `SESSION_NOT_FOUND`, `FORGE_REJECTED` (unsupported repository), `VALIDATION_FAILED`. */
  'forge:create-preview': ForgeCreatePreview
  /** Opens the request (`confirm: true` only) and stores it. Errors `SESSION_NOT_FOUND`, `VALIDATION_FAILED`, `FORGE_REJECTED` (`details.reason` is the host's message). */
  'forge:create': ReviewRequestSummary
  /** The session's requests with their checks, oldest first, from what Arc stored (no host call); empty for a session without requests. */
  'forge:list': RequestView[]
  /** Reads the session's open and draft requests from the host now, and returns when the read ended. Pushes `session:requests` when something changed. */
  'forge:refresh': void
  /** The session the renderer shows (null for none). Its requests are read every minute instead of every five, and at once when it is named. */
  'forge:watch': void
  /** The check's log, cleaned, opened at the first error. Errors `LOG_UNAVAILABLE` (an outside check, a job without a log, a host that would not give it), `VALIDATION_FAILED` for an unknown check. */
  'forge:log': CheckLog
  /** Starts the check (or `'failed'`: every failed check of the request) again and marks it Running at once. Errors `VALIDATION_FAILED` (unknown request or check), `FORGE_REJECTED` (`details.reason` is the host's message, or "No failed checks to rerun."). */
  'forge:rerun': void
  /** Sends the failed check's name and the log around its error to the brain as one ordinary user message; `messageId` is that message. Errors `VALIDATION_FAILED` (unknown request or check, or the check has not failed), `LOG_UNAVAILABLE`, `SESSION_NOT_FOUND`. */
  'forge:send-check': { messageId: number }
  /** Sends the named comments (or every comment not sent yet and not the user's own) of a request to the brain as one ordinary user message, marks them Sent once it is stored, and pushes `session:requests`. `messageId` is that message. Errors `VALIDATION_FAILED` (unknown request, a comment that is not the request's, or nothing to send), `SESSION_NOT_FOUND`. */
  'forge:send-comments': { messageId: number }
  'sessions:resolve-dirty': ResolveDirtyResult
  /** `not-open` when the question is gone or answered; `failed` re-opens it with the reason (the card shows it). */
  'sessions:answer-branch-question': AnswerBranchQuestionResult
  'sessions:rename': SessionSummary
  /** Error `VALIDATION_FAILED` for a model its provider does not offer (not a Claude alias, 'auto' for workers, a reported model id, a listed Codex or Cursor model). Pushes `session:header`. */
  'sessions:set-config': SessionHeader
  'sessions:remove-allow-rule': SessionHeader
  /** Error `CLI_UNAVAILABLE` (nothing persisted) when Claude Code is missing or signed out; the renderer keeps the draft. */
  /** Error `ATTACHMENT_UNREADABLE` (nothing persisted) when a staged file is gone. `attachments` is empty without files. */
  'sessions:send-message': { messageId: number; attachments: MessageAttachmentView[] }
  'sessions:stop-reply': void
  /** Stops the session's processes, deletes its rows and `userData/sessions/<id>/`. */
  'sessions:delete': void
  /** Error `VALIDATION_FAILED` for a model the provider does not offer (not a Claude alias, a listed Codex model or a reported model id). `approve` starts each worker on its provider and model. */
  'sessions:plan-decision': void
  /** Error `VALIDATION_FAILED` for an unknown worker. */
  'workers:get': WorkerDetails
  'usage:get-session': SessionUsage
  'usage:get-report': UsageReport
  'usage:dismiss-suggestion': void
  /** `fake` is true only under `HARNESS_VOICE_MODELS=fake` (e2e), so the renderer uses its stub speech engine. */
  'voice:models-status': { models: VoiceModelStatus[]; fake?: boolean }
  /** Returns once the download is running; progress and failures arrive as `voice:model-progress` and `voice:error`. A second call while downloading changes nothing. */
  'voice:download-models': Record<string, never>
  'voice:delete-models': Record<string, never>
  'voice:mic-status': { status: MicStatus }
  /** Shows the macOS prompt only while the status is `not-determined`; otherwise reports whether access is granted. */
  'voice:ask-mic': { granted: boolean }
  /** Opens System Settings at Privacy > Microphone (a fixed address; nothing comes from the renderer). */
  'voice:open-mic-settings': Record<string, never>
  /** Starts the speech engine (progress arrives as `voice:engine-state`). Error `VOICE_MODEL_MISSING` while the Whisper model is not ready. */
  'voice:open': Record<string, never>
  /** Stops the speech engine and drops any utterance in flight. */
  'voice:close': Record<string, never>
  'voice:begin-utterance': Record<string, never>
  /** Whisper's text for everything sent since `begin`; an empty string when nothing was recognised. */
  'voice:end-utterance': { text: string }
  'voice:cancel-utterance': Record<string, never>
  /** The brain's waiting knowledge suggestions of a session, newest first. */
  'knowledge-suggestions:list': KnowledgeSuggestionView[]
  /** Discards a waiting suggestion; an id that is not waiting is ignored. */
  'knowledge-suggestions:discard': void
  /** A fresh draft id for one message box. */
  'attachments:new-draft': { draftId: string }
  /** Copies each accepted file into staging; refused files are listed with a reason. Error `VALIDATION_FAILED` for an unknown draft. */
  'attachments:stage-paths': StageResult
  /** Stages one pasted image as `attachments:stage-paths`, named "Pasted image N"; the bytes decide the type, not `mime`. */
  'attachments:stage-bytes': StageResult
  /** Opens the file picker, then stages as `attachments:stage-paths`; a cancelled picker stages nothing. */
  'attachments:pick': StageResult
  'attachments:remove': void
  'attachments:discard-draft': void
  /** Applies a waiting suggestion; a typed error (name taken, write failed, ...) leaves it waiting. */
  'knowledge-suggestions:accept': AcceptOutcome
  /**
   * Applies every waiting suggestion of the session as suggested, oldest first, and never stops on a
   * failure: one that cannot be applied stays waiting and carries its typed error (`{ code, details? }`,
   * the shape a failed single accept gives) in its result.
   */
  'knowledge-suggestions:accept-all': AcceptAllResult
  /** Discards every waiting suggestion of the session. */
  'knowledge-suggestions:discard-all': void
  /**
   * The current body text of the note an update suggestion changes, for "Show current". Errors:
   * `ITEM_NOT_FOUND` (file gone), `SUGGESTION_NOT_FOUND` (unknown or resolved id), `VALIDATION_FAILED`
   * (a new-note suggestion).
   */
  'knowledge-suggestions:current': { text: string }
  /**
   * The full proposed text of a waiting suggestion, for the editor: the new note's text, or an update's
   * full resulting body (no front matter). Error `SUGGESTION_NOT_FOUND` for an unknown or resolved id.
   */
  'knowledge-suggestions:result-text': { text: string }
  'plan:get': PlanSnapshot
  'plan:refresh': PlanSnapshot
  'plan:dismiss-notice': void
  /**
   * The worker's terminal transcript. `backlog` is the last 1 MB for a running worker, or the
   * whole log file (up to the 20 MB cap) for a finished one; `seq` is the last chunk it contains,
   * so the renderer drops `worker:terminal` chunks with `seq <= backlog seq`. `truncated` means
   * older output was cut. Error `VALIDATION_FAILED` for an unknown worker.
   */
  'workers:open-terminal': { backlog: string; seq: number; truncated: boolean }
  /**
   * Stops the worker (stopped by the user) and removes its working copies; commits not in the session
   * branch are discarded, so a user-stopped worker cannot be continued (quit and crash stops keep the
   * working copy). A queued worker is just taken out of the queue. A worker that is not running is left as it is.
   */
  'workers:stop': void
  /**
   * The user takes over a worker: it stops its current step, is marked under the user's control and
   * the brain is told. Error `VALIDATION_FAILED` when the worker is not eligible (queued, finished,
   * a resolver, or already controlled).
   */
  'workers:step-in': void
  /** The worker carries on with its task by itself. Error `VALIDATION_FAILED` when the user is not in control. */
  'workers:hand-back': void
  /** One line to the worker, verbatim (1 to 20,000 characters). Error `VALIDATION_FAILED` when the user is not in control or the worker has no process. */
  'workers:send-input': void
  /** Escape: stops the current reply and nothing else. */
  'workers:interrupt': { outcome: 'idle' | 'acked' | 'sigint' | 'killed' }
  /**
   * Removes a finished worker (done, merged, failed or stopped) from the session: its row is hidden
   * (soft delete, the event log keeps its entries), any working copy left is force-removed and
   * "Removed W1 api-retry" is logged. A Done worker that is not merged loses its commits. Error
   * `VALIDATION_FAILED` for an unknown worker or one that is queued or running ("Stop the worker first").
   * No push: the UI drops the worker when the call returns; snapshots no longer list it.
   */
  'workers:remove': void
  /**
   * Continues stopped workers: respawns each with `--resume <claude session id>` in its existing working
   * copy and sends "You were interrupted. Continue the task." (plus any answers it never received).
   * Only workers stopped by a quit or a crash that still have a working copy qualify; with `workerId`,
   * any other worker is refused with `VALIDATION_FAILED` and `details.reason` ("Stopped by you" workers
   * lost their working copy; removed, running and finished workers cannot be continued). With `all`,
   * the workers that do not qualify are skipped. Workers go starting -> working via `session:worker-changed`;
   * the open "continue-workers" prompt of the session becomes `continued`.
   */
  'workers:continue': void
  /** Marks a prompt message `dismissed` (Not now) and pushes the updated `session:message`. Error `VALIDATION_FAILED` for an unknown or already answered prompt. */
  'sessions:dismiss-prompt': void
  /** Up to `limit` messages older than `beforeId`, ascending. Error `SESSION_NOT_FOUND`. */
  'sessions:page-messages': SessionMessage[]
}

export type Channel = keyof typeof channelSchemas
export type ChannelRequest<C extends Channel> = z.infer<(typeof channelSchemas)[C]>
export type ChannelResponse<C extends Channel> = ChannelResponses[C]

/** Push events (main -> renderer): event name -> payload. */
export interface IpcEvents {
  /** The window is closing; flush unsaved work, then invoke `app:close-ready`. */
  'app:before-close': Record<string, never>
  'availability:changed': {
    groupId: string
    projectId?: string
    /** True when this is the group's linked knowledge folder (no `projectId` then). */
    knowledgeRoot?: boolean
    available: boolean
  }
  'knowledge:changed': KnowledgeChangedPayload
  'storage:progress': StorageProgressPayload
  /** Every provider's status; sent after each check. */
  'providers:changed': ProviderStatusMap
  /** The Settings defaults changed; carries every key. */
  'settings:changed': AppSettings
  /** The plugin view changed; the command lists are stale (call `commands:list` again). */
  'commands:changed': Record<string, never>
  /** State of a plugin change; `message` is Claude Code's own reason when `failed`. */
  'plugins:progress': PluginProgress
  /** A plugin change succeeded: reload the Plugins page. */
  'plugins:changed': Record<string, never>
  /**
   * Streamed brain text for a message that is still being written, coalesced to one push per 50 ms
   * or 4 KB. `messageId` is the message's database id; an unknown id means a new brain bubble.
   */
  'session:brain-delta': { sessionId: string; messageId: number; seq: number; text: string }
  /** A brain message reached its final text (`complete` or `stopped`). Pending deltas are pushed first. */
  'session:message': { sessionId: string; seq: number; message: SessionMessage }
  /** Event-log rows, batched every 100 ms. */
  'session:event-logged': { sessionId: string; seq: number; entries: SessionEventEntry[] }
  /** The brain started or stopped working on a turn. */
  'session:brain-state': { sessionId: string; seq: number; state: BrainState }
  /**
   * A session's derived list status, name or lastActiveAt changed (at most one push per 250 ms per
   * session). Not part of the per-session `seq` stream.
   */
  'session:summary': { groupId: string; summary: SessionSummary }
  /** The header changed (a session branch was created in a repository, or a project joined or left the group); in the per-session `seq` stream. */
  'session:header': { sessionId: string; seq: number; header: SessionHeader }
  /** A plan was proposed or changed state (approved, replaced, rejected, awaiting a comment). */
  'session:plan': { sessionId: string; seq: number; plan: PlanView }
  /** The requests waiting for the user in a session changed (the badge, the dialog). */
  'session:attention': {
    sessionId: string
    groupId: string
    count: number
    requests: AttentionView[]
  }
  /** A notification was clicked: select the session and open the dialog (first `requestId` if given). */
  'session:open-attention': { sessionId: string; groupId?: string; requestId?: string }
  /** A pull request notification was clicked: select the session and open its PRs panel. */
  'session:open-prs': { sessionId: string; groupId?: string }
  /** A session's requests or their checks changed: the full list (spec 017). Not part of the `seq` stream. */
  'session:requests': SessionRequests
  /**
   * A session's waiting knowledge suggestions changed: the full list, newest first. Never raises a
   * notification and is not part of the attention count.
   */
  'session:knowledge-suggestions': { sessionId: string; waiting: KnowledgeSuggestionView[] }
  /**
   * A session's token usage changed: the full snapshot, at most one push per second per session
   * (trailing edge) after rows are recorded. Not part of the per-session `seq` stream.
   */
  'usage:session-changed': SessionUsage
  /** Usage was recorded (any session or the plan check): refetch the report. At most once per 5 s. */
  'usage:changed': Record<string, never>
  /** The brain wrote more of a draft title or description (spec 017); the text appends to the field. */
  'forge:draft-chunk': ForgeDraftChunk
  /** A draft ended: with the template when the brain's draft was not used. */
  'forge:draft-done': ForgeDraftDone
  /** The plan meters or notices changed: the full snapshot. */
  'plan:changed': PlanSnapshot
  /** A voice model download moved (at most one push per 250 ms per model, and the last state always goes out). */
  'voice:model-progress': VoiceModelProgress
  /**
   * The words heard so far in an open utterance (trimmed, spaces collapsed, lowercase as the model gives it).
   * At most one per ~150 ms and only when the text changed; none after the utterance ends or is cancelled.
   * The final text comes from `voice:end-utterance`.
   */
  'voice:partial': { utteranceId: string; text: string }
  /** A voice failure. A failed model download sends `offline` or `model-corrupt`. */
  'voice:error': { code: VoiceErrorCode; utteranceId?: string }
  /** The speech engine started, became ready (the first load can take several seconds), failed or stopped. */
  'voice:engine-state': { state: VoiceEngineState }
  /** A worker changed; at most one push per 250 ms per worker (the last state always goes out). */
  'session:worker-changed': { sessionId: string; seq: number; worker: WorkerView }
  /**
   * More work reached a session branch (a merge was recorded or a waiting one landed). `changedPaths` are
   * repo-relative paths of the merge (empty when a waiting merge landed); `fileCount` is the session-wide
   * changed file count afterwards. In the per-session `seq` stream.
   */
  'session:review-changed': {
    sessionId: string
    projectId: string
    seq: number
    changedPaths: string[]
    fileCount: number
  }
  /** Terminal text of a worker, batched every 50 ms or 4 KB. `seq` rises per worker. */
  'worker:terminal': { workerId: string; seq: number; text: string }
}

export interface StorageProgressPayload {
  groupId: string
  phase: StorageProgressPhase
  /** Files handled so far in this phase. */
  done: number
  /** Files in this operation (0 when the phase has no per-file work). */
  total: number
}

/** One item whose indexed state changed. `revision` is null when the item no longer exists. */
export interface KnowledgeChangedItem {
  id: string
  sectionId: string
  /** Same format as `ItemSummary.revision` / the `items:save` result; null = deleted. */
  revision: string | null
}

export interface KnowledgeChangedPayload {
  groupId: string
  /** Sections that need re-listing (includes sections adopted from new folders). */
  sectionIds: string[]
  /** True when the section list itself changed (a folder was adopted); re-run `sections:list`. */
  sectionsChanged?: boolean
  /**
   * Items added, changed or removed. Omitted when the change was too large to enumerate
   * (more than 500 items): re-list `sectionIds` instead.
   */
  items?: KnowledgeChangedItem[]
  /** `suggestion`: Accept wrote a file itself (the watcher drops Arc's own writes). */
  reason: 'external' | 'storage' | 'suggestion'
}

export type IpcEventName = keyof IpcEvents
/** Every push event; `satisfies` makes the compiler reject a missing or unknown name. */
const eventFlags = {
  'availability:changed': true,
  'app:before-close': true,
  'knowledge:changed': true,
  'storage:progress': true,
  'providers:changed': true,
  'settings:changed': true,
  'commands:changed': true,
  'plugins:progress': true,
  'plugins:changed': true,
  'session:brain-delta': true,
  'session:message': true,
  'session:event-logged': true,
  'session:brain-state': true,
  'session:summary': true,
  'session:header': true,
  'session:plan': true,
  'session:worker-changed': true,
  'usage:session-changed': true,
  'usage:changed': true,
  'forge:draft-chunk': true,
  'forge:draft-done': true,
  'plan:changed': true,
  'session:review-changed': true,
  'worker:terminal': true,
  'session:attention': true,
  'session:open-attention': true,
  'session:open-prs': true,
  'session:requests': true,
  'session:knowledge-suggestions': true,
  'voice:model-progress': true,
  'voice:partial': true,
  'voice:error': true,
  'voice:engine-state': true
} satisfies Record<IpcEventName, true>

export const eventNames = Object.keys(eventFlags) as IpcEventName[]

export const channelNames = Object.keys(channelSchemas) as Channel[]

/** One second of mono Int16 at 16 kHz; the most a single `voice:pcm` chunk may carry. */
export const VOICE_PCM_MAX_BYTES = 32_000

const isArrayBuffer = (v: unknown): v is ArrayBuffer =>
  Object.prototype.toString.call(v) === '[object ArrayBuffer]'

/**
 * Fire-and-forget renderer-to-main messages (`window.arc.send`): no reply, and an invalid payload is
 * dropped. Kept apart from `channelSchemas` so none of these can be invoked.
 */
export const sendSchemas = {
  'voice:pcm': z
    .object({
      utteranceId: voiceUtteranceIdSchema,
      seq: z.number().int().min(0),
      samples: z
        .custom<ArrayBuffer>(isArrayBuffer)
        .refine(
          (b) => b.byteLength > 0 && b.byteLength <= VOICE_PCM_MAX_BYTES && b.byteLength % 2 === 0
        )
    })
    .strict()
} as const

export type SendChannel = keyof typeof sendSchemas
export type SendRequest<C extends SendChannel> = z.infer<(typeof sendSchemas)[C]>
export const sendNames = Object.keys(sendSchemas) as SendChannel[]
