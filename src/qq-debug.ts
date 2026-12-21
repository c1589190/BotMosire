import { checkId } from './qq-outbound.js';
import { configKeys, configObject, readConfig } from './runtime-config.js';
import type { QqMessage } from './onebot.js';
import type { DshReport } from './dsh.js';
import type { PiReport } from './pi.js';
import type { ModelIncident } from './model-recovery.js';
import type { MetricsSample } from './runtime-metrics.js';
import type { ResponsivenessStatus } from './responsiveness.js';

type TrustedUser = string | { account: string; user: string };
export interface DebugSettings { trustedUsers: TrustedUser[] }

export function debugSettings(value: unknown): DebugSettings {
  const input = configObject(value);
  configKeys(input, ['trustedUsers']);
  if (!Array.isArray(input.trustedUsers) || input.trustedUsers.length > 128) throw new Error('Expected a list of trusted QQ users');
  const users = input.trustedUsers.map(value => {
    if (typeof value === 'string') return checkId(value);
    const target = configObject(value);
    configKeys(target, ['account', 'user']);
    return { account: checkId(target.account), user: checkId(target.user) };
  });
  return { trustedUsers: [...new Map(users.map(user => [JSON.stringify(user), user])).values()] };
}

export function trustedDebug(settings: DebugSettings | null | undefined, account: string, user: string) {
  return settings?.trustedUsers.some(entry => typeof entry === 'string' ? entry === user :
    entry.account === account && entry.user === user) ?? false;
}

export function sourceDebugAllowed(dir: string, account: string, user: string) {
  try { return trustedDebug(readConfig<DebugSettings | null>(dir, 'debug')?.settings, account, user); }
  catch { return false; }
}

export function isQqDebug(qq: QqMessage): boolean {
  return qq.kind === 'private' && qq.sender === qq.peer && qq.sender !== qq.account &&
    qq.segments.length === 1 && qq.segments[0].type === 'text' &&
    typeof qq.segments[0].data.text === 'string' && qq.segments[0].data.text.trim() === '/debug';
}

interface DebugSnapshot {
  version: string;
  uptimeSeconds: number;
  dsh?: { pid: number | null; report: DshReport | null };
  pi?: { pid: number | null; report: PiReport | null };
  sourceReady: boolean;
  queued?: number;
  paused: boolean;
  metrics: MetricsSample | null;
  modelIncident?: ModelIncident;
  responsiveness?: ResponsivenessStatus | null;
}

export function renderQqDebug(snapshot: DebugSnapshot) {
  const piMode = snapshot.pi !== undefined;
  const report = piMode ? snapshot.pi?.report : snapshot.dsh?.report;
  const host = piMode ? (snapshot.pi === undefined ? '未配置' : snapshot.pi.pid === null ? '已停机' :
    !report ? '桥接未就绪或失联' : !report.ready ? '未就绪' : report.busy ? '忙碌' : '空闲') :
    (snapshot.dsh === undefined ? '未配置' : snapshot.dsh.pid === null ? '已停机' :
      !report ? '桥接未就绪或失联' : !report.ready ? '未就绪' : report.busy ? '忙碌' : '空闲');
  const metrics = snapshot.metrics;
  const lines = [
    `BotMosire v${snapshot.version} · 已运行 ${Math.floor(snapshot.uptimeSeconds / 60)} 分钟`,
    `${piMode ? 'Pi' : 'DSH'} ${host}${report?.model?.next?.model ? ' · ' + report.model.next.model : ''}`,
    `OneBot ${snapshot.sourceReady ? '在线' : '离线'} · Inbox 待办 ${snapshot.queued ?? '未知'}${snapshot.paused ? ' · 投递暂停' : ''}`,
  ];
  const responsiveness = snapshot.responsiveness;
  if (responsiveness) {
    const waiting = responsiveness.inbox.oldestReadyAgeMs === null ? '无' :
      Math.round(responsiveness.inbox.oldestReadyAgeMs / 1000) + ' 秒';
    lines.push(`Inbox 队列 · 即时就绪 ${responsiveness.inbox.immediateReadyCount} · 最老等待 ${waiting} · 低优先级积压 ${responsiveness.inbox.lowQueued}`);
    const agent = responsiveness.agent;
    if (agent.status === 'available') {
      const silence = agent.silenceMs == null ? '未知' : Math.round(agent.silenceMs / 1000) + ' 秒';
      const tools = agent.activeTools ? ` · 工具 ${agent.activeTools}` : '';
      lines.push(`当前阶段 · ${agent.phase ?? '未知'}${tools} · 静默 ${silence} · 进展序号 ${agent.progressSeq ?? '未知'}`);
    } else {
      lines.push(`当前阶段 · 未知${agent.reason ? '（' + agent.reason + '）' : ''}`);
    }
    if (responsiveness.recovery) {
      lines.push(`待恢复 · 批次 ${responsiveness.recovery.batchId} · ${responsiveness.recovery.hint}`);
    } else if (responsiveness.alert.level !== 'none') {
      const labels: Record<string, string> = { warn: '告警', 'cancel-requested': '已请求条件取消',
        'cancel-rejected': '条件取消失败', 'pending-recovery': '等待终态' };
      lines.push(`停滞提示 · ${labels[responsiveness.alert.level] ?? responsiveness.alert.level}` +
        (responsiveness.alert.reason ? ' · ' + responsiveness.alert.reason : ''));
    }
    const recent = responsiveness.recentBatches.at(-1);
    if (recent) {
      const ms = (value: number | null) => value === null ? '无' : Math.round(value) + ' ms';
      const toolText = recent.tools.length ? ' · 工具 ' + recent.tools.map(tool =>
        `${tool.name} ${tool.calls}次 ${Math.round(tool.totalMs)}ms`).join(', ') : '';
      lines.push(`最近批次 · ${recent.kind} · 排队 ${ms(recent.queuedMs)} · 回合 ${ms(recent.turnMs)} · ` +
        `最大静默 ${ms(recent.maxSilenceMs)} · 首发 ${ms(recent.firstSendMs)} · 结算 ${recent.outcome}${toolText}`);
    }
  }
  if (snapshot.modelIncident) {
    const { failure, phase } = snapshot.modelIncident;
    const states = { stopping: '正在终止失败请求', switching: '正在回退模型', paused: '自动投递暂停', recovered: '已恢复' };
    const causes = { authentication: '鉴权', history: '会话兼容性', 'rate-limit': '限流',
      transient: '上游或网络', content: '内容拒绝', other: '其他' };
    lines.push(`模型恢复 · ${states[phase]} · ${causes[failure.kind]}${failure.status ? ' HTTP ' + failure.status : ''}`);
  }
  if (metrics) {
    const age = Math.max(0, Math.round((Date.now() - metrics.at) / 1000));
    const labels: Record<string, string> = { supervisor: 'BM', inbox: 'Inbox', source: '来源', agent: 'Agent 进程树' };
    lines.push(`资源采样 ${age} 秒前${age > 15 ? ' · 已过期' : ''}`);
    for (const [role, data] of Object.entries(metrics.processes)) {
      if (data.pid === null) continue;
      const cpu = data.cpuPercent === null ? '未知' : data.cpuPercent + '%';
      const memory = data.rssBytes === null ? '未知' : Math.round(data.rssBytes / 1048576) + ' MiB';
      lines.push(`${labels[role] ?? role} · CPU ${cpu} · RSS ${memory} · 重启 ${data.restarts}`);
    }
    const { ingest, queue, turn, onebotWrite } = metrics.timings;
    const timings = [['落盘', ingest], ['排队', queue], ['Agent 回合', turn], ['QQ 写入', onebotWrite]] as const;
    const averages = timings.flatMap(([name, metric]) => metric ? [name + ' ' + metric.meanMs + ' ms'] : []);
    if (averages.length) lines.push('最近采样均值 · ' + averages.join(' · '));
  } else lines.push('资源等待首轮采样');
  return lines.join('\n');
}
