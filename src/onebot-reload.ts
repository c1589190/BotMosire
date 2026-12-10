import { setTimeout as delay } from 'node:timers/promises';
import { OneBot, parseOneBotAccounts, type OneBotConfig } from './onebot.js';
import { configKeys, configObject, type ConfigObject } from './runtime-config.js';
import type { SourceEvent } from './inbox.js';

export function patchOneBot(current: OneBotConfig[], patch: ConfigObject): OneBotConfig[] {
  configKeys(patch, ['accounts']);
  const updates = patch.accounts;
  if (!Array.isArray(updates) || updates.length > 8) throw new Error('Expected a list of up to eight OneBot accounts');
  const accounts = updates.map(value => {
    const input = configObject(value);
    configKeys(input, ['account', 'url', 'token', 'peers', 'readOnly', 'settleMs']);
    const previous = updates.length === 1 && current.length === 1 ? current[0] :
      current.find(config => config.account && config.account === input.account);
    const next: ConfigObject = { ...previous, ...input };
    for (const key of ['account', 'token', 'peers']) if (next[key] === null) delete next[key];
    return next;
  });
  // The launch format also allows a single connection without an expected account.
  return accounts.length === 1 ? parseOneBotAccounts(accounts[0]) : parseOneBotAccounts({ accounts }, true);
}

export function describeOneBot(accounts: OneBotConfig[]) {
  return { accounts: accounts.map(({ url, token, ...policy }) => ({
    ...policy, endpoint: new URL(url).origin, tokenConfigured: !!token,
  })) };
}

export class OneBotReload {
  active: OneBot[];
  private retired: OneBot[] = [];
  private offered: { source: OneBot; events: SourceEvent[] }[] = [];
  private pending?: { plan: { source: OneBot; config: OneBotConfig }[]; created: OneBot[] };

  constructor(configs: OneBotConfig[], private readonly debugAllowed?: (account: string, user: string) => boolean) {
    this.active = configs.map(config => new OneBot(config, this.debugAllowed));
  }

  async prepare(configs: OneBotConfig[]): Promise<void> {
    if (this.pending) throw new Error('OneBot configuration is already being applied');
    const created: OneBot[] = [];
    const plan: { source: OneBot; config: OneBotConfig }[] = [];
    this.pending = { plan, created };
    try {
      for (const config of configs) {
        const retained = this.active.find(source => source.matchesConnection(config));
        const source = retained ?? new OneBot(config, this.debugAllowed);
        if (!retained) created.push(source);
        plan.push({ source, config });
      }
      const deadline = Date.now() + 6500;
      while (created.some(source => !source.status().ready)) {
        if (Date.now() >= deadline || created.some(source => source.status().fault === 'ONEBOT_ACCOUNT_UNVERIFIED')) {
          throw new Error('A candidate OneBot connection could not verify its login');
        }
        await delay(50);
      }
    } catch (error) {
      this.discard();
      throw error;
    }
  }

  commit(): void {
    if (!this.pending) throw new Error('No staged OneBot configuration');
    const next = this.pending.plan.map(({ source, config }) => {
      source.setPolicy(config);
      return source;
    });
    for (const source of this.active) {
      if (next.includes(source)) continue;
      source.stop();
      if (source.status().buffered) this.retired.push(source);
    }
    this.active = next;
    this.pending = undefined;
  }

  discard(): void {
    for (const source of this.pending?.created ?? []) source.stop();
    this.pending = undefined;
  }

  buffered(): number {
    return [...this.active, ...this.retired].reduce((count, source) => count + source.status().buffered, 0);
  }

  events(): SourceEvent[] {
    this.offered = [...this.retired, ...this.active].map(source => ({ source, events: source.events() }));
    return this.offered.flatMap(item => item.events);
  }

  confirm(count: unknown): void {
    const total = this.offered.reduce((sum, item) => sum + item.events.length, 0);
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > total) throw new Error('OneBot event batch mismatch');
    let remaining = count;
    for (const item of this.offered) {
      const accepted = Math.min(item.events.length, remaining);
      item.source.confirm(accepted);
      remaining -= accepted;
    }
    this.offered = [];
    this.retired = this.retired.filter(source => source.status().buffered > 0);
  }

  stop(): void {
    this.discard();
    for (const source of this.active) source.stop();
  }
}
