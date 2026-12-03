import { Config, OAuth, QuoteContext, SecurityBoard, SubType, type Decimal, type SecurityQuote } from 'longbridge';
import { clientId, longbridgeSymbol, type WorkerRequest, type WorkerReply } from './longbridge-protocol';
import type { DisplayQuote, Session } from '../shared/stock';
import { zoneFor } from './market';

const send = (value: WorkerReply) => process.send?.(value);
let context: QuoteContext;
const symbols = new Map<string, string>();
const latest = new Map<string, DisplayQuote>();
const sessions: Session[] = ['regular', 'pre', 'after', 'overnight'];

function apply(symbol: string, session: Session, last: Decimal, time: Date, pushed: boolean, close?: Decimal) {
  const price = last.toNumber();
  const sourceEpoch = time.getTime();
  const old = latest.get(symbol);
  if (!(price > 0 && sourceEpoch > 0) || sourceEpoch < (old?.sourceEpoch || 0)) return;
  const sourceZone = zoneFor(symbol);
  let baseline = close?.toNumber();
  if (pushed && old?.sourceEpoch && old.session === session &&
    time.toLocaleDateString('en-US', { timeZone: sourceZone }) === new Date(old.sourceEpoch).toLocaleDateString('en-US', { timeZone: sourceZone })) baseline = old.baseline;
  const quote: DisplayQuote = { session, price, baseline, baselineLabel: '该时段参考收盘价',
    changePercent: baseline && baseline > 0 ? (price / baseline - 1) * 100 : undefined,
    sourceEpoch, sourceZone, receivedAt: Date.now(), priceDecimals: Math.min(6, Math.max(2, (String(price).split('.')[1] || '').length)) };
  latest.set(symbol, quote);
  send({ kind: 'quote', symbol, quote, pushed });
}

function snapshot(value: SecurityQuote) {
  const symbol = symbols.get(value.symbol);
  if (!symbol) return;
  apply(symbol, 'regular', value.lastDone, value.timestamp, false, value.prevClose);
  for (const [session, price] of [['pre', value.preMarketQuote], ['after', value.postMarketQuote], ['overnight', value.overnightQuote]] as const) {
    if (price) apply(symbol, session, price.lastDone, price.timestamp, false, price.prevClose);
  }
}

async function start(watchlist: string[]) {
  const oauth = await OAuth.build(clientId, (err, url) => {
    if (err) send({ kind: 'failed', message: '长桥浏览器授权失败' });
    else send({ kind: 'login', url });
  }, 60355);
  send({ kind: 'authorized' });
  const options = { enableOvernight: true, enablePrintQuotePackages: false };
  context = QuoteContext.new(Config.fromOAuth(oauth, options));
  try {
    await context.quoteLevel();
  } catch (error) {
    if (!/IO error|connection reset|timed?\s*out|10054/i.test(String(error))) throw error;
    context = QuoteContext.new(Config.fromOAuth(oauth, {
      ...options, httpUrl: 'https://openapi.longbridge.cn', quoteWsUrl: 'wss://openapi-quote.longbridge.cn/v2',
    }));
    await context.quoteLevel();
  }
  send({ kind: 'ready' });
  for (const symbol of watchlist) symbols.set(longbridgeSymbol(symbol), symbol);
  context.setOnQuote((error, event) => {
    if (error) return;
    const symbol = symbols.get(event.symbol);
    if (symbol) apply(symbol, sessions[event.data.tradeSession], event.data.lastDone, event.data.timestamp, true);
  });
  const subscribed = new Set<string>();
  async function refresh() {
    for (const [code, symbol] of symbols) {
      const quotes = await context.quote([code]).catch(() => []);
      for (const quote of quotes) snapshot(quote);
      if (!subscribed.has(code)) {
        try { await context.subscribe([code], [SubType.Quote]); subscribed.add(code); } catch { /* Snapshot remains usable. */ }
        send({ kind: 'subscription', symbol, subscribed: subscribed.has(code) });
      }
    }
    setTimeout(() => void refresh().catch(fail), 30000);
  }
  await refresh();
}

function fail() { send({ kind: 'failed', message: '长桥连接失败，请检查网络和账户行情权限' }); }

const supportedBoards = new Set([
  SecurityBoard.USMain, SecurityBoard.USPink, SecurityBoard.HKEquity,
  SecurityBoard.SHMainConnect, SecurityBoard.SHMainNonConnect, SecurityBoard.SHSTAR,
  SecurityBoard.SZMainConnect, SecurityBoard.SZMainNonConnect,
  SecurityBoard.SZGEMConnect, SecurityBoard.SZGEMNonConnect,
]);

process.on('message', async (request: WorkerRequest) => {
  if (request.action === 'start') { await start(request.symbols).catch(fail); return; }
  try {
    const code = longbridgeSymbol(request.symbol);
    const info = (await context.staticInfo([code])).find(item => item.symbol === code);
    // Longbridge can return Unknown for verified A shares, including 688981.SH.
    const mainlandStockCode = /^(SH\.(60[0135]|68[89])|SZ\.(00[0123]|30[01]))\d{3}$/.test(request.symbol);
    if (!info || !(supportedBoards.has(info.board) || (info.board === SecurityBoard.Unknown && mainlandStockCode))) throw Error();
    send({ kind: 'lookup', id: request.id, item: { symbol: request.symbol, name: info.nameCn || info.nameEn, securityType: 3 } });
  } catch { send({ kind: 'lookup', id: request.id, error: '未找到支持的证券，请检查代码和连接' }); }
});
process.on('disconnect', () => process.exit(0));
