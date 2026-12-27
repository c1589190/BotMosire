import { managementActions, messageEffects } from './qq-management.js';
import { directoryReads } from './qq-directory.js';
import { createInterface } from 'node:readline';
import { maxForwardDepth, readStatus, submit, validateCommand } from './control.js';
import { readDshOperation } from './dsh-operations.js';
import { readPiOperation } from './pi.js';
import { memoryRatings, memorySourceKinds, memoryTextLimit } from './memory.js';
import { readPluginCatalog } from './plugins.js';
import { pluginToolName } from './plugin-api.js';
import { runUpgrade } from './upgrade.js';
import { readModelHealth } from './model-recovery.js';
import { readMetrics } from './runtime-metrics.js';
import { version } from './version.js';
import { configScopes } from './runtime-config.js';

const positive = { type: 'integer', minimum: 1 };
const index = { type: 'integer', minimum: 0 };
const string = { type: 'string' };
const limit = { ...positive, maximum: 30 };
const panelFilter = { source: string, kind: { ...string, enum: ['private', 'group'] }, peer: string, batchId: string,
  priority: { ...string, enum: ['immediate', 'low'] }, mentionsOnly: { type: 'boolean' } };
const forwardPath = { type: 'array', maxItems: maxForwardDepth, items: { type: 'object',
  properties: { node: index, segment: index }, required: ['node', 'segment'], additionalProperties: false } };
const view = { ...string, enum: ['full', 'compact'], description: 'Prefer compact for browsing (120 characters + locators); full (default) for details.' };
const boardFilters = { view, account: string, kind: { ...string, enum: ['private', 'group'] }, peer: string,
  before: positive, since: { ...index, description: 'Earliest message time in Unix milliseconds (inclusive). Missing sent times use receive time.' }, limit, batchId: string };
const searchFilters = { ...boardFilters,
  sender: { ...string, description: 'Only messages sent by this QQ user ID.' },
  segmentTypes: { type: 'array', minItems: 1, maxItems: 16, items: { ...string, minLength: 1, maxLength: 40 },
    description: 'Match messages containing any of these message segment types, e.g. video, file, image.' },
  until: { ...index, description: 'Exclusive message time upper bound in Unix milliseconds. Uses sent time, falling back to receive time.' },
  compact: { type: 'boolean', description: 'Return bounded previews (120 Unicode code points), sender, time, segmentTypes and no raw segments or media data. Fetch details with qq_message_get using sequence.' },
};
const sticker = { anyOf: [{ ...string, minLength: 1, maxLength: 128 }, { type: 'boolean', const: false }],
  description: 'After text, send a matching sticker by tag; false suppresses automatic stickers. QUEUED is not a send receipt.' };
const stickerTarget = { sequence: positive, account: string, kind: boardFilters.kind, peer: string };
const stickerFields = { tags: { type: 'array', items: string }, examples: { type: 'array', items: string }, description: string,
  scope: { ...string, enum: ['conversation', 'account'] }, enabled: { type: 'boolean' }, autoEnabled: { type: 'boolean' } };
const messageParts = { type: 'array', minItems: 1, maxItems: 16, items: { type: 'object',
  properties: { type: { ...string, enum: ['text', 'image', 'face', 'at', 'reply', 'record', 'video'] },
    value: { ...string, description: 'Text, an absolute local media path, a QQ ID, or a local message sequence for a quote.' } },
  required: ['type', 'value'], additionalProperties: false } };
const tools = [
  { name: 'harness_status', description: 'Read BotMosire and bound Agent host status (DSH Web, Pi, or mock)' },
  { name: 'harness_cancel', description: 'Request cancellation of the current run in the bound DSH or Pi session' },
  { name: 'mock_info', description: 'Query the simulated source' },
].map(tool => ({ ...tool, inputSchema: { type: 'object', properties: {} as Record<string, unknown>, additionalProperties: false, required: [] as string[] } }));
tools.push(
  { name: 'plugins', description: 'List, load, reload or unload a local BotMosire Node plugin. Built-in Inbox HTTP uses entry inbox-http.',
    inputSchema: { type: 'object', properties: { action: { ...string, enum: ['list', 'load', 'reload', 'unload'] },
      id: string, entry: string, config: { type: 'object' } }, additionalProperties: false, required: ['action'] } },
  { name: 'metrics', description: 'Read recent CPU, memory, pipeline timing samples, and up to 200 recent batch summaries for this BotMosire instance.',
    inputSchema: { type: 'object', properties: { limit: { ...positive, maximum: 120 } }, additionalProperties: false, required: [] } },
  { name: 'bm_config', description: 'Describe, read, update, or reset BotMosire runtime settings. Get the scope before updating. DSH launch changes return an operation ID.',
    inputSchema: { type: 'object', properties: { action: { ...string, enum: ['describe', 'get', 'update', 'reset'] },
      scope: { ...string, enum: [...configScopes] }, patch: { type: 'object' }, expectedRevision: string },
      additionalProperties: false, required: ['action', 'scope'] } },
  { name: 'harness_model', description: 'Inspect or change the bound host model. Use get/list/set/restore on Pi or DSH. Busy Pi changes queue until idle unless apply=immediate. Use health/policy/resume for failover. Pi retries natively before BM recovery.',
    inputSchema: { type: 'object', properties: { action: { ...string, enum: ['get', 'list', 'set', 'restore', 'health', 'policy', 'resume'] },
      provider: string, model: string, reasoningEffort: { type: ['string', 'null'] },
      apply: { ...string, enum: ['next-turn', 'immediate'] }, patch: { type: 'object' } },
      additionalProperties: false, required: ['action'] } },
  { name: 'memory_write', description: 'Save a durable note, or import a whole UTF-8 file from downloads or media. Use tags and source references for later retrieval.',
    inputSchema: { type: 'object', properties: { text: { ...string, maxLength: memoryTextLimit }, file: string, tags: string,
      source_kind: { ...string, enum: memorySourceKinds }, source_ref: string, context_ref: { ...string, description: 'session=<id>#seq=<n>' } },
    additionalProperties: false, required: [] } },
  { name: 'memory_search', description: 'Find note previews by exact tags and text. Use next_cursor to page and memory_view to read the full note.',
    inputSchema: { type: 'object', properties: { query: string, limit: { ...positive, maximum: 50 }, cursor: string },
      additionalProperties: false, required: ['query'] } },
  { name: 'memory_view', description: 'Read the full note and its provenance by notebook ID.',
    inputSchema: { type: 'object', properties: { id: positive }, additionalProperties: false, required: ['id'] } },
  { name: 'memory_rate', description: 'Record whether a note was useful, or permanently hide it from search with mute.',
    inputSchema: { type: 'object', properties: { id: positive, value: { ...string, enum: memoryRatings } },
      additionalProperties: false, required: ['id', 'value'] } },
  { name: 'memory_context', description: 'Browse the bound DSH session copy, read one event by sequence, or export it as text.',
    inputSchema: { type: 'object', properties: { from: positive, to: positive, limit: { ...positive, maximum: 50 }, view: positive,
      export: { ...string, enum: ['txt'] } }, additionalProperties: false, required: [] } },
  { name: 'harness_lifecycle', description: 'Schedule a restart of the managed DSH or Pi host and return an operation ID. The bound session resumes after the current turn and tool results finish.',
    inputSchema: { type: 'object', properties: { action: { ...string, enum: ['restart'] }, requestId: string },
      additionalProperties: false, required: ['action'] } },
  { name: 'harness_operation_status', description: 'Read a managed DSH restart, preset, or launch configuration result by operation ID.',
    inputSchema: { type: 'object', properties: { operation: string }, additionalProperties: false, required: ['operation'] } },
  { name: 'harness_preset', description: 'List native DSH presets, apply a registered preset to the bound session, or return to its original preset. Use and reset schedule a DSH restart.',
    inputSchema: { type: 'object', properties: { action: { ...string, enum: ['list', 'use', 'reset'] }, preset: string, requestId: string },
      additionalProperties: false, required: ['action'] } },
  ...Object.entries(directoryReads).map(([name, rule]) => ({
    name, description: rule.label,
    inputSchema: { type: 'object', properties: { account: string, offset: index, limit: { ...positive, maximum: 100 },
      ...Object.fromEntries([...rule.fields, ...('optional' in rule ? rule.optional : [])].map(field => [field, string])) }, additionalProperties: false, required: [...rule.fields] },
  })),
  { name: 'qq_remote_history', description: 'Page provider history without adding it to live Inbox delivery.',
    inputSchema: { type: 'object', properties: { account: string, kind: { ...string, enum: ['private', 'group'] },
      view, peer: string, cursor: string, limit, import: { type: 'boolean', description: 'Store returned messages without scheduling Inbox delivery.' } },
      additionalProperties: false, required: ['kind', 'peer'] } },

  { name: 'qq_events', description: 'List QQ notices and requests received by this instance.',
    inputSchema: { type: 'object', properties: { account: string, kind: { ...string, enum: ['notice', 'request'] },
      before: positive, limit }, additionalProperties: false, required: [] } },
  { name: 'qq_mentions', description: 'Read retained QQ mentions, including from completed Inbox batches.',
    inputSchema: { type: 'object', properties: boardFilters, additionalProperties: false, required: [] } },
  { name: 'qq_search', description: 'Page local QQ messages by conversation, sender, segmentTypes, time range [since, until), QQ message ID, batch, or text. Filters apply before sequence-descending paging. Example for a user\'s recent videos: {"account":"111","kind":"group","peer":"333","sender":"222","segmentTypes":["video"],"limit":10}. Use view:compact for chat text OR compact:true for structured bounded previews (120 Unicode code points) without raw segments, then fetch details with qq_message_get.',
    inputSchema: { type: 'object', properties: { ...searchFilters, term: string, messageId: string }, additionalProperties: false, required: [] } },
  { name: 'qq_message_get', description: 'Read a QQ message by local sequence. context adds up to N messages on each side in the same chat (default 0).',
    inputSchema: { type: 'object', properties: { view, sequence: positive, context: { ...index, maximum: 10 } },
      additionalProperties: false, required: ['sequence'] } },
  { name: 'qq_capabilities', description: 'Show QQ provider version and capability evidence.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false, required: [] } },
  { name: 'qq_source_status', description: 'Show the actual QQ source connection and account.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false, required: [] } },
  { name: 'qq_send', description: 'Send QQ text or ordered message parts to a private or group conversation.',
    inputSchema: { type: 'object', properties: { operation: string, account: string, kind: { ...string, enum: ['private', 'group'] },
      peer: string, text: string, parts: messageParts, sticker }, additionalProperties: false, required: ['operation', 'kind', 'peer'] } },
  { name: 'qq_request_decide', description: 'Approve or decline a QQ request returned by qq_events without exposing its provider flag.',
    inputSchema: { type: 'object', properties: { operation: string, sequence: positive, approve: { type: 'boolean' }, reason: string },
      additionalProperties: false, required: ['operation', 'sequence', 'approve'] } },
  { name: 'qq_message_action', description: 'Mark a QQ message as read, add or remove an emoji reaction, or feature a group message.',
    inputSchema: { type: 'object', properties: { operation: string, sequence: positive,
      action: { ...string, enum: Object.keys(messageEffects) }, emoji: index },
      additionalProperties: false, required: ['operation', 'sequence', 'action'] } },
  { name: 'qq_upload_file', description: 'Upload a local file into a private QQ chat or group file directory.',
    inputSchema: { type: 'object', properties: { operation: string, account: string, kind: { ...string, enum: ['private', 'group'] },
      peer: string, path: string, name: string, folder: string }, additionalProperties: false, required: ['operation', 'kind', 'peer', 'path'] } },
  { name: 'qq_manage', description: 'Apply a structured QQ account, friend or group change. Reuse the operation ID to retrieve its result.',
    inputSchema: { type: 'object', properties: { operation: string, account: string,
      action: { ...string, enum: Object.keys(managementActions) },
      params: { type: 'object', description: Object.entries(managementActions).map(([name, rule]) =>
        name + ' requires ' + rule.required.join(', ') + ('optional' in rule ? ' and accepts ' + rule.optional.join(', ') : '')).join('. ') } },
      additionalProperties: false, required: ['operation', 'action', 'params'] } },
  { name: 'qq_forward', description: 'Forward stored QQ messages from the selected account to a conversation.',
    inputSchema: { type: 'object', properties: { operation: string, account: string, kind: { ...string, enum: ['private', 'group'] },
      peer: string, sequences: { type: 'array', items: positive, minItems: 1, maxItems: 30 },
      merged: { type: 'boolean', description: 'Send a merged forward. Defaults to true when forwarding several messages.' } },
      additionalProperties: false, required: ['operation', 'kind', 'peer', 'sequences'] } },
  { name: 'qq_recall', description: 'Recall a confirmed outgoing QQ message by its local sequence.',
    inputSchema: { type: 'object', properties: { operation: string, sequence: positive }, additionalProperties: false, required: ['operation', 'sequence'] } },
  { name: 'qq_operation_status', description: 'Read a persisted QQ write result by operation ID. A failed delivery can include provider message, wording and stage. Keep the same ID when checking an uncertain delivery.',
    inputSchema: { type: 'object', properties: { operation: string }, additionalProperties: false, required: ['operation'] } },

  { name: 'debug_history', description: 'Read recent private operator questions and answer previews, newest first. Keep these out of QQ replies.',
    inputSchema: { type: 'object', properties: { limit }, additionalProperties: false, required: [] } },
  { name: 'debug_reply', description: 'Answer a local operator debug question using its request ID. The result is stored for the operator.',
    inputSchema: { type: 'object', properties: { requestId: { type: 'string' }, text: { type: 'string' } },
      additionalProperties: false, required: ['requestId', 'text'] } },
  { name: 'qq_directories', description: 'Query OneBot friend and group directory counts',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false, required: [] } },
  { name: 'qq_recent', description: 'Read recent inbox messages and their conversation identifiers',
    inputSchema: { type: 'object', properties: { view, limit: { type: 'integer', minimum: 1, maximum: 30 } }, additionalProperties: false, required: [] } },
  { name: 'qq_reply', description: 'Send text or ordered parts to the QQ conversation associated with a local message sequence. Reuse the same operation ID for retries.',
    inputSchema: { type: 'object', properties: { operation: string, sequence: positive, text: string, parts: messageParts, sticker },
      additionalProperties: false, required: ['operation', 'sequence'] } },
  { name: 'qq_history', description: 'Page local QQ history. Outbound qq.origin is botmosire for confirmed sends or onebot for observed self messages. For missing events try qq_remote_history with import=true. Request 1 to 30 messages per page. Use nextCursor with the same before or after direction.',
    inputSchema: { type: 'object', properties: { account: string, kind: { ...string, enum: ['private', 'group'] },
      view, peer: string, limit, before: positive, after: index }, additionalProperties: false, required: ['account', 'kind', 'peer'] } },
  { name: 'qq_quote', description: 'Resolve the message quoted by an Inbox sequence and get nearby messages in the same conversation.',
    inputSchema: { type: 'object', properties: { view, sequence: positive, context: { ...index, maximum: 10 } },
      additionalProperties: false, required: ['sequence'] } },
  { name: 'inbox_panel', description: 'Filter and page pending Inbox work. Use mentionsOnly for a compact direct-mention list. The revision identifies the displayed rows and through is the backlog boundary.',
    inputSchema: { type: 'object', properties: { ...panelFilter, limit: { ...positive, maximum: 100 }, cursor: string },
      additionalProperties: false, required: [] } },
  { name: 'inbox_delivery', description: 'Check the Inbox delivery pause or resume automatic delivery after a refusal or uncertain recovery. For Pi resume, batchId, recovery and generation from the current pause are all required. This closes the batch as reviewed.',
    inputSchema: { type: 'object', properties: { action: { ...string, enum: ['status', 'resume'] }, batchId: string, generation: string, recovery: { ...index, maximum: 99 } },
      additionalProperties: false, required: ['action'] } },
  { name: 'inbox_ack', description: 'Pass revision alone to confirm the entire displayed page, or select displayed entries by indices or range. Pass sequences without a revision to confirm exact Inbox entries across pages.',
    inputSchema: { type: 'object', properties: { revision: string, sequences: { type: 'array', items: positive },
      indices: { type: 'array', items: positive }, rangeFrom: positive, rangeTo: positive }, additionalProperties: false, required: [] } },
  { name: 'inbox_ack_scope', description: 'Repeat the panel filters and through to confirm matching pending work across pages. through is a global upper bound even if total=0. remainingCount includes newer matching entries.',
    inputSchema: { type: 'object', properties: { ...panelFilter, through: index }, additionalProperties: false, required: ['through'] } },
  { name: 'qq_sticker_save', description: 'Collect an inspected original image by QQ image ref or absolute path + scope + kind/peer. Defaults to this conversation, automatic use off.',
    inputSchema: { type: 'object', properties: { ...stickerTarget, ...stickerFields, segment: index, node: index, imageSegment: index, forwardPath, path: string }, additionalProperties: false, required: ['tags'] } },
  { name: 'qq_sticker_search', description: 'Browse stickers in a conversation (sequence or kind/peer), optionally by id or tag.',
    inputSchema: { type: 'object', properties: { ...stickerTarget, tag: string, id: positive, limit }, additionalProperties: false, required: [] } },
  { name: 'qq_sticker_manage', description: 'Get, edit or delete a sticker by id in a conversation (sequence or kind/peer).',
    inputSchema: { type: 'object', properties: { ...stickerTarget, ...stickerFields, id: positive, action: { ...string, enum: ['get','update','delete'] } }, additionalProperties: false, required: ['id','action'] } },
  { name: 'qq_sticker_send', description: 'Send one sticker by id, tag or absolute image path (no collection). Target sequence or kind/peer. Reuse operation on retry.',
    inputSchema: { type: 'object', properties: { ...stickerTarget, id: positive, tag: string, path: string, operation: string }, additionalProperties: false, required: ['operation'] } },
  { name: 'qq_media_view', description: 'Open a saved sticker by stickerId + sequence or kind/peer, or a QQ image by sequence and segment. For forwarded images copy the image ref including node from qq_forward_view. Try split=preview for a single long-image thumbnail, then part (one-based) for detail. split=auto returns ordered partPaths. Use split=never for the original alone.',
    inputSchema: { type: 'object', properties: { ...stickerTarget, stickerId: positive, segment: index, forwardPath, node: index,
      imageSegment: index, part: positive, split: { ...string, enum: ['auto', 'never', 'preview'] } },
      additionalProperties: false, required: [] } },
  { name: 'qq_forward_view', description: 'Read a merged forward. Pass nested-forward refs back here, image refs to qq_media_view and file refs to qq_file_view.',
    inputSchema: { type: 'object', properties: { view, sequence: positive, segment: index, forwardPath, offset: index, limit },
      additionalProperties: false, required: ['sequence', 'segment'] } },
  { name: 'qq_file_view', description: 'Download a file or video by message sequence and segment, by a forwarded attachment ref, or by group and fileId from a group message or directory ref.',
    inputSchema: { type: 'object', properties: { sequence: positive, segment: index, forwardPath, node: index, entrySegment: index,
      account: string, group: string, fileId: string, name: string }, additionalProperties: false, required: [] } },
  { name: 'qq_provider_transcribe', description: 'Transcribe one QQ voice message using the provider implementation.',
    inputSchema: { type: 'object', properties: { sequence: positive, segment: index },
      additionalProperties: false, required: ['sequence', 'segment'] } },
  { name: 'qq_voice_view', description: 'Download a QQ voice message as a local WAV without sending it to a transcription provider.',
    inputSchema: { type: 'object', properties: { sequence: positive, segment: index },
      additionalProperties: false, required: ['sequence', 'segment'] } },
  { name: 'qq_transcribe', description: 'Transcribe the selected QQ voice segment using DeepSeek ASR. Only the selected audio is sent to the service.',
    inputSchema: { type: 'object', properties: { sequence: positive, segment: index },
      additionalProperties: false, required: ['sequence', 'segment'] } },
  { name: 'harness_upgrade', description: 'Manage BM, Pi and DSH upgrades. check lists versions. host-prepare takes exact version (Pi 1.10.x, Pi 1.11.x or DSH), nodeVersion and optional plugins (package to exact version). Poll status with operation, then host-switch with candidate from PREPARED. host-rollback returns to the previous host. BM: prepare with tag and sha256, then bundle for a coordinated runtime + bridge restart, or runtime and bridge separately for compatible versions. Query status after resume.',
    inputSchema: { type: 'object', properties: { action: { ...string, enum: ['prepare', 'runtime', 'bridge', 'bundle', 'status', 'check', 'host-prepare', 'host-switch', 'host-rollback'] },
      version: string, nodeVersion: string, candidate: string, plugins: { type: 'object', additionalProperties: string },
      tag: string, sha256: string, archive: string, operation: string }, additionalProperties: false, required: ['action'] } },
);
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

function toolCommand(name: string, args: Record<string, unknown>): unknown[] {
  if (name === 'qq_remote_history' || Object.hasOwn(directoryReads, name)) return ['qq-read', { ...args, tool: name }];
  switch (name) {
    case 'bm_config': return ['runtime-config', args];
    case 'harness_model': return [args.action === 'resume' || args.action === 'policy' ? 'model-recovery' : 'dsh-model', args];
    case 'memory_write':
    case 'memory_search':
    case 'memory_view':
    case 'memory_rate':
    case 'memory_context': return ['memory', name.slice('memory_'.length), args];
    case 'harness_cancel': return ['dsh-cancel'];
    case 'harness_lifecycle':
      if (args.action === 'restart') return ['dsh-operation', { requestId: args.requestId }];
      throw new Error('Expected restart');
    case 'harness_preset':
      if (args.action === 'list' && args.preset === undefined && args.requestId === undefined) return ['dsh-preset-list'];
      if (args.action === 'use' && typeof args.preset === 'string') return ['dsh-operation', { preset: args.preset, requestId: args.requestId }];
      if (args.action === 'reset' && args.preset === undefined) return ['dsh-operation', { preset: null, requestId: args.requestId }];
      throw new Error('Expected list, use with a preset ID, or reset');
    case 'debug_history': return ['debug-history', args.limit ?? 5];
    case 'debug_reply': return ['debug-reply', args.requestId, args.text];
    case 'mock_info': return ['tool', 'mock.info'];
    case 'qq_directories': return ['qq-directories'];
    case 'qq_recent': return ['qq-recent', args.limit ?? 10, args.view];
    case 'qq_events': return ['qq-signals', args];
    case 'qq_mentions': return ['qq-mentions', args];
    case 'qq_search': return ['qq-search', args];
    case 'qq_message_get': return ['qq-message-get', args.sequence, args.view, args.context];
    case 'qq_capabilities': return ['qq-capabilities'];
    case 'qq_source_status': return ['qq-source-status'];
    case 'qq_send':
    case 'qq_reply': return ['qq-message', args];
    case 'qq_request_decide': return ['qq-request-decide', args];
    case 'qq_message_action': return ['qq-message-action', args];
    case 'qq_upload_file': return ['qq-upload-file', args];
    case 'qq_manage': return ['qq-manage', args];
    case 'qq_forward': return ['qq-send-forward', args];
    case 'qq_recall': return ['qq-recall', args.operation, args.sequence];
    case 'qq_operation_status': return ['qq-operation-status', args.operation];
    case 'qq_history': return ['qq-history', args];
    case 'qq_quote': return ['qq-quote', args.sequence, args.context ?? 3, args.view];
    case 'inbox_delivery':
      if (args.batchId !== undefined || args.generation !== undefined || args.recovery !== undefined) {
        return ['inbox-delivery', args.action, { batchId: args.batchId, generation: args.generation, recovery: args.recovery }];
      }
      return ['inbox-delivery', args.action];
    case 'inbox_panel': return ['inbox-panel', args];
    case 'inbox_ack': return ['inbox-ack', args];
    case 'inbox_ack_scope': return ['inbox-ack-scope', args];
    case 'qq_sticker_search': case 'qq_sticker_save': case 'qq_sticker_manage': case 'qq_sticker_send':
      return [name.replaceAll('_', '-'), args];
    case 'qq_media_view': return ['qq-image', args];
    case 'qq_forward_view': return ['qq-forward', args];
    case 'qq_file_view': return ['qq-file', args];
    case 'qq_provider_transcribe': return ['qq-provider-transcribe', args];
    case 'qq_voice_view': return ['qq-voice', args];
    case 'qq_transcribe': return ['qq-transcribe', args];
    default: throw new Error('Unknown MCP tool');
  }
}

function upgradeCommand(args: Record<string, unknown>): string[] {
  const { action, tag, sha256, archive, operation } = args;
  if (action === 'check' || action === 'host-rollback') return [action];
  if (action === 'host-switch' && typeof args.candidate === 'string') return [action, args.candidate];
  if (action === 'host-prepare' && typeof args.version === 'string' && typeof args.nodeVersion === 'string') {
    return [action, args.version, args.nodeVersion, JSON.stringify(args.plugins ?? {})];
  }
  if (action === 'status' && (operation === undefined || typeof operation === 'string')) return ['status', ...(operation ? [operation] : [])];
  if ((action === 'runtime' || action === 'bridge' || action === 'bundle') && typeof tag === 'string') return [action, tag];
  if (action === 'prepare' && typeof tag === 'string' && typeof sha256 === 'string' &&
      (archive === undefined || typeof archive === 'string')) return ['prepare', tag, sha256, ...(archive ? ['--archive=' + archive] : [])];
  throw new Error('Invalid upgrade arguments');
}

export function availableTools(dir: string) {
  return [...tools.filter(tool => tool.name !== 'mock_info' || mockToolAvailable(dir)), ...readPluginCatalog(dir).tools];
}

function mockToolAvailable(dir: string): boolean {
  try {
    const status = readStatus(dir) as { onebotConfigured?: boolean; onebot?: unknown };
    return !status.onebotConfigured && !status.onebot;
  } catch { return true; }
}

export function nativeToolName(raw: string): string {
  return raw.startsWith('bm_') ? raw : 'bm_' + raw;
}

const toolNames = new Map(tools.map(tool => [tool.name, nativeToolName(tool.name)]));
const toolReferences = new RegExp('\\b(?:' + [...toolNames.keys()].join('|') + ')\\b', 'g');

export function nativeTools(dir: string) {
  return tools.map(tool => ({
    ...tool, name: nativeToolName(tool.name), rawName: tool.name,
    description: tool.description.replace(toolReferences, name => toolNames.get(name) ?? name),
    when: tool.name === 'mock_info' ? () => mockToolAvailable(dir) : undefined,
  }));
}

export function qqToolCommand(name: string, input: unknown) {
  const raw = name.startsWith('bm_') ? name.slice(3) : name;
  const tool = raw.startsWith('qq_') && tools.find(tool => tool.name === raw);
  if (!tool || !input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !Object.hasOwn(tool.inputSchema.properties, key))) {
    throw new Error('Expected a known QQ tool and its arguments');
  }
  return validateCommand(toolCommand(raw, input as Record<string, unknown>));
}

export async function executeTool(dir: string, name: unknown, input: unknown, native = false): Promise<unknown> {
  const tool = availableTools(dir).find(tool => tool.name === name);
  const args = (input ?? {}) as Record<string, unknown>;
  if (!tool || typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).some(key => !Object.hasOwn(tool.inputSchema.properties, key))) {
    throw new Error('Unknown tool or unexpected arguments');
  }
  if (typeof name === 'string' && pluginToolName.test(name)) return submit(dir, validateCommand(['plugin-call', name, args]));
  if (name === 'plugins') return submit(dir, validateCommand(['plugins', args]));
  if (name === 'harness_status') return readStatus(dir);
  if (name === 'harness_model' && args.action === 'health') {
    validateCommand(['model-recovery', args]);
    return readModelHealth(dir);
  }
  if (name === 'metrics') {
    const limit = args.limit ?? 12;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 120) throw new Error('Expected 1 to 120 metrics samples');
    return readMetrics(dir, limit);
  }
  if (name === 'harness_operation_status') {
    if (typeof args.operation !== 'string') throw new Error('Invalid operation ID');
    try { return readDshOperation(dir, args.operation); }
    catch (error) {
      const pi = readPiOperation(dir, args.operation);
      if (pi) return pi;
      throw error;
    }
  }
  if (name === 'harness_upgrade') return runUpgrade(dir, upgradeCommand(args));
  const value = await submit(dir, validateCommand(toolCommand(tool.name, args)));
  if (native && name === 'qq_capabilities') {
    type Capabilities = { actions: { tool: string | null }[] };
    const qualify = (capabilities: Capabilities) => ({
      ...capabilities, actions: capabilities.actions.map(action => ({
        ...action, tool: action.tool && nativeToolName(action.tool),
      })),
    });
    const capabilities = value as Capabilities | { accounts: Capabilities[] };
    return 'accounts' in capabilities ? { ...capabilities, accounts: capabilities.accounts.map(qualify) } : qualify(capabilities);
  }
  return value;
}

export async function serveMcp(dir: string): Promise<void> {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  function send(message: unknown) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message as object }) + '\n');
  }
  for await (const line of input) {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      send({ id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      send({ id: null, error: { code: -32600, message: 'Invalid Request' } });
      continue;
    }
    const { id, method, params } = request;
    if (id === undefined) continue;
    let result: unknown;
    if (method === 'initialize') {
      result = {
        protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {} }, serverInfo: { name: 'botmosire', version },
      };
    } else if (method === 'ping') result = {};
    else if (method === 'tools/list') result = { tools: availableTools(dir) };
    else if (method === 'tools/call') {
      try {
        const value = await executeTool(dir, params?.name, params?.arguments);
        result = { content: [{ type: 'text', text: JSON.stringify(value) }] };
      } catch (error) {
        result = { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] };
      }
    } else {
      send({ id, error: { code: -32601, message: 'Method not found' } });
      continue;
    }
    send({ id, result });
  }
}
