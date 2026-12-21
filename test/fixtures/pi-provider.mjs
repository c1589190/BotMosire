import { createServer } from 'node:http';

function sseChunk(id, model, delta, finish = null) {
  return `data: ${JSON.stringify({
    id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

/**
 * Local OpenAI-compatible provider for real Pi tests. Responses are controlled
 * in memory; every chat request is recorded for assertions.
 */
export async function startPiProvider() {
  const queue = [];
  const requests = [];
  const allRequests = [];
  let counter = 0;
  const waiters = [];
  const sockets = new Set();
  const server = createServer(async (req, res) => {
    allRequests.push({ at: Date.now(), method: req.method, url: req.url });
    if (req.method === 'GET' && req.url?.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-model', object: 'model' }] }));
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch { /* Keep an empty body. */ }
    requests.push({ at: Date.now(), method: req.method, url: req.url, body });
    while (!queue.length && waiters.length) waiters.shift()(body);
    let response = queue.shift() ?? { text: 'OK' };
    if (typeof response === 'function') response = await response(body);
    if (response.delayMs) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, response.delayMs);
        res.once('close', () => { clearTimeout(timer); resolve(); });
      });
    }
    if (res.destroyed) return;
    if (response.status && response.status !== 200) {
      res.writeHead(response.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: response.error || 'mock failure',
        type: 'error', code: response.code || 'MOCK_ERROR' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const id = 'chatcmpl-' + (++counter);
    const model = body.model || 'mock-model';
    res.write(sseChunk(id, model, { role: 'assistant', content: '' }));
    if (response.toolCalls?.length) {
      for (let index = 0; index < response.toolCalls.length; index++) {
        const call = response.toolCalls[index];
        res.write(sseChunk(id, model, { tool_calls: [{
          index, id: call.id || `call_${index}`, type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
        }] }));
      }
      res.write(sseChunk(id, model, {}, 'tool_calls'));
    } else if (response.parts) {
      for (const part of response.parts) {
        if (part && typeof part === 'object') {
          if (part.delayMs) {
            await new Promise(resolve => {
              const timer = setTimeout(resolve, part.delayMs);
              res.once('close', () => { clearTimeout(timer); resolve(); });
            });
          }
          if (res.destroyed) return;
          res.write(sseChunk(id, model, { content: part.text ?? '' }));
        } else {
          res.write(sseChunk(id, model, { content: part }));
        }
      }
      res.write(sseChunk(id, model, {}, 'stop'));
    } else {
      res.write(sseChunk(id, model, { content: response.text ?? 'OK' }));
      res.write(sseChunk(id, model, {}, 'stop'));
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    allRequests,
    enqueue(...responses) { queue.push(...responses); },
    clear() { queue.length = 0; },
    async close() {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
