interface Port {
  postMessage(message: unknown): void;
  on(event: 'message', cb: (message: unknown) => void): unknown;
}

export class PluginRpc {
  private next = 0;
  private closed = false;
  private readonly pending = new Map<number, (ok: boolean, value: unknown) => void>();

  constructor(private readonly port: Port, private readonly receive: (method: string, value: unknown) => unknown) {
    port.on('message', message => this.dispatch(message));
  }

  request<T = unknown>(method: string, value?: unknown, timeout = 12000): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Plugin worker is closed'));
    if (this.pending.size >= 48) return Promise.reject(new Error('Plugin worker queue is full'));
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const settle = (ok: boolean, result: unknown) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (ok) resolve(result as T);
        else reject(new Error(String(result)));
      };
      const timer = setTimeout(() => settle(false, 'Plugin ' + method + ' timed out'), timeout);
      this.pending.set(id, settle);
      try { this.port.postMessage({ id, method, value }); }
      catch (error) { settle(false, messageOf(error)); }
    });
  }

  close(reason = 'Plugin worker stopped') {
    this.closed = true;
    for (const settle of this.pending.values()) settle(false, reason);
  }

  private dispatch(raw: unknown) {
    if (this.closed || !raw || typeof raw !== 'object') return;
    const { id, method, reply, ok, value } = raw as { id?: number; method?: string; reply?: number; ok?: boolean; value?: unknown };
    if (typeof reply === 'number') {
      this.pending.get(reply)?.(ok === true, value);
    } else if (typeof id === 'number' && typeof method === 'string') {
      const send = (ok: boolean, value: unknown) => {
        if (this.closed) return;
        try { this.port.postMessage({ reply: id, ok, value }); }
        catch (error) { this.port.postMessage({ reply: id, ok: false, value: messageOf(error) }); }
      };
      void Promise.resolve().then(() => this.receive(method, value)).then(
        reply => send(true, reply), error => send(false, messageOf(error)));
    }
  }
}

export function messageOf(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 600);
}
