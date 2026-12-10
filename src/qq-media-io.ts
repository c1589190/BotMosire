import { spawn } from 'node:child_process';
import { once } from 'node:events';

function mediaUrl(value: unknown, groupFile: boolean): URL | undefined {
  if (typeof value !== 'string' || !URL.canParse(value)) return;
  const url = new URL(value);
  const hostAllowed = /(^|\.)qpic\.cn$/.test(url.hostname) || /^(?:grouptalk|c2ctalk)\.c2c\.qq\.com$/.test(url.hostname) || /^multimedia\.nt\.qq\.com(\.cn)?$/.test(url.hostname);
  const groupFileHost = groupFile && /(^|\.)ftn\.qq\.com$/.test(url.hostname);
  if ((hostAllowed || groupFileHost) && (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && !url.port) return url;
}

export async function fetchQqMedia(value: unknown, deadline: AbortSignal, byteLimit: number, groupFile = false): Promise<Buffer | undefined> {
  if (typeof value === 'string' && value.startsWith('base64://')) {
    const encoded = value.slice(9);
    if (encoded.length > Math.ceil(byteLimit / 3) * 4 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(encoded)) return;
    const bytes = Buffer.from(encoded, 'base64');
    return bytes.length <= byteLimit ? bytes : undefined;
  }
  let url = mediaUrl(value, groupFile);
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(4500)]);
  try {
    for (let redirects = 0; url && redirects < 3; redirects++) {
      const response = await fetch(url, { redirect: 'manual', signal });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel();
        url = location ? mediaUrl(new URL(location, url).href, groupFile) : undefined;
        continue;
      }
      if (!response.ok || !response.body || Number(response.headers.get('content-length')) > byteLimit) {
        await response.body?.cancel();
        return;
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let length = 0;
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        length += chunk.value.byteLength;
        if (length > byteLimit) {
          await reader.cancel();
          return;
        }
        chunks.push(chunk.value);
      }
      const bytes = Buffer.concat(chunks, length);
      return bytes;
    }
  } catch {
    // A stored QQ media URL may expire. The source can try a fresh URL.
  }
}

export async function runMediaTool(command: string, args: string[], timeout: number, signal?: AbortSignal, stdout: number | 'ignore' = 'ignore') {
  const child = spawn(command, args, { signal, timeout, killSignal: 'SIGKILL', stdio: ['ignore', stdout, 'ignore'] });
  const [code] = await once(child, 'exit');
  if (code !== 0) throw new Error(`${command} could not process the media`);
}
