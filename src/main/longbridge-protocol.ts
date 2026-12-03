import { join } from 'node:path';
import { homedir } from 'node:os';
import type { DisplayQuote, WatchItem } from '../shared/stock';

export const clientId = '13b7241d-21a2-4160-95ed-07feefb1325b';
export const tokenPath = join(homedir(), '.longbridge', 'openapi', 'tokens', clientId);

export function supportsLongbridgeSymbol(symbol: string) {
  return /^(HK|US|SH|SZ)\./.test(symbol);
}

export function longbridgeSymbol(symbol: string) {
  const code = symbol.slice(3);
  if (symbol.startsWith('HK.')) return Number(code) + '.HK';
  if (supportsLongbridgeSymbol(symbol)) return code + '.' + symbol.slice(0, 2);
  throw Error('长桥连接当前支持港股、美股和沪深 A 股');
}

export type WorkerRequest = { action: 'start'; symbols: string[] } | { action: 'lookup'; id: number; symbol: string };
export type WorkerReply =
  | { kind: 'login'; url: string } | { kind: 'ready' } | { kind: 'authorized' } | { kind: 'failed'; message: string }
  | { kind: 'quote'; symbol: string; quote: DisplayQuote; pushed: boolean }
  | { kind: 'subscription'; symbol: string; subscribed: boolean }
  | { kind: 'lookup'; id: number; item?: WatchItem; error?: string };
