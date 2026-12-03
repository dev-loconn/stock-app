import { fork, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { shell } from 'electron';
import { normalizeSymbol, SESSION_LABEL, type Preferences, type StockRow, type StockState, type WatchItem } from '../shared/stock';
import { longbridgeSymbol, supportsLongbridgeSymbol, tokenPath, type WorkerReply, type WorkerRequest } from './longbridge-protocol';

export class LongbridgeQuotes {
  private child?: ChildProcess;
  private connection: StockState['connection'] = 'disconnected';
  private message = '请登录长桥';
  private interactive = false;
  private retry?: NodeJS.Timeout;
  private timeout?: NodeJS.Timeout;
  private notify?: NodeJS.Timeout;
  private rows = new Map<string, StockRow>();
  private subscribed = new Set<string>();
  private sequence = 0;
  private pending = new Map<number, (item?: WatchItem, error?: string) => void>();
  constructor(private preferences: Preferences, private publish: () => void) { this.configure(preferences, '', false); }

  state(keySaved: boolean): StockState {
    return { connection: this.connection, preferences: this.preferences, message: this.message, keySaved, keyInSession: false,
      longbridge: this.interactive ? 'authorizing' : existsSync(tokenPath) ? 'authorized' : 'signedOut',
      updatedAt: Date.now(), rows: this.preferences.watchlist.map(item => ({ ...this.rows.get(item.symbol)!, ...item })) };
  }
  configure(preferences: Preferences, _key: string, connect = true) {
    const before = [...this.rows.keys()].sort().join();
    this.preferences = preferences;
    this.rows = new Map(preferences.watchlist.map(item => [item.symbol, this.rows.get(item.symbol) || {
      ...item, permission: 'unknown', timeliness: 'unknown', status: supportsLongbridgeSymbol(item.symbol) ? '等待行情' : '长桥连接当前支持港股、美股和沪深 A 股',
      marketLabel: '时段未知', pushCount: 0 }]));
    if (connect && (!this.child || before !== [...this.rows.keys()].sort().join())) this.reconnect();
  }
  stop() {
    const child = this.child; this.child = undefined; child?.kill();
    clearTimeout(this.timeout); clearTimeout(this.retry); clearTimeout(this.notify); this.notify = undefined;
    for (const callback of this.pending.values()) callback(undefined, '连接已切换');
    this.pending.clear(); this.subscribed.clear(); this.interactive = false; this.connection = 'disconnected';
  }
  suspend() { this.stop(); this.message = '系统休眠'; this.publish(); }
  reconnect() { this.start(false); }
  cancel() { this.stop(); this.message = '已取消长桥登录'; this.publish(); }
  async logout() {
    this.stop(); await rm(tokenPath, { force: true }); this.rows.clear(); this.configure(this.preferences, '', false);
    this.message = '已退出本机长桥登录'; this.publish();
  }
  start(interactive: boolean) {
    this.stop();
    if (!interactive && !existsSync(tokenPath)) { this.message = '请登录长桥'; this.publish(); return; }
    this.interactive = interactive;
    this.connection = 'connecting'; this.message = interactive ? '正在准备长桥授权' : '正在连接长桥';
    const child = fork(join(__dirname, 'longbridge-worker.js'), [], {
      execArgv: [], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    this.child = child;
    const fail = (message: string, retry = false) => {
      if (this.child !== child) return;
      this.stop(); this.message = message;
      if (retry && existsSync(tokenPath)) { this.connection = 'retrying'; this.retry = setTimeout(() => this.reconnect(), 15000); }
      this.publish();
    };
    this.timeout = setTimeout(() => fail('长桥连接超时，请重试', !interactive), interactive ? 180000 : 45000);
    child.on('error', () => fail('长桥行情进程启动失败'));
    child.on('exit', () => fail('长桥行情进程已断开', true));
    child.on('message', (reply: WorkerReply) => {
      if (this.child !== child) return;
      switch (reply.kind) {
        case 'login': {
          if (!interactive) { fail('长桥授权已过期，请重新登录'); return; }
          const url = new URL(reply.url);
          if (url.protocol !== 'https:' || !['longbridge.com', 'longbridge.cn'].some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain))) {
            fail('长桥授权地址无效'); return;
          }
          this.message = '请在系统浏览器完成长桥授权'; void shell.openExternal(url.href).catch(() => fail('无法打开系统浏览器')); break;
        }
        case 'authorized': this.interactive = false; this.message = '已授权，正在验证行情连接'; break;
        case 'ready': clearTimeout(this.timeout); this.connection = 'connected'; this.message = '已连接长桥行情'; break;
        case 'failed': fail(reply.message, !this.interactive); return;
        case 'lookup': this.pending.get(reply.id)?.(reply.item, reply.error); this.pending.delete(reply.id); return;
        case 'subscription': {
          const row = this.rows.get(reply.symbol); if (!row) return;
          if (reply.subscribed) { this.subscribed.add(reply.symbol); row.error = undefined; }
          else { row.error = '长桥推送不可用，请检查行情权限'; row.status = row.quote ? '长桥快照' : row.error; }
          break;
        }
        case 'quote': {
          const row = this.rows.get(reply.symbol); if (!row) return;
          row.quote = reply.quote; row.marketLabel = SESSION_LABEL[reply.quote.session]; row.permission = 'available';
          row.status = row.marketLabel + (row.error ? ' · 快照' : ''); if (reply.pushed) row.pushCount++;
          if (!this.notify) this.notify = setTimeout(() => { this.notify = undefined; this.publish(); }, 80);
          return;
        }
      }
      this.publish();
    });
    child.send({ action: 'start', symbols: [...this.rows.keys()].filter(supportsLongbridgeSymbol) } satisfies WorkerRequest);
    this.publish();
  }
  diagnostics() { return { server: undefined, basicSubscriptions: this.subscribed.size, extendedSubscriptions: 0 }; }
  async directory(): Promise<WatchItem[]> { throw Error('请使用本地证券目录'); }
  async lookup(value: unknown): Promise<WatchItem> {
    const symbol = normalizeSymbol(value); longbridgeSymbol(symbol);
    const child = this.child;
    if (!child || this.connection !== 'connected') throw Error('请先连接长桥行情');
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { this.pending.delete(id); reject(Error('长桥证券查询超时')); }, 15000);
      this.pending.set(id, (item, error) => { clearTimeout(timeout); if (item) resolve(item); else reject(Error(error)); });
      child.send({ action: 'lookup', id, symbol } satisfies WorkerRequest);
    });
  }
}
