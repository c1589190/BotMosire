import { createHash, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { configKeys, configObject } from '../runtime-config.js';
import { pluginPublication, type PluginContext, type PluginPublication } from '../plugin-api.js';

const bodyLimit = 16384;
const publisherId = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,47}$/;

function digest(value: string) { return createHash('sha256').update(value).digest(); }

function settings(config: PluginContext['config']) {
  configKeys(config, ['host', 'port', 'publishers']);
  const { host = '127.0.0.1', port = 3090, publishers } = config;
  if (typeof host !== 'string' || !host.trim() || typeof port !== 'number' || !Number.isInteger(port) ||
      port < 0 || port > 65535 || !Array.isArray(publishers) || !publishers.length || publishers.length > 32) {
    throw new Error('Inbox HTTP needs a bind address and at least one publisher');
  }
  const seenIds = new Set<string>();
  const seenTokens = new Set<string>();
  const clients = publishers.map(value => {
    const input = configObject(value);
    configKeys(input, ['id', 'token', 'delivery']);
    const { id, token, delivery = 'wake' } = input;
    if (typeof id !== 'string' || !publisherId.test(id) || seenIds.has(id) ||
        typeof token !== 'string' || !/^[!-~]{16,512}$/.test(token) || seenTokens.has(token) ||
        (delivery !== 'wake' && delivery !== 'digest' && delivery !== 'record')) throw new Error('Invalid Inbox HTTP publisher');
    seenIds.add(id);
    seenTokens.add(token);
    return { id, token: digest(token), delivery } as { id: string; token: Buffer; delivery: PluginPublication['delivery'] };
  });
  return { host, port, clients };
}

function send(res: ServerResponse, code: number, value: unknown) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function readPublication(req: IncomingMessage) {
  if (Number(req.headers['content-length']) > bodyLimit) throw new Error('large');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > bodyLimit) throw new Error('large');
    chunks.push(bytes);
  }
  const body = configObject(JSON.parse(Buffer.concat(chunks, size).toString('utf8')));
  configKeys(body, ['id', 'text']);
  return pluginPublication(body);
}

export async function activate(ctx: PluginContext) {
  const config = settings(ctx.config);
  let pending = 0;
  const server = createServer({ headersTimeout: 5000, requestTimeout: 10000 }, (req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent && !res.destroyed) send(res, 503, { error: 'Inbox is temporarily unavailable' });
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (req.url !== '/v1/inbox/events') return send(res, 404, { error: 'Unknown route' });
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return send(res, 405, { error: 'Use POST' });
    }
    const auth = /^Bearer ([!-~]{16,512})$/i.exec(req.headers.authorization ?? '');
    const hash = auth && digest(auth[1]);
    const publisher = hash && config.clients.find(client => timingSafeEqual(hash, client.token));
    if (!publisher) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      res.setHeader('Connection', 'close');
      return send(res, 401, { error: 'A publisher token is required' });
    }
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      res.setHeader('Connection', 'close');
      return send(res, 415, { error: 'Use application/json' });
    }
    if (pending >= 16) {
      res.setHeader('Retry-After', '1');
      res.setHeader('Connection', 'close');
      return send(res, 503, { error: 'Inbox publisher is busy' });
    }
    pending++;
    try {
      let event: PluginPublication;
      try { event = await readPublication(req); }
      catch (error) {
        const large = error instanceof Error && error.message === 'large';
        res.setHeader('Connection', 'close');
        return send(res, large ? 413 : 400, { error: large ? 'Request is too large' : 'Expected a valid event ID and text' });
      }
      const receipt = await ctx.inbox.publish({ ...event, channel: publisher.id, delivery: publisher.delivery });
      send(res, receipt.duplicate ? 200 : 202, receipt);
    } finally { pending--; }
  }

  server.setTimeout(10000, socket => socket.destroy());
  await once(server.listen(config.port, config.host), 'listening');
  const address = server.address() as AddressInfo;
  ctx.report({ address: address.address, port: address.port, endpoint: '/v1/inbox/events', publishers: config.clients.map(client => client.id) });
  return () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
