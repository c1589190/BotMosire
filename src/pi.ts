import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, chmodSync, constants, existsSync, lstatSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Batch } from './inbox.js';
import { inboxDelivery } from './inbox-format.js';
import { lock, privateDirectory, writeJson } from './local.js';
import { capturePiContextBatch, newestContextLine, piBindingKey, PiSessionIndex,
  type PiBatchEvidence, type PiSessionInfo } from './pi-session.js';
import { contextBatchFile, type ContextBatch } from './memory-format.js';
import { operationIdPattern } from './dsh-operations.js';
import { sanitizeCapabilities, sanitizeProgressSnapshot, type ConditionalCancelRequest, type PiCapabilities,
  type PiProgressSnapshot } from './responsiveness.js';

export const piProtocolVersion = 1;
export const piLeaseMs = 4000;
const adoptMs = 5000;
const startupMs = 20000;
const tmuxSession = 'botmosire-pi';
const serverSession = 'pi-bridge.sock';

export interface PiOptions {
  sessionFile: string;
  bin: string;
  cwd?: string;
  agentDir?: string;
  extension?: string;
}

export interface PiModelSelection { provider: string; model: string; reasoningEffort?: string }

export interface PiReport {
  generation: string;
  bridgeVersion?: string;
  extensionGeneration?: string;
  connectionId?: string;
  sessionId: string;
  sessionFile: string;
  time: number;
  ready: boolean;
  busy: boolean;
  idle: boolean;
  toolsReady: boolean;
  toolsTransport: 'native';
  tools: string[];
  mcp: 'connected' | 'disconnected';
  model?: { next: PiModelSelection | null; lastUsed: PiModelSelection | null; pending: PiModelSelection | null };
  modelRecovery?: { protocol: number; revision: string };
  modelControl?: boolean;
  capabilities?: PiCapabilities;
  progress?: PiProgressSnapshot;
  progressStatus?: 'available' | 'unsupported' | 'disconnected' | 'stale' | 'missing';
  pid: number | null;
  tmuxPid: number | null;
  error?: string;
  promptActive?: boolean;
  leafId?: string | null;
  shutdown?: { reason: string; at: number };
  heartbeatAgeMs?: number;
}

interface PiHello {
  presentation?: number;
  bridgeVersion?: string;
  type: 'hello';
  protocol: number;
  hostGeneration: string;
  generation: string;
  connectionId: string;
  sessionId: string;
  sessionFile: string;
  cwd: string;
  pid: number;
  idle: boolean;
  busy?: boolean;
  promptActive?: boolean;
  toolsReady: boolean;
  tools?: string[];
  model?: { provider: string; model: string; reasoningEffort?: string; thinkingLevel?: string } | null;
  leafId?: string | null;
  modelControl?: boolean;
  error?: string;
  capabilities?: unknown;
  progress?: unknown;
}

interface OwnerFile {
  version: 1;
  generation: string;
  sessionFile: string;
  sessionId: string;
  cwd: string;
  bin: string;
  extension: string;
  agentDir: string;
  socketPath: string;
  tmuxSocket: string;
  configFile: string;
  serverPid: number;
  serverStart: string;
  piPid?: number;
  piStart?: string;
  startedAt: number;
}

interface PiPauseFile {
  batchId: string;
  recovery: number;
  reason: 'INJECTION_UNKNOWN' | 'TERMINAL_UNKNOWN' | 'BRANCH_CHANGED' | 'SESSION_CHANGED' | 'HOST_ERROR';
  generation: string | null;
  at: number;
  evidence?: Record<string, unknown>;
}

interface Connection {
  socket: Socket;
  connectionId: string;
  generation: string;
  pid: number;
  start: string;
  hello: PiHello;
  lastSeen: number;
  idle: boolean;
  busy: boolean;
  promptActive: boolean;
  toolsReady: boolean;
  tools: string[];
  model: PiModelSelection | null;
  pendingModel?: PiModelSelection | null;
  lastUsed?: PiModelSelection | null;
  modelRecovery?: boolean;
  modelControl: boolean;
  leafId: string | null;
  error?: string;
  buffer: string;
  capabilities?: PiCapabilities;
  progress?: PiProgressSnapshot;
  progressAt?: number;
}

export interface PiCancelRequestFile {
  protocol: 1;
  host: 'pi';
  batchId: string;
  recovery: number;
  requestId: string;
  hostGeneration: string;
  extensionGeneration: string;
  connectionId: string;
  progressSeq: number;
  state: 'REQUESTED' | 'ACCEPTED' | 'REJECTED' | 'PENDING_RECOVERY';
  requestedAt: number;
  acceptedAt?: number | null;
  rejectedAt?: number | null;
  reason?: string;
}

export interface PiCancelResult {
  id: string;
  accepted: boolean;
  reason?: string;
  batchId?: string;
  recovery?: number;
  progressSeq?: number;
  at: number;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function proc(pid: number): { start: string; cmdline: string; ppid: number } | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
    return { start: fields[19], cmdline, ppid: Number(fields[1]) };
  } catch {
    return undefined;
  }
}

function descendantOf(pid: number, ancestor: number): boolean {
  let cursor = pid;
  for (let depth = 0; depth < 16; depth++) {
    const info = proc(cursor);
    if (!info || !Number.isSafeInteger(info.ppid) || info.ppid <= 1) return false;
    if (info.ppid === ancestor) return true;
    cursor = info.ppid;
  }
  return false;
}

function alive(pid: number, start?: string): boolean {
  const info = proc(pid);
  return !!info && (!start || info.start === start);
}

function which(bin: string, env: NodeJS.ProcessEnv): string {
  if (bin.includes('/')) {
    const path = resolve(bin);
    const info = statSync(path, { throwIfNoEntry: false });
    if (!info?.isFile()) throw new Error(`Pi executable not found: ${bin}`);
    accessSync(path, constants.X_OK);
    return path;
  }
  for (const dir of (env.PATH ?? '').split(':')) {
    if (!dir) continue;
    const path = join(dir, bin);
    try {
      const info = statSync(path);
      if (info.isFile()) {
        accessSync(path, constants.X_OK);
        return path;
      }
    } catch { /* Keep searching PATH. */ }
  }
  throw new Error(`Pi executable not found on PATH: ${bin}`);
}

export const supportedPiVersions = '1.10.x or 1.11.x';

export function supportsPiVersion(version: string): boolean {
  return /^1\.(?:10|11)\.[0-9]+$/.test(version);
}

function checkPiVersion(bin: string, env: NodeJS.ProcessEnv): void {
  const version = spawnSync(bin, ['--version'], { timeout: 5000, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });
  if (version.error) throw new Error(`Could not run Pi: ${version.error.message}`);
  const text = version.stdout.trim() || version.stderr.trim();
  const value = text.replace(/^v/, '');
  if (version.status !== 0 || !/^\d+\.\d+\.\d+/.test(value)) {
    throw new Error(`Could not determine the installed Pi version: ${text.slice(0, 200)}`);
  }
  if (!supportsPiVersion(value)) throw new Error(`Unsupported Pi version ${value.slice(0, 100)} (requires ${supportedPiVersions})`);
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.TMUX;
  delete env.TMUX_PANE;
  // Do not inherit markers from an enclosing Pi session. Pi sets these for its own tools.
  for (const key of ['AI_AGENT', 'PI_CODING_AGENT', 'PI_SESSION_ID', 'PI_SESSION_FILE',
    'PI_PROVIDER', 'PI_MODEL', 'PI_REASONING_LEVEL']) delete env[key];
  return env;
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function socketPathFor(dir: string, name: string): string {
  const direct = join(dir, name);
  if (Buffer.byteLength(direct) < 100) return direct;
  const hash = createHash('sha256').update(dir).digest('hex').slice(0, 12);
  const alt = join(tmpdir(), `bm-pi-${hash}`);
  privateDirectory(alt);
  return join(alt, name);
}

function readOptional<T>(path: string): T | undefined {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function batchKey(batch: Batch): string {
  return `${batch.id}:${batch.recovery ?? 0}`;
}

function recoveryNumber(batch: Batch): number {
  return batch.recovery ?? 0;
}

export class PiRuntime {
  readonly bindingKey: string;
  readonly info: Omit<PiSessionInfo, 'entries'>;
  private readonly index: PiSessionIndex;
  private readonly writerLock: string;
  readonly options: Required<PiOptions>;
  private readonly socketPath: string;
  private readonly tmuxSocket: string;
  private readonly configFile: string;
  private readonly ownerFile: string;
  private readonly server: Server;
  private readonly releaseLock: () => void;
  private listening = false;
  private listenError?: string;
  private generation?: string;
  private connection?: Connection;
  private serverPid?: number;
  private serverStart?: string;
  private piPid?: number;
  private piStart?: string;
  private startedAt = 0;
  private retryAt = 0;
  private failures = 0;
  private lastError?: string;
  private lastExit: { at: number; code?: number | null; signal?: string | null; reason: string } | null = null;
  private lastViolation?: { code: string; message: string; at: number };
  private lastShutdown?: { reason: string; at: number };
  private offered?: { key: string; connectionId: string };
  private adoption?: { until: number; generation: string; owner: OwnerFile };
  private stopping = false;
  private stopped = false;
  private restoring = false;
  private nextCheck = 0;
  private starts = 0;
  private recoveryCount = 0;
  private recoveryError?: string;
  private contextThrough = 0;
  private contextInitialized = false;
  private modelRequests = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private cancelResults = new Map<string, PiCancelResult>();
  private readonly originalBin: string;
  private readonly originalExtension: string;
  private adoptChecked = false;

  constructor(private readonly dir: string, options: PiOptions, private readonly entry: string) {
    const requested = resolve(options.sessionFile ?? '');
    let sessionPath: string;
    try { sessionPath = realpathSync(requested); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`Pi session file not found: ${requested}`);
      throw error;
    }
    this.index = new PiSessionIndex(sessionPath);
    const { entries: _entries, ...header } = this.index.read();
    this.info = header;
    this.bindingKey = piBindingKey(this.info.id);
    const env = cleanEnv();
    this.originalBin = which(options.bin, env);
    const bin = which(readOptional<{ bin: string }>(join(dir, 'pi-host.json'))?.bin ?? this.originalBin, env);
    checkPiVersion(bin, env);
    const headerCwd = realpathSync(this.info.cwd);
    const cwd = options.cwd ? realpathSync(resolve(options.cwd)) : headerCwd;
    if (cwd !== headerCwd) throw new Error('Pi working directory must match the session header cwd');
    privateDirectory(dir);
    const agentDir = options.agentDir ? resolve(options.agentDir) : join(dir, 'pi-agent');
    privateDirectory(agentDir);
    this.originalExtension = options.extension ? resolve(options.extension) : fileURLToPath(new URL('./pi-extension.js', import.meta.url));
    const extension = readOptional<{ path: string }>(join(dir, 'pi-extension.json'))?.path ?? this.originalExtension;
    const extInfo = statSync(extension, { throwIfNoEntry: false });
    if (!extInfo?.isFile()) throw new Error(`Pi BotMosire extension not found: ${extension}`);
    this.options = { sessionFile: sessionPath, bin, cwd, agentDir, extension };
    this.socketPath = socketPathFor(dir, serverSession);
    this.tmuxSocket = socketPathFor(dir, 'pi-tmux.sock');
    this.configFile = join(dir, 'pi-bridge.json');
    this.ownerFile = join(dir, 'pi-owner.json');
    privateDirectory(dirname(this.socketPath));
    const lockPath = join(dirname(this.info.path), `.${basename(this.info.path)}.botmosire.lock`);
    this.writerLock = lockPath + '.writer';
    this.releaseLock = lock(lockPath);
    try {
      // The supervisor lock serializes startup. The writer lock survives supervisor loss.
      try { lock(this.writerLock)(); }
      catch (error) {
        const owner = readOptional<OwnerFile>(this.ownerFile);
        if (!owner || owner.sessionFile !== sessionPath || owner.sessionId !== this.info.id ||
            owner.tmuxSocket !== this.tmuxSocket || !alive(owner.serverPid, owner.serverStart) ||
            this.tmuxServerPid() !== owner.serverPid) throw error;
      }
      const existing = lstatSync(this.socketPath, { throwIfNoEntry: false });
      if (existing && !existing.isSocket()) throw new Error('Pi IPC path exists and is not a socket');
      if (existing?.isSocket()) rmSync(this.socketPath, { force: true });
      this.server = createServer(socket => this.accept(socket));
      this.server.on('error', error => { this.listenError = describe(error); });
      this.server.listen(this.socketPath, () => {
        try { chmodSync(this.socketPath, 0o600); }
        catch { /* The runtime directory is already private. */ }
        this.listening = true;
      });
    } catch (error) {
      this.releaseLock();
      throw error;
    }
  }

  get pid(): number | null {
    return this.piPid ?? null;
  }

  get metricsPid(): number | null {
    return this.serverPid ?? this.piPid ?? null;
  }

  get startsCount(): number { return this.starts; }

  launchSettings() {
    return { ...this.options };
  }

  private pausePath(): string { return join(this.dir, 'pi-pause.json'); }
  private intentsDir(): string { return join(this.dir, 'pi-intents'); }
  private evidenceDir(): string { return join(this.dir, 'pi-evidence'); }
  private injectingDir(): string { return join(this.dir, 'pi-injecting'); }
  private cancelRequestsDir(): string { return join(this.dir, 'pi-cancel-requests'); }

  intentPath(batch: Batch): string {
    return join(this.intentsDir(), `${batch.id}-${recoveryNumber(batch)}.json`);
  }

  terminalEvidencePath(batch: Batch): string {
    return join(this.evidenceDir(), `${batch.id}-${recoveryNumber(batch)}.json`);
  }

  injectingMarkerPath(batch: Batch): string {
    return join(this.injectingDir(), `${batch.id}-${recoveryNumber(batch)}.json`);
  }

  cancelRequestPath(batch: Batch): string {
    return join(this.cancelRequestsDir(), `${batch.id}-${recoveryNumber(batch)}.json`);
  }

  readCancelRequest(batch: Batch): PiCancelRequestFile | undefined {
    const value = readOptional<PiCancelRequestFile>(this.cancelRequestPath(batch));
    if (!value) return;
    if (value.protocol !== 1 || value.host !== 'pi' || value.batchId !== batch.id ||
        value.recovery !== recoveryNumber(batch) || typeof value.requestId !== 'string' ||
        typeof value.state !== 'string' || !['REQUESTED', 'ACCEPTED', 'REJECTED', 'PENDING_RECOVERY'].includes(value.state) ||
        !Number.isFinite(value.requestedAt)) throw new Error('Invalid Pi cancel request marker');
    return value;
  }

  writeCancelRequest(batch: Batch, value: PiCancelRequestFile): void {
    privateDirectory(this.cancelRequestsDir());
    writeJson(this.cancelRequestPath(batch), value, true);
  }

  clearCancelRequest(batch: Batch): void {
    rmSync(this.cancelRequestPath(batch), { force: true });
  }

  hasIntent(batch: Batch): boolean {
    return existsSync(this.intentPath(batch));
  }

  readIntent(batch: Batch): Record<string, unknown> | undefined {
    return readOptional<Record<string, unknown>>(this.intentPath(batch));
  }

  writeIntent(batch: Batch, value: Record<string, unknown>): void {
    privateDirectory(this.intentsDir());
    writeJson(this.intentPath(batch), {
      protocol: piProtocolVersion, host: 'pi', batchId: batch.id, recovery: recoveryNumber(batch),
      sessionId: this.info.id, sessionFile: this.info.path, generation: this.generation ?? null,
      createdAt: Date.now(), ...value,
    }, true);
  }

  clearIntent(batch: Batch): void {
    rmSync(this.intentPath(batch), { force: true });
  }

  hasInjectingMarker(batch: Batch): boolean {
    return existsSync(this.injectingMarkerPath(batch));
  }

  readInjectingMarker(batch: Batch): Record<string, unknown> | undefined {
    return readOptional<Record<string, unknown>>(this.injectingMarkerPath(batch));
  }

  readTerminalEvidence(batch: Batch): Record<string, unknown> | undefined {
    return readOptional<Record<string, unknown>>(this.terminalEvidencePath(batch));
  }

  writeTerminalEvidence(batch: Batch, value: Record<string, unknown>): void {
    privateDirectory(this.evidenceDir());
    writeJson(this.terminalEvidencePath(batch), {
      protocol: piProtocolVersion, host: 'pi', batchId: batch.id, recovery: recoveryNumber(batch),
      sessionId: this.info.id, sessionFile: this.info.path, ...value,
    }, true);
  }

  clearBatchFiles(batch: Batch): void {
    rmSync(this.intentPath(batch), { force: true });
    rmSync(this.injectingMarkerPath(batch), { force: true });
    rmSync(this.cancelRequestPath(batch), { force: true });
  }

  evidence(batch: Batch): PiBatchEvidence {
    return this.index.evidence(batch.id, recoveryNumber(batch));
  }

  readPause(): PiPauseFile | undefined {
    const pause = readOptional<PiPauseFile>(this.pausePath());
    if (!pause) return;
    if (!/^[a-f0-9-]{36}$/.test(pause.batchId) || !Number.isSafeInteger(pause.recovery) ||
        !Number.isSafeInteger(pause.at) || !pause.reason) throw new Error('Invalid Pi delivery pause');
    if (pause.generation === null) {
      // Legacy pauses recorded before the first handshake need a stable review token.
      pause.generation = randomUUID();
      writeJson(this.pausePath(), pause, true);
    }
    return pause;
  }

  pause(value: Omit<PiPauseFile, 'at'>): void {
    const pause: PiPauseFile = { ...value, generation: value.generation ?? randomUUID(), at: Date.now() };
    writeJson(this.pausePath(), pause, true);
  }

  clearPause(): void {
    rmSync(this.pausePath(), { force: true });
  }

  deliveryStatus(report = this.report()) {
    try {
      const pause = this.readPause();
      if (pause) return { state: 'paused' as const, pause, persisted: true, host: 'pi' as const };
      if (report?.error === 'PI_HEARTBEAT_TIMEOUT' || report?.error === 'PI_DISCONNECTED') {
        return { state: 'active' as const, host: 'pi' as const, warning: report.error };
      }
      return { state: 'active' as const, host: 'pi' as const };
    } catch {
      return { state: 'error' as const, reason: 'PAUSE_STATE_UNAVAILABLE', host: 'pi' as const };
    }
  }

  validateReview(expected?: { batchId?: string; generation?: string; recovery?: number }) {
    const pause = this.readPause();
    if (!pause) throw new Error('Pi delivery is not paused');
    if (!expected?.batchId || expected.batchId !== pause.batchId) {
      throw new Error('Delivery pause belongs to a different Inbox batch; refresh status before resuming');
    }
    if (!expected.generation || expected.generation !== pause.generation) {
      throw new Error('Delivery pause belongs to a previous Pi generation; refresh status before resuming');
    }
    if (expected.recovery !== pause.recovery) throw new Error('Missing or different Pi recovery round');
    return pause;
  }

  pendingMemoryContext(): { batch: ContextBatch; collected(): void } | undefined {
    const path = join(this.dir, contextBatchFile);
    const batch = readOptional<ContextBatch>(path);
    if (!batch) return;
    return { batch, collected: () => rmSync(path, { force: true }) };
  }

  private captureContext(): void {
    if (!this.report()?.ready && !this.connection) return;
    try {
      const info = this.index.read();
      if (!this.contextInitialized) {
        this.contextInitialized = true;
        this.contextThrough = Math.max(0, newestContextLine(info) - 200);
      }
      if (newestContextLine(info) <= this.contextThrough) return;
      if (!existsSync(join(this.dir, contextBatchFile))) {
        const { batch, through } = capturePiContextBatch(info, this.bindingKey, this.contextThrough, 200);
        if (batch.entries.length) writeJson(join(this.dir, contextBatchFile), batch);
        this.contextThrough = through;
        this.index.discardThrough(through);
      }
    } catch (error) {
      this.recoveryError = describe(error);
    }
  }

  tick(allowRecovery = true, now = Date.now()): void {
    // Explicit restart owns the launch and checks liveness while waiting for the handshake.
    if (this.stopping || this.stopped || this.restoring) return;
    if (this.listenError) { this.lastError = this.listenError; return; }
    if (!this.listening) return;
    if (!this.adoptChecked) {
      this.adoptChecked = true;
      this.prepareExisting(now);
    }
    if (this.adoption) {
      if (this.connection) {
        if (!this.adoptionValid()) {
          this.adoption = undefined;
          this.recycleExisting();
        } else return;
      } else if (now >= this.adoption.until) {
        this.adoption = undefined;
        this.recycleExisting();
        this.start(now);
        return;
      } else {
        return;
      }
    }
    if (!this.generation) {
      if (now >= this.retryAt) this.start(now);
      return;
    }
    if (!this.serverPid || !alive(this.serverPid, this.serverStart)) {
      this.handleExit('tmux-server-exited', now);
      return;
    }
    if (this.piPid && !alive(this.piPid, this.piStart)) {
      this.handleExit('pi-exited', now);
      return;
    }
    if (now >= this.nextCheck) {
      this.nextCheck = now + 1000;
      if (!this.connection && this.startedAt && now - this.startedAt > startupMs) {
        this.lastError = 'Pi did not connect its BotMosire extension before the startup timeout';
        this.handleExit('startup-timeout', now);
        return;
      }
    }
    if (!allowRecovery) return;
    // An extension that is older than one lease is reported as unready by report().
    if (this.generation && this.connection && now - this.connection.lastSeen > 30000 && this.connection.pid && !alive(this.connection.pid, this.connection.start)) {
      this.handleExit('bridge-exited', now);
    }
    this.captureContext();
  }

  private prepareExisting(now: number): void {
    const owner = readOptional<OwnerFile>(this.ownerFile);
    const bridge = readOptional<{ hostGeneration?: string; sessionId?: string; sessionFile?: string; cwd?: string }>(this.configFile);
    let candidate: OwnerFile | undefined;
    if (owner && owner.version === 1 && owner.sessionFile === this.info.path &&
        owner.sessionId === this.info.id && owner.cwd === this.options.cwd &&
        owner.bin === this.options.bin && owner.extension === this.options.extension &&
        owner.agentDir === this.options.agentDir && owner.socketPath === this.socketPath &&
        owner.tmuxSocket === this.tmuxSocket && alive(owner.serverPid, owner.serverStart)) {
      const cmd = proc(owner.serverPid)?.cmdline ?? '';
      if (cmd.includes(owner.tmuxSocket)) candidate = owner;
    }
    if (!candidate && bridge?.hostGeneration && bridge.sessionId === this.info.id && bridge.sessionFile === this.info.path &&
        bridge.cwd === this.options.cwd && this.tmuxServerAlive()) {
      const pid = this.tmuxServerPid();
      const info = pid ? proc(pid) : undefined;
      if (pid && info && info.cmdline.includes(this.tmuxSocket)) {
        candidate = {
          version: 1, generation: bridge.hostGeneration, sessionFile: this.info.path, sessionId: this.info.id,
          cwd: this.options.cwd, bin: this.options.bin, extension: this.options.extension, agentDir: this.options.agentDir,
          socketPath: this.socketPath, tmuxSocket: this.tmuxSocket, configFile: this.configFile,
          serverPid: pid, serverStart: info.start, startedAt: now,
        };
      }
    }
    if (!candidate) {
      this.recycleExisting();
      return;
    }
    this.generation = candidate.generation;
    this.serverPid = candidate.serverPid;
    this.serverStart = candidate.serverStart;
    this.piPid = candidate.piPid;
    this.piStart = candidate.piStart;
    this.startedAt = candidate.startedAt;
    this.adoption = { until: now + adoptMs, generation: candidate.generation, owner: candidate };
  }

  private adoptionValid(): boolean {
    return !!this.adoption && this.connection?.hello.hostGeneration === this.adoption.generation &&
      this.connection.hello.sessionId === this.info.id && this.connection.hello.sessionFile === this.info.path;
  }

  private tmux(args: string[], timeout = 4000): { status: number | null; stdout: string; stderr: string } {
    const result = spawnSync('tmux', ['-S', this.tmuxSocket, '-f', '/dev/null', ...args], {
      timeout, encoding: 'utf8', env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr || result.error?.message || '' };
  }

  private tmuxServerAlive(): boolean {
    if (!existsSync(this.tmuxSocket)) return false;
    const result = this.tmux(['has-session', '-t', tmuxSession], 1500);
    return result.status === 0;
  }

  private tmuxServerPid(): number | undefined {
    const result = this.tmux(['display-message', '-p', '-t', tmuxSession, '#{pid}'], 1500);
    if (result.status !== 0) return;
    const pid = Number(result.stdout.trim());
    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  }

  private recycleExisting(): void {
    const pid = this.tmuxServerPid();
    if (pid) {
      const info = proc(pid);
      if (info?.cmdline.includes(this.tmuxSocket)) {
        this.tmux(['kill-server'], 3000);
        try { process.kill(pid, 'SIGTERM'); } catch { /* Already gone. */ }
        if (alive(pid, info.start)) {
          try { process.kill(pid, 'SIGKILL'); } catch { /* Already gone. */ }
        }
      }
    }
    if (this.piPid && alive(this.piPid, this.piStart) && this.piPid !== process.pid) {
      try { process.kill(this.piPid, 'SIGTERM'); } catch { /* Already gone. */ }
      try { process.kill(this.piPid, 'SIGKILL'); } catch { /* Already gone. */ }
    }
    rmSync(this.tmuxSocket, { force: true });
    rmSync(this.ownerFile, { force: true });
    this.generation = undefined;
    this.serverPid = undefined;
    this.serverStart = undefined;
    this.piPid = undefined;
    this.piStart = undefined;
  }

  private start(now: number): void {
    rmSync(this.ownerFile, { force: true });
    rmSync(this.tmuxSocket, { force: true });
    const stale = lstatSync(this.tmuxSocket, { throwIfNoEntry: false });
    if (stale) rmSync(this.tmuxSocket, { force: true });
    privateDirectory(this.dir);
    const generation = randomUUID();
    writeJson(this.configFile, {
      protocol: piProtocolVersion, dir: this.dir, socketPath: this.socketPath, sessionFile: this.info.path,
      sessionId: this.info.id, cwd: this.options.cwd, hostGeneration: generation, extension: this.options.extension,
    }, true);
    const env = cleanEnv();
    const command = [
      // SIGKILL may return before Linux releases the previous writer's file description.
      'exec', 'flock', '-w', '2', '-F', shellQuote(this.writerLock), '/usr/bin/env',
      'HOME=' + shellQuote(env.HOME ?? this.dir),
      'PI_CODING_AGENT_DIR=' + shellQuote(this.options.agentDir),
      'BOTMOSIRE_PI_CONFIG=' + shellQuote(this.configFile),
      'PATH=' + shellQuote(env.PATH ?? '/usr/bin:/bin'),
      shellQuote(this.options.bin),
      '--agent-dir', shellQuote(this.options.agentDir),
      '--session', shellQuote(this.info.path),
      '--approve',
      '--extension', shellQuote(this.options.extension),
    ].join(' ');
    const result = this.tmux(['new-session', '-d', '-s', tmuxSession, '-x', '120', '-y', '40',
      '-c', this.options.cwd, command], 10000);
    if (result.status !== 0) {
      this.fail(`Pi tmux launch failed: ${(result.stderr || result.stdout).trim().slice(0, 500)}`, now);
      return;
    }
    const pid = this.tmuxServerPid();
    const info = pid ? proc(pid) : undefined;
    if (!pid || !info || !info.cmdline.includes(this.tmuxSocket)) {
      this.fail(this.launchExitReason(), now);
      this.recycleExisting();
      return;
    }
    this.generation = generation;
    this.serverPid = pid;
    this.serverStart = info.start;
    this.piPid = undefined;
    this.piStart = undefined;
    this.startedAt = now;
    this.starts++;
    this.lastError = undefined;
    this.lastShutdown = undefined;
    this.offered = undefined;
    this.connection = undefined;
    const owner: OwnerFile = {
      version: 1, generation, sessionFile: this.info.path, sessionId: this.info.id, cwd: this.options.cwd,
      bin: this.options.bin, extension: this.options.extension, agentDir: this.options.agentDir,
      socketPath: this.socketPath, tmuxSocket: this.tmuxSocket, configFile: this.configFile,
      serverPid: pid, serverStart: info.start, startedAt: now,
    };
    writeJson(this.ownerFile, owner, true);
  }

  private launchExitReason(): string {
    const probe = spawnSync('flock', ['-n', '-E', '75', this.writerLock, 'true'], { timeout: 1000 });
    if (probe.status === 75) return 'Pi launch failed: session writer lock is still held';
    if (this.starts > 0) return 'Pi tmux server exited before the extension handshake';
    return 'Pi tmux server did not expose its owned process identity';
  }

  private fail(message: string, now: number): void {
    this.lastError = message;
    this.failures++;
    this.retryAt = now + Math.min(10000, 250 * 2 ** Math.min(this.failures, 5));
    rmSync(this.ownerFile, { force: true });
    this.generation = undefined;
    this.serverPid = undefined;
    this.serverStart = undefined;
    this.piPid = undefined;
    this.piStart = undefined;
  }

  private handleExit(reason: string, now: number): void {
    const previousPid = this.piPid;
    this.lastExit = { at: now, reason };
    this.lastError = `Pi host exited: ${reason}`;
    for (const pending of this.modelRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Pi host disconnected'));
    }
    this.modelRequests.clear();
    if (this.connection) {
      try { this.connection.socket.destroy(); } catch { /* Closed. */ }
      this.connection = undefined;
    }
    this.recycleExisting();
    this.generation = undefined;
    this.offered = undefined;
    this.adoption = undefined;
    this.failures = now - this.startedAt > 5000 ? 1 : this.failures + 1;
    this.retryAt = now + Math.min(10000, 250 * 2 ** Math.min(this.failures, 5));
    if (this.stopping) return;
    if (previousPid) this.recoveryCount++;
  }

  report(now = Date.now()): PiReport | null {
    if (!this.generation) return null;
    const connection = this.connection;
    const fresh = !!connection && now - connection.lastSeen < piLeaseMs;
    let error = connection?.error;
    if (!error && connection && !fresh) error = 'PI_HEARTBEAT_TIMEOUT';
    if (!error && !connection && this.startedAt) error = 'PI_DISCONNECTED';
    if (connection && connection.hello.presentation !== 1) error = 'PI_INBOX_BRIDGE_UPDATE_REQUIRED';
    const ready = !!connection && fresh && !error && connection.toolsReady && connection.hello.protocol === piProtocolVersion &&
      connection.hello.hostGeneration === this.generation && connection.hello.sessionId === this.info.id;
    return {
      generation: this.generation,
      bridgeVersion: connection?.hello.bridgeVersion,
      extensionGeneration: connection?.generation,
      connectionId: connection?.connectionId,
      sessionId: this.info.id,
      sessionFile: this.info.path,
      time: connection?.lastSeen ?? now,
      ready,
      busy: !!connection && !connection.idle,
      idle: !!connection && connection.idle,
      toolsReady: connection?.toolsReady === true,
      toolsTransport: 'native',
      tools: connection?.tools ?? [],
      mcp: connection?.toolsReady ? 'connected' : 'disconnected',
      model: connection ? { next: connection.model, lastUsed: connection.lastUsed ?? null, pending: connection.pendingModel ?? null } : undefined,
      modelRecovery: connection?.modelRecovery ? { protocol: 1, revision: 'pi' } : undefined,
      modelControl: connection?.modelControl,
      pid: this.piPid ?? null,
      tmuxPid: this.serverPid ?? null,
      capabilities: connection?.capabilities,
      ...(connection && fresh && connection.capabilities?.progress === 1 && connection.progress ?
        { progress: connection.progress } : {}),
      progressStatus: !connection ? 'disconnected' : !fresh ? 'stale' :
        connection.capabilities?.progress !== 1 ? 'unsupported' : connection.progress ? 'available' : 'missing',
      error,
      promptActive: connection?.promptActive,
      leafId: connection?.leafId,
      shutdown: this.lastShutdown,
      heartbeatAgeMs: connection ? now - connection.lastSeen : undefined,
    };
  }

  status() {
    const report = this.report();
    return {
      launch: this.launchSettings(),
      host: { kind: 'pi', sessionId: this.info.id, sessionFile: this.info.path, cwd: this.options.cwd },
      pid: this.piPid ?? null,
      tmuxPid: this.serverPid ?? null,
      generation: this.generation ?? null,
      extensionGeneration: this.connection?.generation ?? null,
      socketPath: this.socketPath,
      tmuxSocket: this.tmuxSocket,
      ready: report?.ready === true,
      report,
      bridge: { path: this.options.extension, protocol: piProtocolVersion, version: report?.bridgeVersion },
      prompt: readOptional(join(this.dir, 'pi-prompt-status.json')),
      lastExit: this.lastExit,
      lastViolation: this.lastViolation ?? null,
      recovery: { count: this.recoveryCount, active: !!this.adoption || this.restoring, error: this.recoveryError },
    };
  }

  offer(batch: Batch): void {
    if (this.connection?.hello.presentation !== 1) return;
    const key = batchKey(batch);
    if (this.offered?.key === key && this.offered.connectionId === this.connection.connectionId) return;
    this.writeLine(this.connection.socket, { type: 'offer', batch: inboxDelivery(batch) });
    this.offered = { key, connectionId: this.connection.connectionId };
  }

  clearOffer(): void {
    this.offered = undefined;
  }

  cancel(): { requested: true } {
    const connection = this.connection;
    if (!connection) throw new Error('Pi session is not ready');
    this.writeLine(connection.socket, { type: 'cancel', id: randomUUID() });
    return { requested: true };
  }

  conditionalCancel(request: ConditionalCancelRequest): { sent: true } {
    const connection = this.connection;
    if (!connection || !this.report()?.ready) throw new Error('Pi session is not ready');
    if (connection.capabilities?.cancel !== 'conditional' || connection.capabilities?.progress !== 1) {
      throw new Error('The active Pi bridge does not support conditional cancellation');
    }
    this.writeLine(connection.socket, { type: 'conditional-cancel', request });
    return { sent: true };
  }

  readCancelResult(requestId: string): PiCancelResult | undefined {
    return this.cancelResults.get(requestId);
  }

  clearCancelResult(requestId: string): void {
    this.cancelResults.delete(requestId);
  }

  async modelCommand(request: Record<string, unknown>): Promise<unknown> {
    const connection = this.connection;
    if (!connection || !this.report()?.ready) throw new Error('The bound Pi session is not ready');
    if (!connection.modelControl) throw new Error('The active Pi bridge does not support model control');
    const id = randomUUID();
    return await new Promise<unknown>((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.modelRequests.delete(id);
        reject(new Error('Pi model control did not confirm the result; read the current selection before retrying'));
      }, 9000);
      timer.unref?.();
      this.modelRequests.set(id, { resolve: resolvePromise, reject, timer });
      this.writeLine(connection.socket, { type: 'request', id, action: 'model', value: request });
    });
  }

  async reloadSelection(): Promise<void> {
    const extension = readOptional<{ path: string }>(join(this.dir, 'pi-extension.json'))?.path ?? this.originalExtension;
    const bin = readOptional<{ bin: string }>(join(this.dir, 'pi-host.json'))?.bin ?? this.originalBin;
    if (!statSync(extension).isFile()) throw new Error('Pi extension is unavailable');
    await this.restart(which(bin, cleanEnv()), extension);
  }

  async restart(bin = this.options.bin, extension = this.options.extension): Promise<void> {
    if (this.stopping) throw new Error('Pi host is stopping');
    // A managed launcher may point to a different release since the last start.
    checkPiVersion(bin, cleanEnv());
    this.options.bin = bin;
    this.options.extension = extension;
    const previousPid = this.piPid;
    const previousStart = this.piStart;
    this.restoring = true;
    try {
      const previous = this.generation;
      this.recycleExisting();
      // Give the outgoing process time to exit. The kernel lock remains authoritative.
      for (let i = 0; i < 10 && previousPid && alive(previousPid, previousStart); i++) await delay(25);
      if (this.stopping) throw new Error('Pi host is stopping');
      this.generation = undefined;
      this.connection = undefined;
      this.offered = undefined;
      this.retryAt = 0;
      this.start(Date.now());
      const deadline = Date.now() + startupMs;
      while (Date.now() < deadline) {
        const report = this.report();
        if (report?.ready && report.generation !== previous) return;
        if (this.lastError && !this.generation) throw new Error(this.lastError);
        if (!this.serverPid || !alive(this.serverPid, this.serverStart) ||
            (this.piPid && !alive(this.piPid, this.piStart))) {
          const message = this.launchExitReason();
          this.handleExit(message, Date.now());
          throw new Error(message);
        }
        await delay(100);
      }
      throw new Error('The restarted Pi host did not restore the session and extension');
    } finally {
      this.restoring = false;
    }
  }

  async shutdownGracefully(): Promise<void> {
    const connection = this.connection;
    if (connection) {
      this.writeLine(connection.socket, { type: 'shutdown', id: randomUUID() });
    }
  }

  private accept(socket: Socket): void {
    let connection: Connection | undefined;
    let buffer = '';
    const reject = (message: string) => {
      try { this.writeLine(socket, { type: 'rejected', error: message }); } catch { /* Closing. */ }
      socket.destroy();
    };
    socket.on('error', () => undefined);
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      if (buffer.length > 4 * 1024 * 1024) { reject('Pi IPC message is too large'); return; }
      for (;;) {
        const nl = buffer.indexOf('\n');
        if (nl < 0) break;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        let message: Record<string, unknown>;
        try { message = JSON.parse(line) as Record<string, unknown>; }
        catch { reject('Invalid Pi IPC JSON'); return; }
        if (!connection) {
          if (message.type !== 'hello') { reject('Expected a Pi bridge hello'); return; }
          try { connection = this.handleHello(socket, message as unknown as PiHello); }
          catch (error) { reject(describe(error)); return; }
        } else {
          this.handleMessage(connection, message);
        }
      }
    });
    socket.on('close', () => {
      if (connection && this.connection === connection) this.connection = undefined;
    });
  }

  private handleHello(socket: Socket, hello: PiHello): Connection {
    if (!hello || hello.type !== 'hello' || hello.protocol !== piProtocolVersion) throw new Error('Unsupported Pi bridge protocol');
    if (!this.generation || hello.hostGeneration !== this.generation) throw new Error('Stale Pi host generation');
    if (hello.sessionId !== this.info.id || hello.sessionFile !== this.info.path || hello.cwd !== this.options.cwd) {
      throw new Error('Pi extension session does not match the bound session');
    }
    if (!Number.isSafeInteger(hello.pid) || hello.pid <= 1) throw new Error('Pi extension did not report a valid PID');
    const info = proc(hello.pid);
    if (!info) throw new Error('Pi extension PID is not running');
    const owned = (this.serverPid && descendantOf(hello.pid, this.serverPid)) ||
      info.cmdline.includes(this.info.path) || info.cmdline.includes(this.options.extension);
    if (!owned) throw new Error('Pi extension PID does not belong to the bound Pi process');
    if (this.piPid && (this.piPid !== hello.pid || this.piStart !== info.start)) {
      // A restarted Pi process in the same tmux server is only accepted after the old one exits.
      if (alive(this.piPid, this.piStart)) throw new Error('Another Pi process is still writing the bound session');
    }
    const model = hello.model ? {
      provider: String(hello.model.provider), model: String(hello.model.model),
      ...(hello.model.reasoningEffort ? { reasoningEffort: String(hello.model.reasoningEffort) } : {}),
    } : null;
    const extensionGeneration = String(hello.generation);
    const capabilities = sanitizeCapabilities(hello.capabilities);
    const progress = sanitizeProgressSnapshot(hello.progress,
      { hostGeneration: this.generation, generation: extensionGeneration });
    const connection: Connection = {
      socket, connectionId: String(hello.connectionId), generation: extensionGeneration, pid: hello.pid,
      start: info.start, hello, lastSeen: Date.now(), idle: hello.idle === true, busy: hello.busy === true,
      promptActive: hello.promptActive === true, toolsReady: hello.toolsReady === true,
      tools: Array.isArray(hello.tools) ? hello.tools.filter(name => typeof name === 'string').slice(0, 200) : [],
      model, modelControl: hello.modelControl === true, leafId: typeof hello.leafId === 'string' ? hello.leafId : null,
      error: typeof hello.error === 'string' ? hello.error.slice(0, 300) : undefined, buffer: '',
      ...(capabilities ? { capabilities } : {}),
      ...(progress ? { progress, progressAt: Date.now() } : {}),
    };
    if (!connection.connectionId || !connection.generation) throw new Error('Pi extension handshake is incomplete');
    const previous = this.connection;
    this.connection = connection;
    this.piPid = hello.pid;
    this.piStart = info.start;
    this.adoption = undefined;
    this.failures = 0;
    this.lastError = undefined;
    this.offered = undefined;
    if (previous && previous !== connection) {
      try { previous.socket.destroy(); } catch { /* Already closed. */ }
    }
    this.writeLine(socket, {
      type: 'welcome', protocol: piProtocolVersion, instance: this.dir, hostGeneration: this.generation,
      sessionId: this.info.id, sessionFile: this.info.path,
    });
    this.persistOwnerPi();
    return connection;
  }

  private persistOwnerPi(): void {
    const owner = readOptional<OwnerFile>(this.ownerFile);
    if (!owner || owner.generation !== this.generation) return;
    owner.piPid = this.piPid;
    owner.piStart = this.piStart;
    writeJson(this.ownerFile, owner, true);
  }

  private handleMessage(connection: Connection, message: Record<string, unknown>): void {
    if (this.connection !== connection) return;
    if (typeof message.generation === 'string' && message.generation !== connection.generation) return;
    if (typeof message.hostGeneration === 'string' && this.generation && message.hostGeneration !== this.generation) return;
    if (typeof message.connectionId === 'string' && message.connectionId !== connection.connectionId) return;
    connection.lastSeen = Date.now();
    if (message.type === 'heartbeat') {
      connection.idle = message.idle === true;
      connection.busy = message.busy === true;
      connection.promptActive = message.promptActive === true;
      connection.toolsReady = message.toolsReady === true;
      if (Array.isArray(message.tools)) connection.tools = message.tools.filter(name => typeof name === 'string').slice(0, 200);
      connection.model = message.model && typeof message.model === 'object' ? {
        provider: String((message.model as Record<string, unknown>).provider ?? ''),
        model: String((message.model as Record<string, unknown>).model ?? ''),
        ...((message.model as Record<string, unknown>).reasoningEffort ?
          { reasoningEffort: String((message.model as Record<string, unknown>).reasoningEffort) } : {}),
      } : null;
      connection.leafId = typeof message.leafId === 'string' ? message.leafId : null;
      connection.error = typeof message.error === 'string' ? message.error.slice(0, 300) : undefined;
      if (message.modelRecovery === 1) {
        connection.modelRecovery = true;
        connection.pendingModel = message.pendingModel as PiModelSelection | null;
        connection.lastUsed = message.lastUsed as PiModelSelection | null;
      }
      if (typeof message.modelControl === 'boolean') connection.modelControl = message.modelControl;
      if (Object.hasOwn(message, 'capabilities')) connection.capabilities = sanitizeCapabilities(message.capabilities);
      if (Object.hasOwn(message, 'progress')) {
        connection.progress = this.generation ? sanitizeProgressSnapshot(message.progress,
          { hostGeneration: this.generation, generation: connection.generation }) : undefined;
        connection.progressAt = Date.now();
      }
      return;
    }
    if (message.type === 'event') {
      const event = message.event;
      if (event === 'shutdown') {
        this.lastShutdown = { reason: String(message.reason ?? 'unknown').slice(0, 80), at: Date.now() };
      } else if (event === 'violation') {
        this.lastViolation = { code: String(message.code ?? 'VIOLATION').slice(0, 80),
          message: String(message.message ?? '').slice(0, 300), at: Date.now() };
      } else if (event === 'model') {
        if (message.model && typeof message.model === 'object') {
          connection.model = {
            provider: String((message.model as Record<string, unknown>).provider ?? ''),
            model: String((message.model as Record<string, unknown>).model ?? ''),
            ...((message.model as Record<string, unknown>).reasoningEffort ?
              { reasoningEffort: String((message.model as Record<string, unknown>).reasoningEffort) } : {}),
          };
        }
      } else if (event === 'status') {
        if (typeof message.idle === 'boolean') connection.idle = message.idle;
        if (typeof message.busy === 'boolean') connection.busy = message.busy;
        if (typeof message.toolsReady === 'boolean') connection.toolsReady = message.toolsReady;
        connection.error = typeof message.error === 'string' ? message.error.slice(0, 300) : undefined;
      } else if (event === 'cancel-result') {
        const id = typeof message.requestId === 'string' ? message.requestId : '';
        if (id) {
          const result: PiCancelResult = {
            id, accepted: message.accepted === true, at: Date.now(),
            ...(typeof message.reason === 'string' ? { reason: message.reason.slice(0, 120) } : {}),
            ...(typeof message.batchId === 'string' ? { batchId: message.batchId } : {}),
            ...(typeof message.recovery === 'number' ? { recovery: message.recovery } : {}),
            ...(typeof message.progressSeq === 'number' ? { progressSeq: message.progressSeq } : {}),
          };
          this.cancelResults.set(id, result);
          if (this.cancelResults.size > 100) this.cancelResults.delete(this.cancelResults.keys().next().value!);
        }
      }
      return;
    }
    if (message.type === 'terminal') {
      // The durable evidence lives in the session and pi-evidence; wake the loop.
      return;
    }
    if (message.type === 'response') {
      const id = typeof message.id === 'string' ? message.id : '';
      const pending = this.modelRequests.get(id);
      if (!pending) return;
      this.modelRequests.delete(id);
      clearTimeout(pending.timer);
      if (message.ok) pending.resolve(message.value);
      else pending.reject(new Error(typeof message.error === 'string' ? message.error : 'Pi control request failed'));
      return;
    }
    if (message.type === 'injecting' || message.type === 'delivered' || message.type === 'settled') return;
  }

  private writeLine(socket: Socket, value: unknown): void {
    if (socket.destroyed) return;
    socket.write(JSON.stringify(value) + '\n');
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopping = true;
    for (const pending of this.modelRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Pi host stopped'));
    }
    this.modelRequests.clear();
    if (this.connection) {
      try { this.writeLine(this.connection.socket, { type: 'shutdown', id: randomUUID() }); } catch { /* Closed. */ }
    }
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && this.serverPid && alive(this.serverPid, this.serverStart)) {
      await delay(50);
    }
    if (this.serverPid && alive(this.serverPid, this.serverStart)) {
      const pid = this.serverPid;
      const start = this.serverStart;
      if (proc(pid)?.cmdline.includes(this.tmuxSocket)) this.tmux(['kill-server'], 3000);
      if (alive(pid, start)) {
        try { process.kill(pid, 'SIGTERM'); } catch { /* Gone. */ }
        for (let i = 0; i < 20 && alive(pid, start); i++) await delay(50);
      }
      if (alive(pid, start)) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* Gone. */ }
      }
    }
    if (this.piPid && alive(this.piPid, this.piStart)) {
      try { process.kill(this.piPid, 'SIGTERM'); } catch { /* Gone. */ }
      for (let i = 0; i < 20 && alive(this.piPid, this.piStart); i++) await delay(50);
      if (alive(this.piPid, this.piStart)) {
        try { process.kill(this.piPid, 'SIGKILL'); } catch { /* Gone. */ }
      }
    }
    if (this.connection) {
      try { this.connection.socket.destroy(); } catch { /* Closed. */ }
      this.connection = undefined;
    }
    this.piPid = undefined;
    this.piStart = undefined;
    this.serverPid = undefined;
    this.serverStart = undefined;
    this.offered = undefined;
    await new Promise<void>(resolvePromise => {
      try {
        this.server.close(() => resolvePromise());
        this.server.unref?.();
        setTimeout(resolvePromise, 1000).unref?.();
      } catch { resolvePromise(); }
    });
    rmSync(this.socketPath, { force: true });
    rmSync(this.tmuxSocket, { force: true });
    rmSync(this.ownerFile, { force: true });
    this.stopped = true;
    try { this.releaseLock(); } catch { /* Already released. */ }
  }

  // Kept for callers that need the runtime directory path.
  get directory(): string { return this.dir; }
  get toolIndex(): string { return this.entry; }
}

export type PiOperationState = 'QUEUED' | 'DRAINING' | 'RESTARTING' | 'SUCCEEDED' | 'FAILED';

export interface PiOperationReceipt {
  id: string;
  action: 'restart';
  state: PiOperationState;
  createdAt: number;
  finishedAt?: number;
  previousGeneration: string;
  generation?: string;
  sessionId: string;
  error?: string;
}

function piOperationPath(dir: string, id: string): string {
  if (!operationIdPattern.test(id)) throw new Error('Invalid Pi operation ID');
  return join(dir, 'pi-operations', id + '.json');
}

export function readPiOperation(dir: string, id: string): PiOperationReceipt | undefined {
  if (!operationIdPattern.test(id)) return;
  return readOptional<PiOperationReceipt>(piOperationPath(dir, id));
}

export class PiOperations {
  private pending?: Promise<void>;
  private readonly stopSignal = new AbortController();

  constructor(private readonly dir: string, private readonly pi: PiRuntime,
    private readonly canRestart: (id: string) => boolean) {}

  private get activePath() { return join(this.dir, 'pi-operations', 'active.json'); }

  recoverInterrupted(): void {
    const active = readOptional<{ id: string }>(this.activePath);
    if (!active) return;
    const receipt = readOptional<PiOperationReceipt>(piOperationPath(this.dir, active.id));
    if (receipt && !['SUCCEEDED', 'FAILED'].includes(receipt.state)) {
      writeJson(piOperationPath(this.dir, receipt.id), {
        ...receipt, state: 'FAILED', finishedAt: Date.now(), error: 'The BotMosire supervisor was interrupted',
      }, true);
    }
    rmSync(this.activePath, { force: true });
  }

  active(): string | undefined {
    return readOptional<{ id: string }>(this.activePath)?.id;
  }

  enqueue(requestId?: string): PiOperationReceipt {
    const id = requestId ?? randomUUID();
    const path = piOperationPath(this.dir, id);
    const existing = readOptional<PiOperationReceipt>(path);
    if (existing) {
      if (existing.action !== 'restart') throw new Error('Pi operation ID already used for another request');
      return existing;
    }
    if (this.pending) throw new Error('Another Pi operation is in progress');
    const report = this.pi.report();
    if (!report?.ready) throw new Error('The bound Pi session is not ready');
    privateDirectory(join(this.dir, 'pi-operations'));
    const receipt: PiOperationReceipt = {
      id, action: 'restart', state: 'QUEUED', createdAt: Date.now(),
      previousGeneration: report.generation, sessionId: report.sessionId,
    };
    writeJson(path, receipt, true);
    writeJson(this.activePath, { id }, true);
    this.pending = Promise.resolve().then(() => this.execute(receipt)).finally(() => {
      rmSync(this.activePath, { force: true });
      this.pending = undefined;
    });
    void this.pending.catch(error => console.error('Pi operation could not persist its result:', error));
    return receipt;
  }

  private async execute(initial: PiOperationReceipt): Promise<void> {
    const signal = this.stopSignal.signal;
    const receipt = { ...initial };
    const stage = (state: PiOperationState) => {
      receipt.state = state;
      writeJson(piOperationPath(this.dir, receipt.id), receipt, true);
    };
    const deadline = Date.now() + 150000;
    try {
      stage('DRAINING');
      while (Date.now() < deadline) {
        if (signal.aborted) throw new Error('Pi operation cancelled by supervisor shutdown');
        if (this.canRestart(receipt.id)) break;
        await delay(100);
      }
      if (!this.canRestart(receipt.id)) throw new Error('The bound Pi session did not drain');
      stage('RESTARTING');
      await this.pi.restart();
      const report = this.pi.report();
      if (!report?.ready || report.generation === receipt.previousGeneration) {
        throw new Error('The restarted Pi host did not restore the session and tools');
      }
      receipt.generation = report.generation;
      receipt.finishedAt = Date.now();
      stage('SUCCEEDED');
    } catch (error) {
      receipt.finishedAt = Date.now();
      receipt.error = error instanceof Error ? error.message : String(error);
      try { stage('FAILED'); } catch { /* Best effort. */ }
    }
  }

  async shutdown(): Promise<void> {
    this.stopSignal.abort();
    await this.pending?.catch(() => undefined);
  }
}

