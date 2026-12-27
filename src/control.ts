import { pluginRequest, pluginToolName, type PluginRequest } from './plugin-api.js';
import { approvalFields, messageEffects, type MessageEffect, validateFileUpload, validateManagement, type FileUpload, type ManagementCommand } from './qq-management.js';
import { validateQqRead, type QqRead } from './qq-directory.js';
import { stickerRequest, type StickerAction, type StickerRequest } from './qq-sticker.js';
import { checkId, checkMessage, checkOperation, checkSequence, type MessageIntent } from './qq-outbound.js';
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { debugIdPattern } from './debug.js';
import { operationIdPattern, validPresetId, type DshOperationRequest } from './dsh-operations.js';
import { writeJson } from './local.js';
import type { PanelFilter, PanelRequest, InboxSelection, ScopeSelection } from './inbox-panel.js';
import type { BoardQuery, HistoryQuery, RecordView } from './message-board.js';
import { validateMemory, type MemoryRequest } from './memory.js';
import { configKeys, configObject, configRequest, type ConfigRequest } from './runtime-config.js';
import { recoveryRequest, type ModelRecoveryRequest } from './model-recovery.js';
import { modelRequest, type ModelRequest } from './dsh-model.js';

export const maxForwardDepth = 4;
export interface ForwardHop { node: number; segment: number }
export interface ForwardLocation { sequence: number; segment: number; forwardPath?: ForwardHop[] }
export interface ImageQuery extends ForwardLocation { node?: number; imageSegment?: number; part?: number; split?: 'auto' | 'never' | 'preview' }
export interface ForwardQuery extends ForwardLocation { offset: number; limit: number; view?: RecordView }
export interface GroupFileQuery { group: string; fileId: string; account?: string; name?: string }
export interface OutboundForward {
  operation: string;
  account?: string;
  kind: 'private' | 'group';
  peer: string;
  sequences: number[];
  merged: boolean;
}
export interface VoiceQuery { sequence: number; segment: number }
export interface InboxDeliveryExpectation { batchId?: string; generation?: string; recovery?: number }

export type Command =
  | ['plugins', PluginRequest]
  | ['plugin-call', string, Record<string, unknown>]
  | ['memory', ...MemoryRequest]
  | ['runtime-config', ConfigRequest]
  | ['dsh-model', ModelRequest]
  | ['model-recovery', ModelRecoveryRequest]
  | ['publish', string, string]
  | ['tool', 'mock.info']
  | ['debug-ask', string, string, number]
  | ['debug-history', number]
  | ['debug-reply', string, string]
  | ['qq-recent', number, RecordView?]
  | ['qq-directories' | 'qq-capabilities' | 'qq-source-status']
  | ['qq-mentions' | 'qq-search', BoardQuery]
  | ['qq-request-decide', { operation: string; sequence: number; approve: boolean; reason?: string }]
  | ['qq-upload-file', FileUpload]
  | ['qq-message-action', { operation: string; sequence: number; action: MessageEffect; emoji?: number }]
  | ['qq-manage', ManagementCommand]
  | ['qq-signals', { account?: string; kind?: 'notice' | 'request'; before?: number; limit: number }]
  | ['qq-read', QqRead]
  | ['qq-message-get', number, RecordView?, number?]
  | ['qq-message', MessageIntent]
  | ['qq-operation-status', string]
  | ['qq-send-forward', OutboundForward]
  | ['qq-recall', string, number]
  | ['qq-reply', string, number, string]
  | ['qq-send', string, 'private' | 'group', string, string]
  | ['qq-history', HistoryQuery]
  | ['qq-quote', number, number, RecordView?]
  | ['qq-image', ImageQuery]
  | [StickerAction, StickerRequest]
  | ['qq-file', ImageQuery | GroupFileQuery]
  | ['qq-forward', ForwardQuery]
  | ['qq-voice' | 'qq-transcribe' | 'qq-provider-transcribe', VoiceQuery]
  | ['inbox-delivery', 'status' | 'resume', InboxDeliveryExpectation?]
  | ['inbox-panel', PanelRequest]
  | ['inbox-ack', InboxSelection]
  | ['inbox-ack-scope', ScopeSelection]
  | ['upgrade-reload-bridge', string]
  | ['upgrade-host', string, 'drain' | 'stop' | 'start']
  | ['dsh-operation', DshOperationRequest]
  | ['dsh-preset-list']
  | ['agent-start' | 'agent-stop' | 'finish' | 'dsh-cancel'];

export type Reply = { ok: true; value: unknown } | { ok: false; error: string };
export const requestPattern = /^([a-f0-9-]{36})\.request$/;

function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function qqPeer(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]{0,23}$/.test(value);
}

const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
function panelFilter(value: Record<string, unknown>): PanelFilter | undefined {
  const { source, kind, peer, priority, mentionsOnly, batchId } = value;
  if (source !== undefined && (typeof source !== 'string' || !source.trim() || source.length > 256)) return;
  if (kind !== undefined && kind !== 'private' && kind !== 'group') return;
  if (peer !== undefined && !qqPeer(peer)) return;
  if (priority !== undefined && priority !== 'low' && priority !== 'immediate') return;
  if (mentionsOnly !== undefined && typeof mentionsOnly !== 'boolean') return;
  if (batchId !== undefined && (typeof batchId !== 'string' || !uuidPattern.test(batchId))) return;
  return { source, kind, peer, priority, mentionsOnly, batchId };
}

function indexes(value: unknown, max: number, count = 100): value is number[] | undefined {
  return value === undefined || (Array.isArray(value) && value.length > 0 && value.length <= count && value.every(n => integer(n, 1, max)));
}

function recordView(view: unknown): RecordView {
  if (view === undefined) return 'full';
  if (view === 'full' || view === 'compact') return view;
  throw new Error('Expected view: full or compact');
}

export function validateCommand(value: unknown): Command {
  if (!Array.isArray(value)) throw new Error('Invalid command');
  const [action, id, body] = value;
  if (action === 'plugins' && value.length === 2) return [action, pluginRequest(id)];
  if (action === 'plugin-call' && value.length === 3 && typeof id === 'string' && pluginToolName.test(id) &&
      body && typeof body === 'object' && !Array.isArray(body) && Buffer.byteLength(JSON.stringify(body)) <= 65536) return [action, id, body];
  if (value.length === 2 && (action === 'qq-sticker-save' || action === 'qq-sticker-manage' || action === 'qq-sticker-search' ||
      action === 'qq-sticker-send' || action === 'qq-sticker-view' || (action === 'qq-image' && id?.stickerId !== undefined))) {
    const name = action === 'qq-image' ? 'qq-sticker-view' : action;
    const query = stickerRequest(name, id);
    if (name === 'qq-sticker-save' && !query.path) validateCommand(['qq-image', query]);
    return [name, query];
  }
  if (action === 'runtime-config' && value.length === 2) return [action, configRequest(id)];
  if (action === 'model-recovery' && value.length === 2) return [action, recoveryRequest(id)];
  if (action === 'dsh-model' && value.length === 2) return [action, modelRequest(id)];
  if (action === 'memory' && value.length === 3) return [action, ...validateMemory(id, body)];
  if (value.length === 1 && (action === 'qq-capabilities' || action === 'qq-source-status')) return [action];
  if (value.length === 2 && action === 'qq-message' && id && typeof id === 'object' && !Array.isArray(id)) {
    return [action, checkMessage(id)];
  }
  if (value.length === 2 && action === 'qq-request-decide' && id && typeof id === 'object' && !Array.isArray(id)) {
    return [action, { operation: checkOperation(id.operation), sequence: checkSequence(id.sequence),
      ...approvalFields(id.approve, id.reason) }];
  }
  if (value.length === 2 && action === 'qq-upload-file' && id && typeof id === 'object' && !Array.isArray(id)) {
    return [action, validateFileUpload(id)];
  }
  if (value.length === 2 && action === 'qq-message-action' && id && typeof id === 'object' && !Array.isArray(id)) {
    const effect = id.action;
    if (typeof effect === 'string' && Object.hasOwn(messageEffects, effect) &&
        ((effect === 'react' || effect === 'unreact') ? integer(id.emoji, 0) : id.emoji === undefined)) {
      return [action, { operation: checkOperation(id.operation), sequence: checkSequence(id.sequence),
        action: effect as MessageEffect, emoji: id.emoji as number | undefined }];
    }
  }
  if (value.length === 2 && action === 'qq-manage') return [action, validateManagement(id)];
  if (value.length === 2 && action === 'qq-signals' && id && typeof id === 'object' && !Array.isArray(id)) {
    const { account, kind, before, limit = 20 } = id;
    if ((account === undefined || qqPeer(account)) && (kind === undefined || kind === 'notice' || kind === 'request') &&
        (before === undefined || integer(before, 1)) && integer(limit, 1, 30)) return [action, { account, kind, before, limit }];
  }
  if (id && typeof id === 'object' && (action === 'qq-history' || action === 'qq-forward' ||
      action === 'qq-read' || action === 'qq-search') && id.compact !== undefined && (action !== 'qq-search' || id.view !== undefined)) {
    throw new Error('compact is only valid for qq_search without view');
  }
  if (value.length === 2 && action === 'qq-read') {
    const query = validateQqRead(id);
    if (query.tool === 'qq_remote_history') query.view = recordView(id.view);
    return [action, query];
  }
  if (action === 'qq-message-get' && value.length >= 2 && value.length <= 4) {
    const context = value[3] === undefined ? 0 : value[3];
    if (!integer(context, 0, 10)) throw new Error('qq_message_get context must be an integer from 0 to 10');
    return [action, checkSequence(id), recordView(body), context];
  }
  if (value.length === 2 && (action === 'qq-search' || action === 'qq-mentions') && id &&
      typeof id === 'object' && !Array.isArray(id)) {
    const { account, kind, peer, messageId, batchId, before, since, until, sender, segmentTypes, compact, limit = 20, term } = id;
    if (action === 'qq-mentions' && (until !== undefined || sender !== undefined || segmentTypes !== undefined || compact !== undefined)) {
      throw new Error('qq_mentions does not accept sender, segmentTypes, until, or compact');
    }
    if (since !== undefined && until !== undefined && since >= until) {
      throw new Error('qq_search since must be earlier than until');
    }
    if (sender !== undefined && !qqPeer(sender)) throw new Error('qq_search sender must be a non-empty QQ ID');
    if (segmentTypes !== undefined && (!Array.isArray(segmentTypes) || segmentTypes.length === 0 || segmentTypes.length > 16 ||
        !segmentTypes.every(type => typeof type === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(type)))) {
      throw new Error('qq_search segmentTypes must be a non-empty list of message segment types');
    }
    if (compact !== undefined && typeof compact !== 'boolean') throw new Error('qq_search compact must be a boolean');
    if ((account === undefined || qqPeer(account)) && (kind === undefined || kind === 'group' || kind === 'private') &&
        (peer === undefined || qqPeer(peer)) && (batchId === undefined || (typeof batchId === 'string' && uuidPattern.test(batchId))) &&
        (messageId === undefined || (typeof messageId === 'string' && /^-?[0-9]{1,24}$/.test(messageId))) &&
        (before === undefined || integer(before, 1)) && (since === undefined || integer(since, 0)) &&
        (until === undefined || integer(until, 0)) &&
        (term === undefined || (typeof term === 'string' && term.trim() && term.length <= 500)) && integer(limit, 1, 30)) {
      const view = id.view === undefined ? undefined : recordView(id.view);
      return [action, action === 'qq-search' ?
        { account, kind, peer, messageId, batchId, before, since, until, sender,
          segmentTypes: segmentTypes as string[] | undefined, limit, term, compact, view } :
        { account, kind, peer, messageId, batchId, before, since, limit, term, view }];
    }
    if (account !== undefined && !qqPeer(account)) throw new Error('qq_search account must be a QQ ID');
    if (peer !== undefined && !qqPeer(peer)) throw new Error('qq_search peer must be a QQ ID');
    if (messageId !== undefined && (typeof messageId !== 'string' || !/^-?[0-9]{1,24}$/.test(messageId))) throw new Error('Invalid qq_search messageId');
    if (batchId !== undefined && (typeof batchId !== 'string' || !uuidPattern.test(batchId))) throw new Error('Invalid qq_search batchId');
    if (before !== undefined && !integer(before, 1)) throw new Error('Invalid qq_search before');
    if (since !== undefined && !integer(since, 0)) throw new Error('Invalid qq_search since');
    if (until !== undefined && !integer(until, 0)) throw new Error('Invalid qq_search until');
    if (!integer(limit, 1, 30)) throw new Error('qq_search limit must be an integer from 1 to 30');
    if (term !== undefined && (typeof term !== 'string' || !term.trim() || term.length > 500)) throw new Error('Invalid qq_search term');
  }
  if (value.length === 2 && action === 'qq-operation-status') return [action, checkOperation(id)];
  if (value.length === 2 && action === 'qq-send-forward' && id && typeof id === 'object' && !Array.isArray(id)) {
    const { operation, account, kind, peer, sequences, merged } = id;
    if ((kind === 'private' || kind === 'group') && indexes(sequences, Number.MAX_SAFE_INTEGER, 30) &&
        sequences && new Set(sequences).size === sequences.length && (merged === undefined || typeof merged === 'boolean') &&
        (merged !== false || sequences.length === 1)) {
      return [action, { operation: checkOperation(operation), account: account === undefined ? undefined : checkId(account),
        kind, peer: checkId(peer), sequences, merged: merged ?? sequences.length > 1 }];
    }
  }
  if (value.length === 3 && action === 'qq-recall') return [action, checkOperation(id), checkSequence(body)];

  if (action === 'upgrade-host' && value.length === 3 && typeof id === 'string' && uuidPattern.test(id) &&
      (value[2] === 'drain' || value[2] === 'stop' || value[2] === 'start')) return [action, id, value[2]];
  if (action === 'upgrade-reload-bridge' && value.length === 2 && typeof id === 'string' && uuidPattern.test(id)) return [action, id];
  if (action === 'dsh-preset-list' && value.length === 1) return [action];
  if (action === 'dsh-operation' && value.length === 2 && id && typeof id === 'object' && !Array.isArray(id)) {
    const { preset, requestId } = id;
    if ((preset === undefined || preset === null || validPresetId(preset)) &&
        (requestId === undefined || (typeof requestId === 'string' && operationIdPattern.test(requestId)))) {
      return [action, { preset, requestId }];
    }
  }
  if (action === 'debug-history' && value.length === 2 && integer(id, 1, 30)) return [action, id];
  if ((action === 'debug-ask' || action === 'debug-reply') && typeof id === 'string' && debugIdPattern.test(id) &&
      typeof body === 'string' && body.trim()) {
    if (action === 'debug-ask' && value.length === 4 && Buffer.byteLength(body) <= 4096 &&
        Number.isSafeInteger(value[3]) && value[3] >= 1 && value[3] <= 600) {
      return [action, id, body, value[3]];
    }
    if (action === 'debug-reply' && value.length === 3 && Buffer.byteLength(body) <= 65536) return [action, id, body];
  }
  if (action === 'qq-recent' && (value.length === 2 || value.length === 3) && integer(id, 1, 30)) return [action, id, recordView(body)];
  if (action === 'qq-directories' && value.length === 1) return [action];
  if (action === 'inbox-delivery' && (value.length === 2 || value.length === 3) && (id === 'status' || id === 'resume')) {
    if (value.length === 2) return [action, id];
    if (id === 'status') throw new Error('Invalid inbox delivery expectation');
    const expected = configObject(body);
    configKeys(expected, ['batchId', 'generation', 'recovery']);
    if ((expected.batchId !== undefined && (typeof expected.batchId !== 'string' || !uuidPattern.test(expected.batchId))) ||
        (expected.generation !== undefined && (typeof expected.generation !== 'string' || !uuidPattern.test(expected.generation))) ||
        (expected.recovery !== undefined && !integer(expected.recovery, 0, 99))) {
      throw new Error('Invalid inbox delivery expectation');
    }
    return [action, id, { batchId: expected.batchId as string | undefined,
      generation: expected.generation as string | undefined, recovery: expected.recovery as number | undefined }];
  }
  if (action === 'inbox-panel' && value.length === 2 && integer(id, 1, 100)) return [action, { limit: id }];
  if (action === 'inbox-ack' && value.length === 2 && typeof id === 'string' && uuidPattern.test(id)) return [action, { revision: id }];
  if ((action === 'inbox-panel' || action === 'inbox-ack-scope') && value.length === 2 && id && typeof id === 'object' && !Array.isArray(id)) {
    const filter = panelFilter(id);
    const { limit = 20, cursor, through } = id;
    if (filter && action === 'inbox-ack-scope' && integer(through, 0)) return [action, { ...filter, through }];
    if (filter && action === 'inbox-panel' && integer(limit, 1, 100) && (cursor === undefined ||
        (typeof cursor === 'string' && /^\d{1,16}:[01]:\d{1,16}$/.test(cursor) && cursor.split(':').every(part => integer(Number(part), 0))))) {
      return [action, { ...filter, limit, cursor }];
    }
  }
  if (action === 'inbox-ack' && value.length === 2 && id && typeof id === 'object' && !Array.isArray(id)) {
    const { revision, indices, sequences, rangeFrom, rangeTo } = id;
    if (revision === undefined && indices === undefined && rangeFrom === undefined && rangeTo === undefined &&
        indexes(sequences, Number.MAX_SAFE_INTEGER, 1000) && sequences !== undefined) return [action, { sequences }];
    if (typeof revision === 'string' && uuidPattern.test(revision) && indexes(indices, 100) && indexes(sequences, Number.MAX_SAFE_INTEGER) &&
        (rangeFrom === undefined || integer(rangeFrom, 1, 100)) && (rangeTo === undefined || integer(rangeTo, 1, 100))) {
      return [action, { revision, indices, sequences, rangeFrom, rangeTo }];
    }
  }
  if (action === 'qq-quote' && (value.length === 3 || value.length === 4) && integer(id, 1) && integer(body, 0, 10)) return [action, id, body, recordView(value[3])];
  if (action === 'qq-history' && value.length === 2 && id && typeof id === 'object' && !Array.isArray(id)) {
    const { account, kind, peer, limit = 20, before, after } = id;
    if (!integer(limit, 1, 30)) throw new Error('qq_history limit must be an integer from 1 to 30. Use nextCursor for more messages.');
    if (qqPeer(account) && qqPeer(peer) && (kind === 'group' || kind === 'private') &&
        (before === undefined || integer(before, 1)) && (after === undefined || integer(after, 0)) &&
        (before === undefined || after === undefined)) return [action, { account, kind, peer, limit, before, after, view: recordView(id.view) }];
  }
  if ((action === 'qq-image' || action === 'qq-file' || action === 'qq-forward') && value.length === 2 && id && typeof id === 'object' && !Array.isArray(id)) {
    const { sequence, segment, node, forwardPath, part, split, offset = 0, limit = 15 } = id;
    if (action === 'qq-file' && id.group !== undefined) {
      const { group, fileId, account, name } = id;
      if (sequence === undefined && segment === undefined && node === undefined && forwardPath === undefined &&
          id.entrySegment === undefined && id.imageSegment === undefined && part === undefined && split === undefined &&
          qqPeer(group) && (account === undefined || qqPeer(account)) &&
          typeof fileId === 'string' && fileId.trim() && fileId.length <= 2048 &&
          (name === undefined || (typeof name === 'string' && name.length <= 512))) return [action, { group, fileId, account, name }];
    } else if (integer(sequence, 1) && integer(segment, 0, 79) && (forwardPath === undefined ||
        (Array.isArray(forwardPath) && forwardPath.length <= maxForwardDepth && forwardPath.every(hop =>
          hop && typeof hop === 'object' && !Array.isArray(hop) && integer(hop.node, 0) && integer(hop.segment, 0, 79))))) {
      const location = { sequence, segment, forwardPath: (forwardPath as ForwardHop[] | undefined)?.map(({ node, segment }) => ({ node, segment })) };
      if (action === 'qq-forward' && integer(offset, 0) && integer(limit, 1, 30)) return [action, { ...location, offset, limit, view: recordView(id.view) }];
      const imageSegment = id.imageSegment ?? id.entrySegment;
      if ((action === 'qq-image' || action === 'qq-file') && (node === undefined || integer(node, 0)) &&
          (!location.forwardPath?.length || node !== undefined) &&
          (id.imageSegment === undefined || id.entrySegment === undefined || id.imageSegment === id.entrySegment) &&
          (imageSegment === undefined || (node !== undefined && integer(imageSegment, 0, 79))) &&
          (part === undefined || (action === 'qq-image' && integer(part, 1, 24))) &&
          (split === undefined || (action === 'qq-image' && (split === 'auto' || split === 'never' || split === 'preview')))) {
        return [action, { ...location, node, imageSegment, part, split }];
      }
    }
  }
  if ((action === 'qq-voice' || action === 'qq-transcribe' || action === 'qq-provider-transcribe') && value.length === 2 && id && typeof id === 'object' && !Array.isArray(id)) {
    if (integer(id.sequence, 1) && integer(id.segment, 0, 79)) return [action, { sequence: id.sequence, segment: id.segment }];
  }
  const operationOk = typeof id === 'string' && /^[a-zA-Z0-9_.:-]{1,100}$/.test(id);
  const textOk = (text: unknown): text is string => typeof text === 'string' && text.trim().length > 0 && text.length <= 2000;
  if (action === 'qq-reply' && value.length === 4 && operationOk && Number.isSafeInteger(body) && body > 0 && textOk(value[3])) {
    return [action, id, body, value[3]];
  }
  if (action === 'qq-send' && value.length === 5 && operationOk && (body === 'private' || body === 'group') &&
      typeof value[3] === 'string' && /^[1-9][0-9]{0,23}$/.test(value[3]) && textOk(value[4])) {
    return [action, id, body, value[3], value[4]];
  }
  if (value.length === 3 && action === 'publish' &&
      typeof id === 'string' && id.length > 0 && id.length <= 256 &&
      typeof body === 'string' && body.length > 0 && body.length <= 16000) {
    return [action, id, body];
  }
  if (value.length === 2 && action === 'tool' && id === 'mock.info') return [action, id];
  if (value.length === 1 && (action === 'agent-start' || action === 'agent-stop' || action === 'finish' || action === 'dsh-cancel')) {
    return [action];
  }
  if (action === 'qq-image') {
    const fields = id && typeof id === 'object' ? Object.keys(id).slice(0, 12).map(key => key.slice(0, 32)) : [];
    throw new Error(`qq_media_view received fields [${fields.join(', ')}]. Use sequence (>=1) + segment (0–79). ` +
      `For forwarded images copy the image ref from qq_forward_view including node (>=0) and optional imageSegment (0–79). ` +
      `A nonempty forwardPath requires node and up to ${maxForwardDepth} {node,segment} hops. part is 1–24, split is auto, preview or never.`);
  }
  throw new Error('Invalid command arguments');
}

export function readStatus(dir: string): unknown {
  return JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'));
}

export async function submit(dir: string, command: Command): Promise<unknown> {
  const status = readStatus(dir) as { instance: string; state: string };
  if (status.state !== 'running' || !/^[a-f0-9-]{36}$/.test(status.instance)) {
    throw new Error('Runtime is not running');
  }
  const id = randomUUID();
  const channel = join(dir, `control-${status.instance}`);
  const request = join(channel, `${id}.request`);
  const response = join(channel, `${id}.response`);
  writeJson(request, command);
  try {
    const timeout = command[0].startsWith('qq-sticker-') ? 45000 : command[0] === 'upgrade-reload-bridge' ? 30000 : command[0] === 'plugin-call' ? 95000 : command[0] === 'plugins' ? 35000 : command[0] === 'runtime-config' ? 16000 : command[0] === 'qq-transcribe' ? 70000 : command[0] === 'qq-upload-file' ? 40000 : command[0] === 'qq-image' || command[0] === 'qq-file' || command[0] === 'qq-provider-transcribe' || command[0] === 'qq-voice' ? 35000 :
      command[0] === 'qq-forward' ? 25000 : command[0] === 'qq-read' || command[0] === 'qq-send-forward' || command[0] === 'qq-manage' || command[0] === 'qq-request-decide' || command[0] === 'qq-message-action' ? 18000 : 10000;
    const expires = Date.now() + timeout;
    while (Date.now() < expires) {
      let reply: Reply;
      try {
        reply = JSON.parse(readFileSync(response, 'utf8')) as Reply;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        await delay(50);
        continue;
      }
      if (!reply.ok) throw new Error(reply.error);
      return reply.value;
    }
    throw new Error('Runtime did not reply. The command outcome is unknown.');
  } finally {
    rmSync(request, { force: true });
    rmSync(response, { force: true });
  }
}
