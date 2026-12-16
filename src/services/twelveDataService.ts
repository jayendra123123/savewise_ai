import https from 'https';
import { config } from '../config/env';
import { TwelveDataUsageManager } from '../models/TwelveDataUsage';

export interface TwelveDataPriceResult {
  symbol: string;
  name: string;
  price: number;
  change: number;
  percentChange: number;
  high: number;
  low: number;
  currency: string;
  source: 'TWELVE_DATA' | 'FALLBACK';
  creditsUsedThisRequest: number;
}

export interface TwelveDataStockItem {
  symbol: string;
  name: string;
  currency: string;
  exchange: string;
  mic_code?: string;
  country: string;
  type: string;
}

export interface StockListResponse {
  stocks: TwelveDataStockItem[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  availableExchanges: string[];
}

export class TwelveDataLimitReachedError extends Error {
  public status: number;
  public details: {
    currentUsage: number;
    limit: number;
    remainingCredits: number;
    utcDate: string;
    blockedRequests: number;
  };

  constructor(message: string, details: any) {
    super(message);
    this.name = 'TwelveDataLimitReachedError';
    this.status = 429;
    this.details = details;
  }
}

// Curated primary watchlist covering diverse sectors & market leaders (US, Global & Indices)
export const DEFAULT_WATCHLIST_SYMBOLS = [
  'AAPL', 'MSFT', 'GOOGL', 'AMZN', 'NVDA', 'TSLA',
  'META', 'BRK.B', 'JPM', 'V', 'WMT', 'NFLX',
  'DIS', 'AMD', 'INTC', 'SPY'
];

// Rich fallback stock catalog covering top equities across US, India, UK, and Europe
const FALLBACK_STOCK_CATALOG: Record<string, {
  name: string;
  price: number;
  change: number;
  percentChange: number;
  high: number;
  low: number;
  currency?: string;
  exchange?: string;
  country?: string;
}> = {
  // US Market Leaders (NASDAQ / NYSE)
  AAPL: { name: 'Apple Inc.', price: 233.70, change: 0.81, percentChange: 0.35, high: 235.33, low: 232.64, currency: 'USD', exchange: 'NASDAQ', country: 'United States' },
  MSFT: { name: 'Microsoft Corporation', price: 418.50, change: 1.75, percentChange: 0.42, high: 421.10, low: 416.20, currency: 'USD', exchange: 'NASDAQ', country: 'United States' },
  GOOGL: { name: 'Alphabet Inc.', price: 178.40, change: 0.85, percentChange: 0.48, high: 179.50, low: 176.20, currency: 'USD', exchange: 'NASDAQ', country: 'United States' },
  AMZN: { name: 'Amazon.com, Inc.', price: 195.30, change: 1.10, percentChange: 0.57, high: 196.50, low: 193.90, currency: 'USD', exchange: 'NASDAQ', country: 'United States' },
  NVDA: { name: 'NVIDIA Corporation', price: 138.60, change: 3.20, percentChange: 2.36, high: 140.00, low: 136.10, currency: 'USD', exchange: 'NASDAQ', country: 'United States' },
  TSLA: { name: 'Tesla, Inc.', price: 260.20, change: -3.10, percentChange: -1.18, high: 265.00, low: 258.00, currency: 'USD', exchange: 'NASDAQ', country: 'United States' },
  META: { name: 'Meta Platforms, Inc.', price: 585.40, change: 4.80, percentChange: 0.83, high: 588.00, low: 580.20, currency: 'USD', exchange: 'NASDAQ', country: 'United States' },
  'BRK.B': { name: 'Berkshire Hathaway Inc.', price: 452.10, change: 1.20, percentChange: 0.27, high: 454.00, low: 450.50, currency: 'USD', exchange: 'NYSE', country: 'United States' },
  JPM: { name: 'JPMorgan Chase & Co.', price: 222.80, change: 1.45, percentChange: 0.65, high: 224.00, low: 221.00, currency: 'USD', exchange: 'NYSE', country: 'United States' },
  V: { name: 'Visa Inc.', price: 282.50, change: 0.90, percentChange: 0.32, high: 284.10, low: 280.90, currency: 'USD', exchange: 'NYSE', country: 'United States' },
  WMT: { name: 'Walmart Inc.', price: 82.30, change: 0.45, percentChange: 0.55, high: 83.00, low: 81.80, currency: 'USD', exchange: 'NYSE', country: 'United States' },
  NFLX: { name: 'Netflix, Inc.', price: 755.20, change: 5.60, percentChange: 0.75, high: 760.00, low: 748.00, currency: 'USD', exchange: 'NASDAQ', country: 'United States' },
  DIS: { name: 'The Walt Disney Company', price: 96.40, change: -0.30, percentChange: -0.31, high: 97.20, low: 95.80, currency: 'USD', exchange: 'NYSE', country: 'United States' },
  AMD: { name: 'Advanced Micro Devices, Inc.', price: 148.90, change: 2.10, percentChange: 1.43, high: 151.00, low: 146.50, currency: 'USD', exchange: 'NASDAQ', country: 'United States' },
  INTC: { name: 'Intel Corporation', price: 22.80, change: 0.15, percentChange: 0.66, high: 23.20, low: 22.40, currency: 'USD', exchange: 'NASDAQ', country: 'United States' },
  SPY: { name: 'SPDR S&P 500 ETF Trust', price: 586.20, change: 2.40, percentChange: 0.41, high: 588.10, low: 584.00, currency: 'USD', exchange: 'NYSE', country: 'United States' },

  // Indian Equities (NSE / BSE)
  RELIANCE: { name: 'Reliance Industries Ltd.', price: 2740.00, change: 14.50, percentChange: 0.53, high: 2760.00, low: 2725.00, currency: 'INR', exchange: 'NSE', country: 'India' },
  TCS: { name: 'Tata Consultancy Services', price: 4120.00, change: -12.00, percentChange: -0.29, high: 4150.00, low: 4095.00, currency: 'INR', exchange: 'NSE', country: 'India' },
  INFY: { name: 'Infosys Limited', price: 1860.00, change: 8.50, percentChange: 0.46, high: 1875.00, low: 1845.00, currency: 'INR', exchange: 'NSE', country: 'India' },
  HDFCBANK: { name: 'HDFC Bank Ltd.', price: 1720.50, change: 6.20, percentChange: 0.36, high: 1735.00, low: 1710.00, currency: 'INR', exchange: 'NSE', country: 'India' },
  ICICIBANK: { name: 'ICICI Bank Ltd.', price: 1260.00, change: 11.40, percentChange: 0.91, high: 1272.00, low: 1248.00, currency: 'INR', exchange: 'NSE', country: 'India' },
  SBIN: { name: 'State Bank of India', price: 815.30, change: 4.80, percentChange: 0.59, high: 822.00, low: 808.00, currency: 'INR', exchange: 'NSE', country: 'India' },
  TATAMOTORS: { name: 'Tata Motors Ltd.', price: 840.00, change: -5.50, percentChange: -0.65, high: 852.00, low: 835.00, currency: 'INR', exchange: 'NSE', country: 'India' },
  BAJFINANCE: { name: 'Bajaj Finance Ltd.', price: 6950.00, change: 35.00, percentChange: 0.51, high: 7010.00, low: 6910.00, currency: 'INR', exchange: 'NSE', country: 'India' },

  // UK & European Equities (LSE, XETRA, Euronext)
  SHEL: { name: 'Shell plc', price: 2540.00, change: 15.00, percentChange: 0.59, high: 2560.00, low: 2530.00, currency: 'GBp', exchange: 'LSE', country: 'United Kingdom' },
  AZN: { name: 'AstraZeneca plc', price: 11850.00, change: -40.00, percentChange: -0.34, high: 11920.00, low: 11780.00, currency: 'GBp', exchange: 'LSE', country: 'United Kingdom' },
  HSBC: { name: 'HSBC Holdings plc', price: 710.00, change: 3.50, percentChange: 0.50, high: 715.00, low: 706.00, currency: 'GBp', exchange: 'LSE', country: 'United Kingdom' },
  SAP: { name: 'SAP SE', price: 215.40, change: 1.80, percentChange: 0.84, high: 217.00, low: 213.50, currency: 'EUR', exchange: 'XETRA', country: 'Germany' },
  ASML: { name: 'ASML Holding N.V.', price: 642.00, change: 7.50, percentChange: 1.18, high: 648.00, low: 635.00, currency: 'EUR', exchange: 'Euronext', country: 'Netherlands' },
  BABA: { name: 'Alibaba Group Holding Ltd.', price: 98.50, change: 1.20, percentChange: 1.23, high: 100.20, low: 97.40, currency: 'USD', exchange: 'NYSE', country: 'China' },
  TSM: { name: 'Taiwan Semiconductor Manufacturing Co.', price: 192.40, change: 4.10, percentChange: 2.18, high: 194.50, low: 189.00, currency: 'USD', exchange: 'NYSE', country: 'Taiwan' }
};

function httpsGetJson(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 12000
): Promise<{ status: number; data: any; headers: any }> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers, timeout: timeoutMs }, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(raw);
          resolve({ status: res.statusCode || 200, data: parsed, headers: res.headers });
        } catch {
          reject(new Error(`Failed to parse JSON from ${url}: ${raw.slice(0, 100)}`));
        }
      });
    });

    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`HTTPS request to ${url} timed out after ${timeoutMs}ms`));
    });

    req.on('error', (err) => reject(err));
  });
}

export class TwelveDataService {
  private static baseUrl = 'https://api.twelvedata.com';
  // Reference data cache to strictly protect against rate limits (8/min) and conserve network overhead
  private static stockCatalogCache = new Map<string, { data: TwelveDataStockItem[]; expiresAt: number }>();
  private static CACHE_TTL_CATALOG_MS = 60 * 60 * 1000; // 1 hour TTL for stock lists

  /**
   * Searches stocks dynamically across the entire Twelve Data supported universe using /symbol_search.
   * Free reference endpoint that does not consume daily quota credits.
   */
  static async searchStocks(query: string): Promise<TwelveDataStockItem[]> {
    const cleanQuery = query.trim();
    if (!cleanQuery) return [];

    const cacheKey = `search_${cleanQuery.toUpperCase()}`;
    const cached = this.stockCatalogCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }

    const apiKey = config.twelveDataApiKey;
    const url = `${this.baseUrl}/symbol_search?symbol=${encodeURIComponent(cleanQuery)}${apiKey ? `&apikey=${encodeURIComponent(apiKey)}` : ''}`;

    try {
      const { status, data } = await httpsGetJson(url, { 'Accept': 'application/json' });
      if (status === 200 && data && Array.isArray(data.data)) {
        const results: TwelveDataStockItem[] = data.data.map((item: any) => ({
          symbol: item.symbol,
          name: item.instrument_name || item.name || item.symbol,
          currency: item.currency || 'USD',
          exchange: item.exchange || 'Unknown',
          mic_code: item.mic_code,
          country: item.country || 'Unknown',
          type: item.instrument_type || 'Common Stock'
        }));
        this.stockCatalogCache.set(cacheKey, { data: results, expiresAt: Date.now() + this.CACHE_TTL_CATALOG_MS });
        return results;
      }
    } catch (err: any) {
      console.warn(`[Twelve Data] symbol_search failed for ${cleanQuery}:`, err?.message || err);
    }

    // Fallback search from known catalog
    const matches = Object.entries(FALLBACK_STOCK_CATALOG)
      .filter(([sym, info]) => sym.includes(cleanQuery.toUpperCase()) || info.name.toLowerCase().includes(cleanQuery.toLowerCase()))
      .map(([sym, info]) => ({
        symbol: sym,
        name: info.name,
        currency: info.currency || 'USD',
        exchange: sym.endsWith('.IN') || ['RELIANCE', 'TCS', 'INFY'].includes(sym) ? 'NSE' : 'NASDAQ',
        country: sym.endsWith('.IN') || ['RELIANCE', 'TCS', 'INFY'].includes(sym) ? 'India' : 'United States',
        type: 'Common Stock'
      }));
    return matches;
  }

  /**
   * Retrieves all available stocks with filtering by exchange, country, or search keyword, with pagination.
   * Efficiently caches data to protect Twelve Data 8/min rate limits.
   */
  static async getAvailableStocks(options: {
    exchange?: string;
    country?: string;
    search?: string;
    page?: number;
    limit?: number;
  } = {}): Promise<StockListResponse> {
    const page = Math.max(1, options.page || 1);
    const limit = Math.min(100, Math.max(1, options.limit || 20));
    const search = options.search?.trim();
    const exchange = options.exchange && options.exchange.toUpperCase() !== 'ALL' ? options.exchange.trim().toUpperCase() : undefined;
    const country = options.country?.trim();

    // 1. If search term is present, use symbol_search for instant precision matching
    if (search && search.length >= 1) {
      let results = await this.searchStocks(search);
      if (exchange) {
        results = results.filter(s => s.exchange?.toUpperCase() === exchange);
      }
      if (country) {
        results = results.filter(s => s.country?.toLowerCase() === country.toLowerCase());
      }
      const total = results.length;
      const startIndex = (page - 1) * limit;
      const paginated = results.slice(startIndex, startIndex + limit);
      return {
        stocks: paginated,
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1,
        availableExchanges: ['ALL', 'NASDAQ', 'NYSE', 'NSE', 'BSE', 'LSE', 'TSX', 'XETRA', 'Euronext']
      };
    }

    // 2. Query /stocks from Twelve Data (filtered by exchange or country if requested)
    const filterKey = exchange ? `ex_${exchange}` : country ? `ct_${country}` : 'default_universe';
    const cached = this.stockCatalogCache.get(filterKey);
    let allStocks: TwelveDataStockItem[] = [];

    if (cached && cached.expiresAt > Date.now()) {
      allStocks = cached.data;
    } else {
      try {
        const apiKey = config.twelveDataApiKey;
        let queryParams = [];
        if (exchange) queryParams.push(`exchange=${encodeURIComponent(exchange)}`);
        if (country) queryParams.push(`country=${encodeURIComponent(country)}`);
        // If neither exchange nor country is specified, default to US + major exchanges to keep payload fast and clean
        if (!exchange && !country) queryParams.push('country=United%20States');
        if (apiKey) queryParams.push(`apikey=${encodeURIComponent(apiKey)}`);

        const url = `${this.baseUrl}/stocks?${queryParams.join('&')}`;
        const { status, data } = await httpsGetJson(url, { 'Accept': 'application/json' });

        if (status === 200 && data && Array.isArray(data.data)) {
          allStocks = data.data.map((item: any) => ({
            symbol: item.symbol,
            name: item.name || item.symbol,
            currency: item.currency || 'USD',
            exchange: item.exchange || exchange || 'NASDAQ',
            mic_code: item.mic_code,
            country: item.country || country || 'United States',
            type: item.type || 'Common Stock'
          }));
          this.stockCatalogCache.set(filterKey, { data: allStocks, expiresAt: Date.now() + this.CACHE_TTL_CATALOG_MS });
        }
      } catch (err: any) {
        console.warn('[Twelve Data] Failed to load stocks list:', err?.message || err);
      }
    }

    // If API returned empty (e.g. offline fallback or timeout), use the catalog
    if (allStocks.length === 0) {
      allStocks = Object.entries(FALLBACK_STOCK_CATALOG).map(([sym, info]) => ({
        symbol: sym,
        name: info.name,
        currency: info.currency || 'USD',
        exchange: info.exchange || (sym.endsWith('.IN') || ['RELIANCE', 'TCS', 'INFY', 'HDFCBANK', 'ICICIBANK', 'SBIN', 'TATAMOTORS', 'BAJFINANCE'].includes(sym) ? 'NSE' : 'NASDAQ'),
        country: info.country || (sym.endsWith('.IN') || ['RELIANCE', 'TCS', 'INFY', 'HDFCBANK', 'ICICIBANK', 'SBIN', 'TATAMOTORS', 'BAJFINANCE'].includes(sym) ? 'India' : 'United States'),
        type: 'Common Stock'
      }));

      if (exchange) {
        allStocks = allStocks.filter(s => s.exchange.toUpperCase() === exchange);
      }
      if (country) {
        allStocks = allStocks.filter(s => s.country.toLowerCase() === country.toLowerCase());
      }
    }

    const total = allStocks.length;
    const startIndex = (page - 1) * limit;
    const paginated = allStocks.slice(startIndex, startIndex + limit);

    return {
      stocks: paginated,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
      availableExchanges: ['ALL', 'NASDAQ', 'NYSE', 'NSE', 'BSE', 'LSE', 'TSX', 'XETRA', 'Euronext']
    };
  }

  /**
   * Calculates the exact credit cost based on endpoint and symbol count.
   * Endpoint /price or /quote: 1 credit per symbol.
   */
  static calculateRequestCost(endpoint: 'price' | 'quote', symbols: string[]): number {
    const symbolCount = Math.max(1, symbols.length);
    // Twelve Data charges 1 credit per symbol for quote / price endpoints
    return symbolCount * 1;
  }

  /**
   * Fetches real-time stock price from Twelve Data with strict 700-credit application limit enforcement.
   */
  static async getStockPrice(symbol: string): Promise<TwelveDataPriceResult> {
    const cleanSymbol = symbol.trim().toUpperCase();
    const cost = this.calculateRequestCost('quote', [cleanSymbol]);

    // 1. Concurrency-safe atomic reservation against the strict 700-credit daily limit
    const reservation = await TwelveDataUsageManager.reserveCredits(cost);

    if (!reservation.allowed) {
      console.warn(
        `[Twelve Data Safety Limit] Request blocked! Current usage: ${reservation.currentUsage}/${reservation.limit} credits. Blocked requests count: ${reservation.blockedRequests}.`
      );
      throw new TwelveDataLimitReachedError(
        'Twelve Data daily limit reached. Market-data requests are paused until the next UTC day.',
        reservation
      );
    }

    // 2. Check if a valid API key is present
    const apiKey = config.twelveDataApiKey;
    if (!apiKey || apiKey === 'your_twelve_data_api_key_here') {
      console.log(`[Twelve Data] No API key configured. Using baseline reference rate for ${cleanSymbol}.`);
      return this.getFallbackPrice(cleanSymbol, cost);
    }

    // 3. Make the API request to Twelve Data using robust HTTPS client
    try {
      const url = `${this.baseUrl}/quote?symbol=${encodeURIComponent(cleanSymbol)}&apikey=${encodeURIComponent(apiKey)}`;
      const { status, data, headers } = await httpsGetJson(url, { 'Accept': 'application/json' });

      // Extract and reconcile credit headers if provided by Twelve Data server
      const creditsUsedHeader = headers['api-credits-used'];
      const creditsLeftHeader = headers['api-credits-left'];
      await TwelveDataUsageManager.reconcileHeaders(creditsUsedHeader, creditsLeftHeader);

      if (status === 429) {
        const errorMsg = 'Twelve Data returned 429 Too Many Requests';
        await TwelveDataUsageManager.recordError(errorMsg);
        console.warn(`[Twelve Data] 429 rate limit reached. Reverting to fallback for ${cleanSymbol}.`);
        return this.getFallbackPrice(cleanSymbol, cost);
      }

      if (status !== 200 || !data) {
        await TwelveDataUsageManager.recordError(`HTTP ${status} response from Twelve Data`);
        return this.getFallbackPrice(cleanSymbol, cost);
      }

      // Check for Twelve Data error status payload
      if (data.status === 'error' || data.code === 429) {
        await TwelveDataUsageManager.recordError(data.message || 'API error payload');
        console.warn(`[Twelve Data] API returned error: ${data.message}`);
        return this.getFallbackPrice(cleanSymbol, cost);
      }

      const price = parseFloat(data.close || data.price || '0');
      const change = parseFloat(data.change || '0');
      const percentChange = parseFloat(data.percent_change || '0');
      const high = parseFloat(data.high || '0');
      const low = parseFloat(data.low || '0');

      return {
        symbol: cleanSymbol,
        name: data.name || cleanSymbol,
        price: isNaN(price) ? 100 : price,
        change: isNaN(change) ? 0 : change,
        percentChange: isNaN(percentChange) ? 0 : percentChange,
        high: isNaN(high) ? price : high,
        low: isNaN(low) ? price : low,
        currency: data.currency || 'USD',
        source: 'TWELVE_DATA',
        creditsUsedThisRequest: cost
      };
    } catch (err: any) {
      console.warn(`[Twelve Data] Network request failed for ${cleanSymbol}:`, err?.message || err);
      await TwelveDataUsageManager.recordError(err?.message || 'Network error');
      return this.getFallbackPrice(cleanSymbol, cost);
    }
  }

  /**
   * Fetches batch prices for multiple stock symbols.
   * Atomic cost = symbols.length credits.
   */
  static async getBatchStockPrices(symbols: string[]): Promise<TwelveDataPriceResult[]> {
    const cleanSymbols = Array.from(new Set(symbols.map(s => s.trim().toUpperCase()))).filter(Boolean);
    if (cleanSymbols.length === 0) return [];

    const cost = this.calculateRequestCost('quote', cleanSymbols);
    const reservation = await TwelveDataUsageManager.reserveCredits(cost);

    if (!reservation.allowed) {
      console.warn(
        `[Twelve Data Safety Limit] Batch request blocked! Required: ${cost} credits. Current usage: ${reservation.currentUsage}/${reservation.limit}.`
      );
      throw new TwelveDataLimitReachedError(
        'Twelve Data daily limit reached. Market-data requests are paused until the next UTC day.',
        reservation
      );
    }

    const apiKey = config.twelveDataApiKey;
    if (!apiKey || apiKey === 'your_twelve_data_api_key_here') {
      return cleanSymbols.map(sym => this.getFallbackPrice(sym, 1));
    }

    try {
      const symbolsParam = cleanSymbols.join(',');
      const url = `${this.baseUrl}/quote?symbol=${encodeURIComponent(symbolsParam)}&apikey=${encodeURIComponent(apiKey)}`;
      const { status, data, headers } = await httpsGetJson(url, { 'Accept': 'application/json' });

      const creditsUsedHeader = headers['api-credits-used'];
      const creditsLeftHeader = headers['api-credits-left'];
      await TwelveDataUsageManager.reconcileHeaders(creditsUsedHeader, creditsLeftHeader);

      if (status !== 200 || !data) {
        await TwelveDataUsageManager.recordError(`HTTP ${status} in batch request`);
        return cleanSymbols.map(sym => this.getFallbackPrice(sym, 1));
      }

      const results: TwelveDataPriceResult[] = [];

      for (const sym of cleanSymbols) {
        const item = data[sym] || (cleanSymbols.length === 1 ? data : null);
        if (item && item.status !== 'error') {
          const price = parseFloat(item.close || item.price || '0');
          const change = parseFloat(item.change || '0');
          const percentChange = parseFloat(item.percent_change || '0');
          const high = parseFloat(item.high || '0');
          const low = parseFloat(item.low || '0');

          results.push({
            symbol: sym,
            name: item.name || sym,
            price: isNaN(price) ? 100 : price,
            change: isNaN(change) ? 0 : change,
            percentChange: isNaN(percentChange) ? 0 : percentChange,
            high: isNaN(high) ? price : high,
            low: isNaN(low) ? price : low,
            currency: item.currency || 'USD',
            source: 'TWELVE_DATA',
            creditsUsedThisRequest: 1
          });
        } else {
          results.push(this.getFallbackPrice(sym, 1));
        }
      }

      return results;
    } catch (err: any) {
      await TwelveDataUsageManager.recordError(err?.message || 'Batch network error');
      return cleanSymbols.map(sym => this.getFallbackPrice(sym, 1));
    }
  }

  /**
   * Helper that returns reliable baseline market data.
   */
  public static getFallbackPrice(symbol: string, cost = 0): TwelveDataPriceResult {
    const known = FALLBACK_STOCK_CATALOG[symbol];
    if (known) {
      return {
        symbol,
        name: known.name,
        price: known.price,
        change: known.change,
        percentChange: known.percentChange,
        high: known.high,
        low: known.low,
        currency: 'USD',
        source: 'FALLBACK',
        creditsUsedThisRequest: cost
      };
    }

    return {
      symbol,
      name: `${symbol} Equity`,
      price: 150.00,
      change: 0.50,
      percentChange: 0.33,
      high: 152.00,
      low: 149.00,
      currency: 'USD',
      source: 'FALLBACK',
      creditsUsedThisRequest: cost
    };
  }
}
