import WebSocket from 'ws';
import { EventEmitter } from 'events';

export class BinanceFeed extends EventEmitter {
  private ws: WebSocket | null = null;
  private isConnected = false;
  private reconnectTimer: NodeJS.Timeout | null = null;

  constructor() {
    super();
  }

  public start() {
    this.connect();
  }

  private connect() {
    try {
      // Extended Binance multi-stream klines 1s for all major cryptos
      const streams = [
        'btcusdt@kline_1s',
        'ethusdt@kline_1s',
        'solusdt@kline_1s',
        'bnbusdt@kline_1s',
        'dogeusdt@kline_1s',
        'xrpusdt@kline_1s',
        'adausdt@kline_1s',
        'avaxusdt@kline_1s',
      ].join('/');

      const streamUrl = `wss://stream.binance.com:9443/ws/${streams}`;
      this.ws = new WebSocket(streamUrl);

      this.ws.on('open', () => {
        this.isConnected = true;
        console.log('✅ Connected to Binance Live Multi-Crypto Market Stream');
      });

      this.ws.on('message', (data: string) => {
        try {
          const parsed = JSON.parse(data.toString());
          if (parsed.k) {
            const k = parsed.k;
            const symbol = parsed.s; // e.g. 'BTCUSDT', 'DOGEUSDT'
            const closePrice = parseFloat(k.c);
            const highPrice = parseFloat(k.h);
            const lowPrice = parseFloat(k.l);
            const openPrice = parseFloat(k.o);
            const volume = parseFloat(k.v) || 0;

            this.emit('price', {
              assetId: symbol,
              price: closePrice,
              open: openPrice,
              high: highPrice,
              low: lowPrice,
              volume,
              time: Math.floor(k.t / 1000),
            });
          }
        } catch {
          // ignore malformed packets
        }
      });

      this.ws.on('close', () => {
        this.isConnected = false;
        this.scheduleReconnect();
      });

      this.ws.on('error', () => {
        this.isConnected = false;
        if (this.ws) this.ws.close();
      });
    } catch {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect() {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, 5000);
  }

  public getConnected(): boolean {
    return this.isConnected;
  }
}

export interface RawOhlcvCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

const BINANCE_TF_MAP: Record<number, string> = {
  60: '1m',
  300: '5m',
  900: '15m',
  1800: '30m',
  3600: '1h',
  14400: '4h',
  86400: '1d',
};

export async function fetchBinanceKlines(
  symbol: string,
  timeframeSeconds: number,
  limit = 160
): Promise<RawOhlcvCandle[] | null> {
  const interval = BINANCE_TF_MAP[timeframeSeconds];
  if (!interval) return null;

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const url = `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=${limit}`;
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timeout);

    if (!res.ok) return null;
    const data = (await res.json()) as any[];
    if (!Array.isArray(data)) return null;

    return data.map((k) => ({
      time: Math.floor(Number(k[0]) / 1000),
      open: parseFloat(k[1]),
      high: parseFloat(k[2]),
      low: parseFloat(k[3]),
      close: parseFloat(k[4]),
      volume: parseFloat(k[5]) || 0,
    }));
  } catch {
    return null;
  }
}

export async function fetchBinance24hTickers(
  symbols: string[]
): Promise<Map<string, { price: number; change24h: number }>> {
  const result = new Map<string, { price: number; change24h: number }>();
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const param = encodeURIComponent(JSON.stringify(symbols));
    const url = `https://api.binance.com/api/v3/ticker/24hr?symbols=${param}`;
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timeout);

    if (!res.ok) return result;
    const data = (await res.json()) as any[];
    if (!Array.isArray(data)) return result;

    for (const item of data) {
      if (item?.symbol) {
        result.set(item.symbol, {
          price: parseFloat(item.lastPrice) || 0,
          change24h: parseFloat(item.priceChangePercent) || 0,
        });
      }
    }
  } catch {
    // ignore network errors
  }
  return result;
}
