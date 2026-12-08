import { createInterface } from 'node:readline';
import { readStatus, submit, validateCommand } from './control.js';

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
);
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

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
        capabilities: { tools: {} }, serverInfo: { name: 'botmosire', version: '0.1.0' },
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
        const value = params.name === 'harness_status' ? readStatus(dir) : await submit(dir, validateCommand(
          params.name === 'harness_cancel' ? ['dsh-cancel'] :
            params.name === 'debug_reply' ? ['debug-reply', args.requestId, args.text] :
              params.name === 'qq_directories' ? ['qq-directories'] :
                params.name === 'qq_recent' ? ['qq-recent', args.limit ?? 10] :
                  params.name === 'qq_reply' ? ['qq-reply', args.operation, args.sequence, args.text] : ['tool', 'mock.info'],
        ));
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
