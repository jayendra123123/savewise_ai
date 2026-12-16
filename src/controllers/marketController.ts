import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from '../middleware/authMiddleware';
import { MarketMonitoringService } from '../services/marketMonitoringService';
import { sendSuccess } from '../utils/apiResponse';
import { AssetType, AlertCondition } from '../models/PriceAlert';

export class MarketController {
  /**
   * GET /api/market/usage
   * Returns current UTC Twelve Data usage, limit status, and monitoring info.
   */
  static async getUsage(
    _req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const usage = await MarketMonitoringService.getUsageMetrics();
      sendSuccess(res, usage, 'Twelve Data usage metrics retrieved');
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /api/market/watchlist
   * Returns live/cached prices for Gold, Silver, and popular stocks.
   */
  static async getWatchlist(
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const symbolsParam = req.query.symbols as string;
      const customSymbols = symbolsParam ? symbolsParam.split(',').map(s => s.trim()).filter(Boolean) : undefined;
      const watchlist = await MarketMonitoringService.getWatchlistPrices(customSymbols);
      const allAssets = [...(watchlist.metals || []), ...(watchlist.stocks || [])];
      sendSuccess(res, { ...watchlist, assets: allAssets }, 'Market watchlist retrieved');
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /api/market/stocks
   * Returns all available stocks supported by Twelve Data with search, exchange filter & pagination.
   */
  static async getStocks(
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const search = (req.query.search as string) || undefined;
      const exchange = (req.query.exchange as string) || undefined;
      const country = (req.query.country as string) || undefined;
      const page = req.query.page ? parseInt(req.query.page as string, 10) : 1;
      const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 20;

      const result = await MarketMonitoringService.getAvailableStocks({
        search,
        exchange,
        country,
        page,
        limit
      });

      sendSuccess(res, result, 'Twelve Data stocks retrieved successfully');
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /api/market/price?symbol=AAPL&assetType=STOCK
   */
  static async getPrice(
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const symbol = (req.query.symbol as string) || 'AAPL';
      const assetType = ((req.query.assetType as string) || 'STOCK').toUpperCase() as AssetType;
      const currency = (req.query.currency as string) || 'USD';

      const price = await MarketMonitoringService.getAssetPrice(assetType, symbol, currency);
      sendSuccess(res, price, 'Asset price retrieved');
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /api/market/alerts
   * Returns user's active, triggered, and disabled alerts.
   */
  static async getAlerts(
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const alerts = await MarketMonitoringService.getUserAlerts(req.user!.userId);
      sendSuccess(
        res,
        {
          ...alerts,
          alerts: alerts.all,
          activeCount: alerts.active.length,
          triggeredCount: alerts.triggered.length
        },
        'Price alerts retrieved'
      );
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /api/market/metal-analysis
   * Returns live Gold or Silver prices coupled with AI trend analysis.
   */
  static async getMetalAnalysis(
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const metalParam = ((req.query.metal as string) || 'GOLD').toUpperCase();
      const metal: 'GOLD' | 'SILVER' = metalParam === 'SILVER' || metalParam === 'XAG' ? 'SILVER' : 'GOLD';
      const currency = (req.query.currency as string) || 'INR';

      const analysis = await MarketMonitoringService.getMetalAnalysis(metal, currency);
      sendSuccess(res, analysis, `${metal} market data & AI analysis retrieved`);
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/market/alerts
   * Creates a new user price alert with user intention & AI insights.
   */
  static async createAlert(
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const { assetType, symbol, assetName, targetPrice, condition, intention, currency, notes } = req.body;

      if (!symbol || !targetPrice) {
        res.status(400).json({
          success: false,
          error: 'Symbol and targetPrice are required.'
        });
        return;
      }

      const numTarget = parseFloat(targetPrice);
      if (isNaN(numTarget) || numTarget <= 0) {
        res.status(400).json({
          success: false,
          error: 'Target price must be a valid positive number.'
        });
        return;
      }

      let cleanCondition: AlertCondition = 'ABOVE';
      if (condition) {
        cleanCondition = condition.toUpperCase() as AlertCondition;
        if (!['ABOVE', 'BELOW'].includes(cleanCondition)) {
          res.status(400).json({
            success: false,
            error: 'Condition must be either ABOVE or BELOW.'
          });
          return;
        }
      } else if (intention === 'BUY_ON_FALL') {
        cleanCondition = 'BELOW';
      } else if (intention === 'MONITOR_GROWTH') {
        cleanCondition = 'ABOVE';
      }

      const cleanAssetType = (assetType ? assetType.toUpperCase() : 'STOCK') as AssetType;

      const alert = await MarketMonitoringService.createAlert(req.user!.userId, {
        assetType: cleanAssetType,
        symbol,
        assetName,
        targetPrice: numTarget,
        condition: cleanCondition,
        intention,
        currency: currency || 'USD',
        notes
      });

      sendSuccess(res, alert, 'Price alert created successfully', 201);
    } catch (err) {
      next(err);
    }
  }

  /**
   * PUT /api/market/alerts/:id/toggle
   */
  static async toggleAlert(
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const { id } = req.params;
      const updated = await MarketMonitoringService.toggleAlert(req.user!.userId, id);

      if (!updated) {
        res.status(404).json({ success: false, error: 'Alert not found' });
        return;
      }

      sendSuccess(res, updated, `Alert ${updated.status === 'ACTIVE' ? 'activated' : 'disabled'}`);
    } catch (err) {
      next(err);
    }
  }

  /**
   * DELETE /api/market/alerts/:id
   */
  static async deleteAlert(
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const { id } = req.params;
      const deleted = await MarketMonitoringService.deleteAlert(req.user!.userId, id);

      if (!deleted) {
        res.status(404).json({ success: false, error: 'Alert not found' });
        return;
      }

      sendSuccess(res, { deleted: true }, 'Alert deleted successfully');
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/market/alerts/evaluate
   * Triggers evaluation of active alerts against real-time prices.
   */
  static async evaluateAlerts(
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const result = await MarketMonitoringService.evaluateAlerts();
      const userAlerts = await MarketMonitoringService.getUserAlerts(req.user!.userId);
      const usage = await MarketMonitoringService.getUsageMetrics();
      sendSuccess(
        res,
        {
          ...result,
          alerts: userAlerts.all,
          usage
        },
        'Alerts evaluated successfully'
      );
    } catch (err) {
      next(err);
    }
  }
}
