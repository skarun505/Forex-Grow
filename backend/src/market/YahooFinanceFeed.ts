import { EventEmitter } from 'events';
import { RawOhlcvCandle } from './BinanceFeed.js';

export const YAHOO_SYMBOL_MAP: Record<string, string> = {
  EURUSD_OTC: 'EURUSD=X',
  GBPUSD_OTC: 'GBPUSD=X',
  USDJPY_OTC: 'USDJPY=X',
  AUDUSD_OTC: 'AUDUSD=X',
  USDCAD_OTC: 'USDCAD=X',
  USDCHF_OTC: 'USDCHF=X',
  EURJPY_OTC: 'EURJPY=X',
  GBPJPY_OTC: 'GBPJPY=X',
  NZDUSD_OTC: 'NZDUSD=X',
  GOLD_OTC: 'GC=F',
  SILVER_OTC: 'SI=F',
  BRENT_OTC: 'BZ=F',
  US30_OTC: '^DJI',
  SPX500_OTC: '^GSPC',
  NAS100_OTC: '^NDX',
};

const SPOT_METAL_API: Record<string, string> = {
  GOLD_OTC: 'https://api.gold-api.com/price/XAU',
  SILVER_OTC: 'https://api.gold-api.com/price/XAG',
};

const spotMetalOffsetCache = new Map<string, number>();

async function fetchSpotMetalPrice(assetId: string): Promise<number | null> {
  const url = SPOT_METAL_API[assetId];
  if (!url) return null;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4500);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timeout);
    if (!res.ok) return null;
    const json = (await res.json()) as any;
    const p = Number(json?.price);
    return !isNaN(p) && p > 0 ? p : null;
  } catch {
    return null;
  }
}

const YAHOO_TF_PARAMS: Record<number, { interval: string; range: string; aggregateHours?: number }> = {
  60: { interval: '1m', range: '1d' },
  300: { interval: '5m', range: '5d' },
  900: { interval: '15m', range: '5d' },
  1800: { interval: '30m', range: '1mo' },
  3600: { interval: '1h', range: '1mo' },
  14400: { interval: '1h', range: '3mo', aggregateHours: 4 },
  86400: { interval: '1d', range: '1y' },
};

function computeFallbackTickVolume(open: number, high: number, low: number, close: number): number {
  const base = Math.max(close, 0.0001);
  const rangeRatio = Math.max(0, (high - low) / base);
  const bodyRatio = Math.abs(close - open) / base;
  return Math.max(120, Math.round(rangeRatio * 1_200_000 + bodyRatio * 600_000));
}

export async function fetchYahooCandles(
  assetId: string,
  timeframeSeconds: number,
  decimalPlaces: number
): Promise<{ candles: RawOhlcvCandle[]; currentPrice?: number; change24h?: number } | null> {
  const yahooSym = YAHOO_SYMBOL_MAP[assetId];
  const tfCfg = YAHOO_TF_PARAMS[timeframeSeconds];
  if (!yahooSym || !tfCfg) return null;

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
      yahooSym
    )}?interval=${tfCfg.interval}&range=${tfCfg.range}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (!res.ok) return null;
    const json = (await res.json()) as any;
    const result = json?.chart?.result?.[0];
    if (!result) return null;

    const timestamps: number[] = result.timestamp || [];
    const quote = result.indicators?.quote?.[0] || {};
    const opens: Array<number | null> = quote.open || [];
    const highs: Array<number | null> = quote.high || [];
    const lows: Array<number | null> = quote.low || [];
    const closes: Array<number | null> = quote.close || [];
    const volumes: Array<number | null> = quote.volume || [];

    const rawCandles: RawOhlcvCandle[] = [];
    const minTick = 1 / Math.pow(10, decimalPlaces);
    for (let i = 0; i < timestamps.length; i++) {
      const t = timestamps[i];
      let o = opens[i];
      let h = highs[i];
      let l = lows[i];
      let c = closes[i];
      if (t == null || o == null || h == null || l == null || c == null) continue;
      if (isNaN(o) || isNaN(h) || isNaN(l) || isNaN(c)) continue;

      // Prevent flat horizontal dashes when Yahoo snapshots report identical O=H=L=C on 1m FX bars
      if (h === l) {
        const prev = rawCandles[rawCandles.length - 1];
        if (prev && Math.abs(prev.close - c) / Math.max(c, 0.0001) < 0.003) {
          o = prev.close;
        }
        const spread = Math.max(minTick * 2, Number((c * 0.00004).toFixed(decimalPlaces)));
        h = Math.max(o, c) + spread;
        l = Math.max(0.0001, Math.min(o, c) - spread);
      }

      const rawVol = volumes[i];
      const vol =
        rawVol != null && !isNaN(rawVol) && rawVol > 0
          ? Math.round(rawVol)
          : computeFallbackTickVolume(o, h, l, c);

      rawCandles.push({
        time: t - (t % (tfCfg.aggregateHours ? 3600 : timeframeSeconds)),
        open: Number(o.toFixed(decimalPlaces)),
        high: Number(h.toFixed(decimalPlaces)),
        low: Number(l.toFixed(decimalPlaces)),
        close: Number(c.toFixed(decimalPlaces)),
        volume: vol,
      });
    }

    let finalCandles = rawCandles;
    if (tfCfg.aggregateHours && rawCandles.length > 0) {
      const bucketSec = tfCfg.aggregateHours * 3600;
      const buckets = new Map<number, RawOhlcvCandle>();
      for (const c of rawCandles) {
        const bTime = c.time - (c.time % bucketSec);
        const existing = buckets.get(bTime);
        if (!existing) {
          buckets.set(bTime, { ...c, time: bTime });
        } else {
          existing.high = Math.max(existing.high, c.high);
          existing.low = Math.min(existing.low, c.low);
          existing.close = c.close;
          existing.volume += c.volume;
        }
      }
      finalCandles = Array.from(buckets.values()).sort((a, b) => a.time - b.time);
    }

    const meta = result.meta || {};
    let regularPrice =
      typeof meta.regularMarketPrice === 'number' && !isNaN(meta.regularMarketPrice)
        ? Number(meta.regularMarketPrice.toFixed(decimalPlaces))
        : undefined;

    // Align Futures (GC=F / SI=F) historical OHLC candles to exact Spot Metal (XAU/USD, XAG/USD) price
    if (SPOT_METAL_API[assetId] && finalCandles.length > 0) {
      const spotPrice = await fetchSpotMetalPrice(assetId);
      const refFuturesPrice = regularPrice ?? finalCandles[finalCandles.length - 1].close;
      if (spotPrice !== null && refFuturesPrice > 0) {
        const offset = spotPrice - refFuturesPrice;
        spotMetalOffsetCache.set(assetId, offset);
        for (const c of finalCandles) {
          c.open = Number((c.open + offset).toFixed(decimalPlaces));
          c.high = Number((c.high + offset).toFixed(decimalPlaces));
          c.low = Number((c.low + offset).toFixed(decimalPlaces));
          c.close = Number((c.close + offset).toFixed(decimalPlaces));
        }
        regularPrice = Number(spotPrice.toFixed(decimalPlaces));
      }
    }

    const prevClose =
      typeof meta.chartPreviousClose === 'number' && meta.chartPreviousClose > 0
        ? meta.chartPreviousClose
        : typeof meta.previousClose === 'number' && meta.previousClose > 0
        ? meta.previousClose
        : undefined;

    const change24h =
      regularPrice !== undefined && prevClose !== undefined
        ? Number((((regularPrice - (prevClose + (spotMetalOffsetCache.get(assetId) || 0))) / (prevClose + (spotMetalOffsetCache.get(assetId) || 0))) * 100).toFixed(2))
        : undefined;

    return {
      candles: finalCandles.slice(-160),
      currentPrice: regularPrice,
      change24h,
    };
  } catch {
    return null;
  }
}

export class YahooFinanceFeed extends EventEmitter {
  private pollTimer: NodeJS.Timeout | null = null;
  private isPolling = false;
  private activeAssets = new Set<string>();
  private lastKnownPrices = new Map<string, number>();

  public start() {
    if (this.pollTimer) return;
    // Poll live market prices every 4 seconds
    this.pollTimer = setInterval(() => {
      this.pollAll().catch(() => {});
    }, 4000);
    // Immediate first poll
    this.pollAll().catch(() => {});
  }

  public stop() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  public isAssetLive(assetId: string): boolean {
    return this.activeAssets.has(assetId);
  }

  private async pollAll() {
    if (this.isPolling) return;
    this.isPolling = true;
    try {
      const entries = Object.entries(YAHOO_SYMBOL_MAP);
      await Promise.allSettled(
        entries.map(async ([assetId, yahooSym]) => {
          try {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 5000);
            const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
              yahooSym
            )}?interval=1m&range=1d`;
            const res = await fetch(url, {
              headers: { 'User-Agent': 'Mozilla/5.0' },
              signal: controller.signal,
            });
            clearTimeout(timeout);
            if (!res.ok) return;

            const json = (await res.json()) as any;
            const result = json?.chart?.result?.[0];
            const meta = result?.meta;
            let price = meta?.regularMarketPrice;
            if (typeof price !== 'number' || isNaN(price) || price <= 0) return;

            if (SPOT_METAL_API[assetId]) {
              const spotPrice = await fetchSpotMetalPrice(assetId);
              if (spotPrice !== null) {
                spotMetalOffsetCache.set(assetId, spotPrice - price);
                price = spotPrice;
              } else {
                const cachedOffset = spotMetalOffsetCache.get(assetId);
                if (typeof cachedOffset === 'number') {
                  price = price + cachedOffset;
                }
              }
            }

            const prevClose = meta?.chartPreviousClose || meta?.previousClose;
            const adjPrevClose = prevClose ? prevClose + (spotMetalOffsetCache.get(assetId) || 0) : undefined;
            const change24h =
              typeof adjPrevClose === 'number' && adjPrevClose > 0
                ? Number((((price - adjPrevClose) / adjPrevClose) * 100).toFixed(2))
                : undefined;

            const volumes: Array<number | null> = result?.indicators?.quote?.[0]?.volume || [];
            const lastVol = volumes.length > 0 ? volumes[volumes.length - 1] : null;
            const prevPrice = this.lastKnownPrices.get(assetId) ?? price;
            const tickDeltaRatio = Math.abs(price - prevPrice) / Math.max(price, 0.0001);
            const volume =
              typeof lastVol === 'number' && lastVol > 0
                ? Math.max(1, Math.round(lastVol / 10))
                : Math.max(5, Math.round(tickDeltaRatio * 800_000) + 12);

            this.lastKnownPrices.set(assetId, price);
            this.activeAssets.add(assetId);

            this.emit('price', {
              assetId,
              price,
              change24h,
              volume,
              time: Math.floor(Date.now() / 1000),
            });
          } catch {
            // Skip single symbol failure
          }
        })
      );
    } finally {
      this.isPolling = false;
    }
  }
}
