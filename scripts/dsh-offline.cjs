// Preload only inside isolated DSH test processes. Never fall through to a real provider.
const original = globalThis.fetch;
let retry = process.env.BM_TEST_RETRY === '1';
globalThis.fetch = async (url, options) => {
  const { pathname: path, hostname } = new URL(url.url ?? url);
  if (path === '/__bili/health' && ['localhost', '127.0.0.1', '[::1]'].includes(hostname)) {
    return original(url, { method: 'GET', redirect: 'error', signal: options?.signal });
  }
  if (path.endsWith('/models')) return Response.json({ data: [
    { id: 'deepseek-flash', api_capabilities: { anthropic_messages: {} } },
  ] });
  if (!path.endsWith('/messages')) throw new Error('offline fixture: ' + path);
  if (retry) {
    retry = false;
    return Response.json({ type: 'error', error: { type: 'overloaded_error', message: 'retry fixture' } },
      { status: 503, headers: { 'retry-after': '1' } });
  }
  const body = JSON.parse(options?.body ?? await url.text());
  const pending = body.messages.slice(body.messages.findLastIndex(m => m.role === 'assistant') + 1);
  // Production preflight may read an existing session. Its only allowed call
  // in this synthetic turn is a read-only management status query.
  const text = process.env.BM_HOST_PROBE === '1' ? '' : JSON.stringify(pending);
  const done = pending.some(m => Array.isArray(m.content) && m.content.some(block =>
    block.type === 'tool_result' && block.tool_use_id === 'toolu_test'));
  const candidate = text.match(/BM_TEST_SWITCH_([0-9a-f-]{36})/)?.[1];
  const operation = text.match(/Host operation host-[a-z]+ ([0-9a-f-]{36}) finished/)?.[1];
  const args = text.includes('BM_TEST_PREPARE') ? { action: 'host-prepare', version: '0.3.0-rc.2', nodeVersion: '26.13.1',
    ...(text.includes('BM_TEST_PREPARE_MCP') && { plugins: { 'dsh-mcp-connector': '0.2.130' } }) } :
    candidate ? { action: 'host-switch', candidate } :
    text.includes('BM_TEST_ROLLBACK') ? { action: 'host-rollback' } :
    operation ? { action: 'status', operation } : {};
  const probe = process.env.BM_HOST_PROBE === '1';
  if (probe) args.action = 'status';
  const tool = args.action ? 'bm_harness_upgrade' : 'bm_harness_status';
  if (!done && !body.tools?.some(t => t.name === tool)) throw new Error('Missing model tool ' + tool);
  const events = [
    { type: 'message_start', message: { id: 'msg_test', type: 'message', role: 'assistant', model: body.model,
      content: [], stop_reason: null, usage: { input_tokens: 50, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: done ? { type: 'text', text: '' } :
      { type: 'tool_use', id: 'toolu_test', name: tool, input: {} } },
    { type: 'content_block_delta', index: 0, delta: done ? { type: 'text_delta', text: 'done' } :
      { type: 'input_json_delta', partial_json: JSON.stringify(args) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: done ? 'end_turn' : 'tool_use', stop_sequence: null },
      usage: { output_tokens: 7 } },
    { type: 'message_stop' },
  ];
  return new Response(events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''),
    { headers: { 'content-type': 'text/event-stream' } });
};
