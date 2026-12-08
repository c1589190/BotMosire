import { createInterface } from 'node:readline';
import { readStatus, submit, validateCommand } from './control.js';
import { runUpgrade } from './upgrade.js';
import { version } from './version.js';

const positive = { type: 'integer', minimum: 1 };
const index = { type: 'integer', minimum: 0 };
const string = { type: 'string' };
const limit = { ...positive, maximum: 30 };
const panelFilter = { source: string, kind: { ...string, enum: ['private', 'group'] }, peer: string, batchId: string,
  priority: { ...string, enum: ['immediate', 'low'] }, mentionsOnly: { type: 'boolean' } };
const tools = [
  { name: 'harness_status', description: 'Read BotMosire and bound DSH session status' },
  { name: 'harness_cancel', description: 'Request cancellation of the current run in the bound DSH session' },
  { name: 'mock_info', description: 'Query the simulated source' },
].map(tool => ({ ...tool, inputSchema: { type: 'object', properties: {} as Record<string, unknown>, additionalProperties: false, required: [] as string[] } }));
tools.push(
  { name: 'debug_reply', description: 'Answer a local operator debug question using its request ID. The result is stored for the operator.',
    inputSchema: { type: 'object', properties: { requestId: { type: 'string' }, text: { type: 'string' } },
      additionalProperties: false, required: ['requestId', 'text'] } },
  { name: 'qq_directories', description: 'Query OneBot friend and group directory counts',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false, required: [] } },
  { name: 'qq_recent', description: 'Read recent inbox messages and their conversation identifiers',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 30 } }, additionalProperties: false, required: [] } },
  { name: 'qq_reply', description: 'Send text to the QQ conversation associated with an inbox sequence. Reuse the same operation ID for retries.',
    inputSchema: { type: 'object', properties: { operation: { type: 'string' }, sequence: { type: 'integer' }, text: { type: 'string' } },
      additionalProperties: false, required: ['operation', 'sequence', 'text'] } },
  { name: 'qq_history', description: 'Page local QQ conversation history including confirmed outgoing messages. Use nextCursor with the same before or after direction.',
    inputSchema: { type: 'object', properties: { account: string, kind: { ...string, enum: ['private', 'group'] },
      peer: string, limit, before: positive, after: index }, additionalProperties: false, required: ['account', 'kind', 'peer'] } },
  { name: 'qq_quote', description: 'Resolve the message quoted by an Inbox sequence and get nearby messages in the same conversation.',
    inputSchema: { type: 'object', properties: { sequence: positive, context: { ...index, maximum: 10 } },
      additionalProperties: false, required: ['sequence'] } },
  { name: 'inbox_panel', description: 'Filter and page pending Inbox work. Use mentionsOnly for a compact direct-mention list. The revision identifies the displayed rows and through is the backlog boundary.',
    inputSchema: { type: 'object', properties: { ...panelFilter, limit: { ...positive, maximum: 100 }, cursor: string },
      additionalProperties: false, required: [] } },
  { name: 'inbox_ack', description: 'Confirm a revision or select displayed entries by indices or range. Pass sequences without a revision to confirm exact Inbox entries across pages.',
    inputSchema: { type: 'object', properties: { revision: string, sequences: { type: 'array', items: positive },
      indices: { type: 'array', items: positive }, rangeFrom: positive, rangeTo: positive }, additionalProperties: false, required: [] } },
  { name: 'inbox_ack_scope', description: 'Explicit bulk confirmation of matching pending work through a panel boundary, including entries outside the displayed page.',
    inputSchema: { type: 'object', properties: { ...panelFilter, through: index }, additionalProperties: false, required: ['through'] } },
  { name: 'qq_media_view', description: 'Download a QQ image by message sequence and zero-based segment. Open path with read_image. If parts are available, request a one-based part. For images inside a forward, provide node and imageSegment.',
    inputSchema: { type: 'object', properties: { sequence: positive, segment: index, node: index, imageSegment: index, part: positive },
      additionalProperties: false, required: ['sequence', 'segment'] } },
  { name: 'qq_forward_view', description: 'Expand one merged forward by message sequence and zero-based segment. Returned image indices can be passed to qq_media_view.',
    inputSchema: { type: 'object', properties: { sequence: positive, segment: index, offset: index, limit },
      additionalProperties: false, required: ['sequence', 'segment'] } },
  { name: 'qq_voice_view', description: 'Download a QQ voice message as a local WAV without sending it to a transcription provider.',
    inputSchema: { type: 'object', properties: { sequence: positive, segment: index },
      additionalProperties: false, required: ['sequence', 'segment'] } },
  { name: 'qq_transcribe', description: 'Transcribe the selected QQ voice segment using DeepSeek ASR. Only the selected audio is sent to the service.',
    inputSchema: { type: 'object', properties: { sequence: positive, segment: index },
      additionalProperties: false, required: ['sequence', 'segment'] } },
  { name: 'harness_upgrade', description: 'Prepare a verified BotMosire release or schedule the runtime and DSH bridge phases separately. Runtime and bridge requests return an operation ID. Use status to retrieve results after the session resumes.',
    inputSchema: { type: 'object', properties: { action: { ...string, enum: ['prepare', 'runtime', 'bridge', 'status'] },
      tag: string, sha256: string, archive: string, operation: string }, additionalProperties: false, required: ['action'] } },
);
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

function toolCommand(name: string, args: Record<string, unknown>): unknown[] {
  switch (name) {
    case 'harness_cancel': return ['dsh-cancel'];
    case 'debug_reply': return ['debug-reply', args.requestId, args.text];
    case 'mock_info': return ['tool', 'mock.info'];
    case 'qq_directories': return ['qq-directories'];
    case 'qq_recent': return ['qq-recent', args.limit ?? 10];
    case 'qq_reply': return ['qq-reply', args.operation, args.sequence, args.text];
    case 'qq_history': return ['qq-history', args];
    case 'qq_quote': return ['qq-quote', args.sequence, args.context ?? 3];
    case 'inbox_panel': return ['inbox-panel', args];
    case 'inbox_ack': return ['inbox-ack', args];
    case 'inbox_ack_scope': return ['inbox-ack-scope', args];
    case 'qq_media_view': return ['qq-image', args];
    case 'qq_forward_view': return ['qq-forward', args];
    case 'qq_voice_view': return ['qq-voice', args];
    case 'qq_transcribe': return ['qq-transcribe', args];
    default: throw new Error('Unknown MCP tool');
  }
}

function upgradeCommand(args: Record<string, unknown>): string[] {
  const { action, tag, sha256, archive, operation } = args;
  if (action === 'status' && (operation === undefined || typeof operation === 'string')) return ['status', ...(operation ? [operation] : [])];
  if ((action === 'runtime' || action === 'bridge') && typeof tag === 'string') return [action, tag];
  if (action === 'prepare' && typeof tag === 'string' && typeof sha256 === 'string' &&
      (archive === undefined || typeof archive === 'string')) return ['prepare', tag, sha256, ...(archive ? ['--archive=' + archive] : [])];
  throw new Error('Invalid upgrade arguments');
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
    else if (method === 'tools/list') result = { tools };
    else if (method === 'tools/call') {
      try {
        const tool = tools.find(tool => tool.name === params?.name);
        const args = params?.arguments ?? {};
        if (!tool || typeof args !== 'object' || Array.isArray(args) ||
            Object.keys(args).some(key => !Object.hasOwn(tool.inputSchema.properties, key))) {
          throw new Error('Unknown tool or unexpected arguments');
        }
        const value = params.name === 'harness_status' ? readStatus(dir) : params.name === 'harness_upgrade'
          ? await runUpgrade(dir, upgradeCommand(args)) : await submit(dir, validateCommand(toolCommand(params.name, args)));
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
