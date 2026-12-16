import mongoose from 'mongoose';
import { PriceAlert, IPriceAlert, AssetType, AlertCondition, AlertIntention, IPriceAlertAiAnalysis } from '../models/PriceAlert';
import { MarketPriceCache } from '../models/MarketPriceCache';
import { TwelveDataService, TwelveDataLimitReachedError, DEFAULT_WATCHLIST_SYMBOLS, TwelveDataStockItem, StockListResponse } from './twelveDataService';
import { GoldApiService, MetalPriceResult } from './goldApiService';
import { TwelveDataUsageManager } from '../models/TwelveDataUsage';
import { NotificationService } from './notificationService';
import { MetalAnalysisAiService, MetalAiAnalysis } from '../ai/metalAnalysisAi';

export interface MarketPriceSummary {
  symbol: string;
  assetType: AssetType;
  name: string;
  price: number;
  change: number;
  percentChange: number;
  high: number;
  low: number;
  currency: string;
  source: 'TWELVE_DATA' | 'GOLD_API' | 'FALLBACK';
  updatedAt: Date;
}

export class MarketMonitoringService {
  // Cache TTL: 60 seconds to conserve Twelve Data 700-credit budget
  private static CACHE_TTL_MS = 60 * 1000;

  /**
   * Retrieves Twelve Data daily usage metrics & dashboard monitoring stats.
   */
  static async getUsageMetrics() {
    return await TwelveDataUsageManager.getTodayMetrics();
  }

  /**
   * Fetches the current price of a single asset (cached or fresh).
   */
  static async getAssetPrice(
    assetType: AssetType,
    symbol: string,
    currency?: string
  ): Promise<MarketPriceSummary> {
    const cleanSymbol = symbol.trim().toUpperCase();
    const isMetal = assetType === 'GOLD' || cleanSymbol === 'XAU' || assetType === 'SILVER' || cleanSymbol === 'XAG';
    // Precious metals (Gold/Silver) must always be priced in Indian Rupees (INR)
    const effectiveCurrency = isMetal ? 'INR' : (currency || 'USD');

    // 1. Check cache first
    const cached = await MarketPriceCache.findOne({ symbol: cleanSymbol });
    const now = Date.now();

    if (cached && cached.currency === effectiveCurrency && (now - cached.updatedAt.getTime()) < this.CACHE_TTL_MS) {
      return {
        symbol: cached.symbol,
        assetType: cached.assetType,
        name: cached.name,
        price: cached.price,
        change: cached.change,
        percentChange: cached.percentChange,
        high: cached.high,
        low: cached.low,
        currency: cached.currency,
        source: cached.source,
        updatedAt: cached.updatedAt
      };
    }

    // 2. Fetch fresh price from appropriate provider
    let freshData: MarketPriceSummary;

    if (assetType === 'GOLD' || cleanSymbol === 'XAU') {
      const metal = await GoldApiService.getMetalPrice('XAU', effectiveCurrency);
      freshData = {
        symbol: 'XAU',
        assetType: 'GOLD',
        name: metal.name,
        price: metal.price,
        change: metal.change,
        percentChange: metal.percentChange,
        high: metal.high,
        low: metal.low,
        currency: effectiveCurrency,
        source: metal.source,
        updatedAt: new Date()
      };
    } else if (assetType === 'SILVER' || cleanSymbol === 'XAG') {
      const metal = await GoldApiService.getMetalPrice('XAG', effectiveCurrency);
      freshData = {
        symbol: 'XAG',
        assetType: 'SILVER',
        name: metal.name,
        price: metal.price,
        change: metal.change,
        percentChange: metal.percentChange,
        high: metal.high,
        low: metal.low,
        currency: effectiveCurrency,
        source: metal.source,
        updatedAt: new Date()
      };
    } else {
      // Stock asset: use TwelveDataService with 700-credit daily limit
      try {
        const stock = await TwelveDataService.getStockPrice(cleanSymbol);
        freshData = {
          symbol: stock.symbol,
          assetType: 'STOCK',
          name: stock.name,
          price: stock.price,
          change: stock.change,
          percentChange: stock.percentChange,
          high: stock.high,
          low: stock.low,
          currency: stock.currency,
          source: stock.source,
          updatedAt: new Date()
        };
      } catch (err: any) {
        if (err instanceof TwelveDataLimitReachedError) {
          // If limit reached, return cached or fallback gracefully
          if (cached) {
            return {
              symbol: cached.symbol,
              assetType: cached.assetType,
              name: cached.name,
              price: cached.price,
              change: cached.change,
              percentChange: cached.percentChange,
              high: cached.high,
              low: cached.low,
              currency: cached.currency,
              source: cached.source,
              updatedAt: cached.updatedAt
            };
          }
        }
        throw err;
      }
    }

    // 3. Update cache
    await MarketPriceCache.findOneAndUpdate(
      { symbol: cleanSymbol },
      {
        assetType: freshData.assetType,
        name: freshData.name,
        price: freshData.price,
        change: freshData.change,
        percentChange: freshData.percentChange,
        high: freshData.high,
        low: freshData.low,
        currency: freshData.currency,
        source: freshData.source,
        updatedAt: freshData.updatedAt
      },
      { upsert: true, new: true }
    );

    return freshData;
  }

  /**
   * Fetches prices for the standard market watchlist:
   * Metals: Gold (XAU), Silver (XAG)
   * Stocks: Comprehensive set of market leaders (Twelve Data batch request)
   */
  static async getWatchlistPrices(customSymbols?: string[]): Promise<{
    metals: MarketPriceSummary[];
    stocks: MarketPriceSummary[];
    usage: any;
  }> {
    const usage = await this.getUsageMetrics();

    // 1. Fetch Gold & Silver in Indian Rupees (INR)
    const [goldPrice, silverPrice] = await Promise.all([
      this.getAssetPrice('GOLD', 'XAU', 'INR'),
      this.getAssetPrice('SILVER', 'XAG', 'INR')
    ]);

    // 2. Fetch popular stocks via single efficient batch request (strictly respecting rate limits)
    const stockSymbols = (customSymbols && customSymbols.length > 0)
      ? Array.from(new Set(customSymbols.map(s => s.trim().toUpperCase())))
      : DEFAULT_WATCHLIST_SYMBOLS;
    const now = Date.now();

    // Check existing cache for all watchlist stocks
    const cachedItems = await MarketPriceCache.find({
      symbol: { $in: stockSymbols }
    });

    const cacheMap = new Map<string, any>();
    cachedItems.forEach((item) => cacheMap.set(item.symbol, item));

    // Determine which stocks need refreshing
    const symbolsToFetch = stockSymbols.filter((sym) => {
      const cached = cacheMap.get(sym);
      if (!cached) return true;
      return (now - cached.updatedAt.getTime()) >= this.CACHE_TTL_MS;
    });

    if (symbolsToFetch.length > 0) {
      try {
        // Query Twelve Data in ONE batch request (consumes only 1 minute-limit request)
        const batchResults = await TwelveDataService.getBatchStockPrices(symbolsToFetch);

        for (const item of batchResults) {
          await MarketPriceCache.findOneAndUpdate(
            { symbol: item.symbol },
            {
              assetType: 'STOCK',
              name: item.name,
              price: item.price,
              change: item.change,
              percentChange: item.percentChange,
              high: item.high,
              low: item.low,
              currency: item.currency,
              source: item.source,
              updatedAt: new Date()
            },
            { upsert: true, new: true }
          );
        }
      } catch (err: any) {
        console.warn('[Watchlist] Batch stock fetch notice:', err?.message || err);
      }
    }

    // Read back final consolidated results
    const finalItems = await MarketPriceCache.find({
      symbol: { $in: stockSymbols }
    });
    const finalMap = new Map<string, any>();
    finalItems.forEach((item) => finalMap.set(item.symbol, item));

    const stocks: MarketPriceSummary[] = stockSymbols.map((sym) => {
      const item = finalMap.get(sym);
      if (item) {
        return {
          symbol: item.symbol,
          assetType: 'STOCK',
          name: item.name,
          price: item.price,
          change: item.change,
          percentChange: item.percentChange,
          high: item.high,
          low: item.low,
          currency: item.currency,
          source: item.source,
          updatedAt: item.updatedAt
        };
      }
      const fb = TwelveDataService.getFallbackPrice(sym, 0);
      return {
        symbol: sym,
        assetType: 'STOCK',
        name: fb.name,
        price: fb.price,
        change: fb.change,
        percentChange: fb.percentChange,
        high: fb.high,
        low: fb.low,
        currency: fb.currency,
        source: 'FALLBACK',
        updatedAt: new Date()
      };
    });

    return {
      metals: [goldPrice, silverPrice],
      stocks,
      usage
    };
  }

  /**
   * Retrieves all available stocks supported by Twelve Data with pagination, search, and exchange filters.
   * Free reference lookup (0 quota credits) with memory caching to adhere to Twelve Data 8/min rate limits.
   */
  static async getAvailableStocks(options: {
    search?: string;
    exchange?: string;
    country?: string;
    page?: number;
    limit?: number;
  }): Promise<StockListResponse> {
    return await TwelveDataService.getAvailableStocks(options);
  }

  /**
   * Fetches real-time precious metal market data along with AI trend analysis.
   */
  static async getMetalAnalysis(
    metal: 'GOLD' | 'SILVER',
    currency = 'INR'
  ): Promise<{
    price: MetalPriceResult;
    aiAnalysis: MetalAiAnalysis;
  }> {
    const symbol = metal === 'GOLD' ? 'XAU' : 'XAG';
    const quote = await GoldApiService.getMetalPrice(symbol, currency);

    const aiAnalysis = await MetalAnalysisAiService.analyzeMetal({
      metal,
      symbol,
      price: quote.price,
      priceGram24k: quote.priceGram24k,
      priceGram22k: quote.priceGram22k,
      change: quote.change,
      percentChange: quote.percentChange,
      high: quote.high,
      low: quote.low,
      currency
    });

    return {
      price: quote,
      aiAnalysis
    };
  }

  /**
   * Creates a user-defined price alert with user intention and AI market analysis.
   */
  static async createAlert(
    userId: string,
    data: {
      assetType: AssetType;
      symbol: string;
      assetName?: string;
      targetPrice: number;
      condition?: AlertCondition;
      intention?: AlertIntention;
      currency?: string;
      notes?: string;
    }
  ): Promise<IPriceAlert> {
    const userObjectId = new mongoose.Types.ObjectId(userId);
    const cleanSymbol = data.symbol.trim().toUpperCase();
    const isMetal = data.assetType === 'GOLD' || cleanSymbol === 'XAU' || data.assetType === 'SILVER' || cleanSymbol === 'XAG';
    const alertCurrency = isMetal ? 'INR' : (data.currency || 'USD');

    // Determine condition based on intention if provided
    let resolvedIntention: AlertIntention = data.intention || 'PRICE_THRESHOLD';
    let resolvedCondition: AlertCondition = data.condition || 'ABOVE';

    if (resolvedIntention === 'BUY_ON_FALL') {
      resolvedCondition = 'BELOW';
    } else if (resolvedIntention === 'MONITOR_GROWTH') {
      resolvedCondition = 'ABOVE';
    } else if (data.condition) {
      resolvedCondition = data.condition;
      resolvedIntention = resolvedCondition === 'BELOW' ? 'BUY_ON_FALL' : 'MONITOR_GROWTH';
    }

    // Fetch initial asset price from real market feeds
    const currentPriceInfo = await this.getAssetPrice(
      data.assetType,
      cleanSymbol,
      alertCurrency
    );

    const rawAssetName = data.assetName || currentPriceInfo.name;
    const assetName = isMetal
      ? rawAssetName.replace(/\/USD\)/g, '/INR)').replace(/\(USD\)/g, '(INR)')
      : rawAssetName;

    // Generate AI educational trend analysis for Precious Metals
    let aiAnalysis: IPriceAlertAiAnalysis | null = null;
    if (isMetal) {
      try {
        const isGold = data.assetType === 'GOLD' || cleanSymbol === 'XAU';
        const metalQuote = await GoldApiService.getMetalPrice(isGold ? 'XAU' : 'XAG', alertCurrency);
        const ai = await MetalAnalysisAiService.analyzeMetal({
          metal: isGold ? 'GOLD' : 'SILVER',
          symbol: isGold ? 'XAU' : 'XAG',
          price: currentPriceInfo.price,
          priceGram24k: metalQuote.priceGram24k,
          priceGram22k: metalQuote.priceGram22k,
          change: currentPriceInfo.change,
          percentChange: currentPriceInfo.percentChange,
          high: currentPriceInfo.high,
          low: currentPriceInfo.low,
          currency: alertCurrency,
          intention: resolvedIntention,
          targetPrice: data.targetPrice
        });

        aiAnalysis = {
          trend: ai.trend,
          summary: ai.summary,
          explanation: ai.explanation,
          recommendation: ai.recommendation,
          educationalTakeaway: ai.educationalTakeaway,
          analyzedAt: ai.analyzedAt
        };
      } catch (aiErr) {
        console.warn('[Market Monitoring] AI analysis notice during alert creation:', aiErr);
      }
    }

    // Check if the condition is already met upon creation
    let isAlreadyTriggered = false;
    let notificationMsg: string | null = null;
    const currSym = alertCurrency === 'INR' ? '₹' : (alertCurrency === 'EUR' ? '€' : (alertCurrency === 'GBP' ? '£' : '$'));
    if (resolvedCondition === 'ABOVE' && currentPriceInfo.price >= data.targetPrice) {
      isAlreadyTriggered = true;
      if (resolvedIntention === 'MONITOR_GROWTH') {
        notificationMsg = `📈 Investment Target Hit: ${assetName} (${cleanSymbol}) reached ${currSym}${currentPriceInfo.price.toLocaleString('en-IN')} (Target: ${currSym}${data.targetPrice.toLocaleString('en-IN')}).`;
      } else {
        notificationMsg = `🔔 Alert Triggered: ${assetName} (${cleanSymbol}) rose above ${currSym}${data.targetPrice.toLocaleString('en-IN')}! Current price is ${currSym}${currentPriceInfo.price.toLocaleString('en-IN')}.`;
      }
    } else if (resolvedCondition === 'BELOW' && currentPriceInfo.price <= data.targetPrice) {
      isAlreadyTriggered = true;
      if (resolvedIntention === 'BUY_ON_FALL') {
        notificationMsg = `🟢 Buying Opportunity: ${assetName} (${cleanSymbol}) dipped to ${currSym}${currentPriceInfo.price.toLocaleString('en-IN')} (Buy Target: ${currSym}${data.targetPrice.toLocaleString('en-IN')}).`;
      } else {
        notificationMsg = `🔔 Alert Triggered: ${assetName} (${cleanSymbol}) fell below ${currSym}${data.targetPrice.toLocaleString('en-IN')}! Current price is ${currSym}${currentPriceInfo.price.toLocaleString('en-IN')}.`;
      }
    }

    const alert = await PriceAlert.create({
      userId: userObjectId,
      assetType: data.assetType,
      symbol: cleanSymbol,
      assetName,
      targetPrice: data.targetPrice,
      currency: alertCurrency,
      condition: resolvedCondition,
      intention: resolvedIntention,
      initialPrice: currentPriceInfo.price,
      currentPrice: currentPriceInfo.price,
      status: isAlreadyTriggered ? 'TRIGGERED' : 'ACTIVE',
      triggeredAt: isAlreadyTriggered ? new Date() : null,
      triggeredPrice: isAlreadyTriggered ? currentPriceInfo.price : null,
      notificationMessage: notificationMsg,
      isRead: false,
      notificationSent: false,
      notificationSentAt: null,
      notes: data.notes || null,
      aiAnalysis
    });

    // If already met on creation, immediately send a push notification
    if (isAlreadyTriggered) {
      await this.notifyAlertTriggered(alert, currentPriceInfo.price);
    }

    return alert;
  }

  /**
   * Gets all price alerts configured by the user.
   */
  static async getUserAlerts(userId: string): Promise<{
    active: IPriceAlert[];
    triggered: IPriceAlert[];
    disabled: IPriceAlert[];
    all: IPriceAlert[];
  }> {
    const userObjectId = new mongoose.Types.ObjectId(userId);
    const alerts = await PriceAlert.find({ userId: userObjectId }).sort({ createdAt: -1 });

    const active = alerts.filter(a => a.status === 'ACTIVE');
    const triggered = alerts.filter(a => a.status === 'TRIGGERED');
    const disabled = alerts.filter(a => a.status === 'DISABLED');

    return {
      active,
      triggered,
      disabled,
      all: alerts
    };
  }

  /**
   * Toggles an alert between ACTIVE and DISABLED.
   */
  static async toggleAlert(userId: string, alertId: string): Promise<IPriceAlert | null> {
    const userObjectId = new mongoose.Types.ObjectId(userId);
    const alert = await PriceAlert.findOne({ _id: alertId, userId: userObjectId });
    if (!alert) return null;

    if (alert.status === 'ACTIVE') {
      alert.status = 'DISABLED';
    } else {
      alert.status = 'ACTIVE';
      alert.triggeredAt = null;
      alert.triggeredPrice = null;
      alert.notificationMessage = null;
      alert.notificationSent = false;
      alert.notificationSentAt = null;
    }

    await alert.save();
    return alert;
  }

  /**
   * Deletes a price alert.
   */
  static async deleteAlert(userId: string, alertId: string): Promise<boolean> {
    const userObjectId = new mongoose.Types.ObjectId(userId);
    const res = await PriceAlert.deleteOne({ _id: alertId, userId: userObjectId });
    return res.deletedCount > 0;
  }

  /**
   * Marks a triggered alert notification as read.
   */
  static async markAlertAsRead(userId: string, alertId: string): Promise<IPriceAlert | null> {
    const userObjectId = new mongoose.Types.ObjectId(userId);
    return await PriceAlert.findOneAndUpdate(
      { _id: alertId, userId: userObjectId },
      { $set: { isRead: true } },
      { new: true }
    );
  }

  /**
   * Continuous Monitoring & Alert Evaluation Engine:
   * Evaluates all ACTIVE alerts against real-time market prices.
   * If an alert condition is met, updates status to TRIGGERED and generates notification.
   */
  static async evaluateAlerts(): Promise<{
    evaluatedCount: number;
    triggeredCount: number;
    triggeredAlerts: IPriceAlert[];
  }> {
    const activeAlerts = await PriceAlert.find({ status: 'ACTIVE' });
    if (activeAlerts.length === 0) {
      return { evaluatedCount: 0, triggeredCount: 0, triggeredAlerts: [] };
    }

    // Collect unique assets to avoid duplicate credit consumption
    const uniqueAssets = new Map<string, { assetType: AssetType; symbol: string; currency: string }>();
    activeAlerts.forEach(a => {
      const isMetal = a.assetType === 'GOLD' || a.symbol === 'XAU' || a.assetType === 'SILVER' || a.symbol === 'XAG';
      const effectiveCurr = isMetal ? 'INR' : (a.currency || 'USD');
      const key = `${a.assetType}:${a.symbol}:${effectiveCurr}`;
      if (!uniqueAssets.has(key)) {
        uniqueAssets.set(key, { assetType: a.assetType, symbol: a.symbol, currency: effectiveCurr });
      }
    });

    // Fetch current prices for each unique asset
    const priceMap = new Map<string, number>();
    for (const [key, asset] of uniqueAssets.entries()) {
      try {
        const info = await this.getAssetPrice(asset.assetType, asset.symbol, asset.currency);
        priceMap.set(key, info.price);
      } catch (err) {
        console.warn(`[Alert Evaluation] Error fetching price for ${key}:`, err);
      }
    }

    const newlyTriggered: IPriceAlert[] = [];

    // Evaluate each active alert against the retrieved price
    for (const alert of activeAlerts) {
      const isMetal = alert.assetType === 'GOLD' || alert.symbol === 'XAU' || alert.assetType === 'SILVER' || alert.symbol === 'XAG';
      const effectiveCurr = isMetal ? 'INR' : (alert.currency || 'USD');
      if (isMetal && alert.currency !== 'INR') {
        alert.currency = 'INR';
        alert.assetName = alert.assetName.replace(/\/USD\)/g, '/INR)').replace(/\(USD\)/g, '(INR)');
      }
      const key = `${alert.assetType}:${alert.symbol}:${effectiveCurr}`;
      const currentPrice = priceMap.get(key);
      if (currentPrice === undefined) continue;

      alert.currentPrice = currentPrice;

      let isTriggered = false;
      let notificationMsg = '';
      const currSym = alert.currency === 'INR' ? '₹' : (alert.currency === 'EUR' ? '€' : (alert.currency === 'GBP' ? '£' : '$'));

      if (alert.condition === 'ABOVE' && currentPrice >= alert.targetPrice) {
        isTriggered = true;
        if (alert.intention === 'MONITOR_GROWTH') {
          notificationMsg = `📈 Investment Target Hit: ${alert.assetName} (${alert.symbol}) reached ${currSym}${currentPrice.toLocaleString('en-IN')} (Target: ${currSym}${alert.targetPrice.toLocaleString('en-IN')}).`;
        } else {
          notificationMsg = `🔔 Alert Triggered: ${alert.assetName} (${alert.symbol}) rose above ${currSym}${alert.targetPrice.toLocaleString('en-IN')}! Current price is ${currSym}${currentPrice.toLocaleString('en-IN')}.`;
        }
      } else if (alert.condition === 'BELOW' && currentPrice <= alert.targetPrice) {
        isTriggered = true;
        if (alert.intention === 'BUY_ON_FALL') {
          notificationMsg = `🟢 Buying Opportunity: ${alert.assetName} (${alert.symbol}) dipped to ${currSym}${currentPrice.toLocaleString('en-IN')} (Buy Target: ${currSym}${alert.targetPrice.toLocaleString('en-IN')}).`;
        } else {
          notificationMsg = `🔔 Alert Triggered: ${alert.assetName} (${alert.symbol}) fell below ${currSym}${alert.targetPrice.toLocaleString('en-IN')}! Current price is ${currSym}${currentPrice.toLocaleString('en-IN')}.`;
        }
      }

      if (!isTriggered) {
        await alert.save();
        continue;
      }

      // Atomic ACTIVE -> TRIGGERED transition: if another evaluation run (or server instance)
      // already triggered this alert, this run does nothing, so the user is notified once.
      const triggered = await PriceAlert.findOneAndUpdate(
        { _id: alert._id, status: 'ACTIVE' },
        {
          $set: {
            status: 'TRIGGERED',
            triggeredAt: new Date(),
            triggeredPrice: currentPrice,
            currentPrice,
            currency: alert.currency,
            assetName: alert.assetName,
            notificationMessage: notificationMsg,
            isRead: false
          }
        },
        { new: true }
      );
      if (!triggered) continue;

      newlyTriggered.push(triggered);

      // Push notification (deduplicated per trigger, retried automatically on failure)
      if (!triggered.notificationSent) {
        await this.notifyAlertTriggered(triggered, currentPrice);
      }
    }

    return {
      evaluatedCount: activeAlerts.length,
      triggeredCount: newlyTriggered.length,
      triggeredAlerts: newlyTriggered
    };
  }

  /**
   * Sends the "alert triggered" push notification for a price alert and records it on the alert.
   * Never throws: failures are logged and push delivery is retried by the notification queue.
   */
  static async notifyAlertTriggered(alert: IPriceAlert, currentPrice: number): Promise<boolean> {
    try {
      const curr = alert.currency === 'INR' ? '₹' : alert.currency === 'EUR' ? '€' : alert.currency === 'GBP' ? '£' : '$';
      const locale = alert.currency === 'INR' ? 'en-IN' : 'en-US';
      const fmt = (n: number) => n.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const intention = alert.intention || (alert.condition === 'BELOW' ? 'BUY_ON_FALL' : 'MONITOR_GROWTH');

      let title: string;
      if (intention === 'BUY_ON_FALL') {
        title = `🟢 Buying opportunity: ${alert.symbol} at ${curr}${fmt(currentPrice)}`;
      } else if (intention === 'MONITOR_GROWTH') {
        title = `📈 Target hit: ${alert.symbol} at ${curr}${fmt(currentPrice)}`;
      } else {
        title = `🎯 Price alert: ${alert.symbol} ${alert.condition === 'ABOVE' ? 'above' : 'below'} ${curr}${fmt(alert.targetPrice)}`;
      }

      const direction = alert.condition === 'ABOVE' ? 'rose to or above' : 'fell to or below';
      let body = `${alert.assetName} ${direction} your target of ${curr}${fmt(alert.targetPrice)}. Current price: ${curr}${fmt(currentPrice)}.`;
      if (alert.aiAnalysis?.summary) {
        body += ` AI: ${alert.aiAnalysis.summary}`;
      }

      const triggeredAt = alert.triggeredAt || new Date();
      const result = await NotificationService.notify({
        userId: alert.userId,
        type: 'PRICE_ALERT',
        title,
        body,
        data: {
          alertId: String(alert._id),
          symbol: alert.symbol,
          assetType: alert.assetType,
          targetPrice: alert.targetPrice,
          triggeredPrice: currentPrice,
          currency: alert.currency
        },
        dedupeKey: `price:${alert._id}:${triggeredAt.getTime()}`
      });

      if (result.status === 'CREATED' || result.status === 'DUPLICATE') {
        await PriceAlert.updateOne(
          { _id: alert._id },
          { $set: { notificationSent: true, notificationSentAt: new Date() } }
        );
        alert.notificationSent = true;
        alert.notificationSentAt = new Date();
        return true;
      }
      return false;
    } catch (err: any) {
      console.error(`[Price Alert] Failed to create notification for alert ${alert._id}:`, err?.message || err);
      return false;
    }
  }
}
