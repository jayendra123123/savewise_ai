import { Request, RequestHandler, Router } from 'express';
import { AuthenticatedRequest } from '../middleware/authMiddleware';
import { DailyLogService } from '../services/dailyLogService';
import { sendError, sendSuccess } from '../utils/apiResponse';
import { calendarDateSchema, createRepeatSchema, dailySheetSchema, repeatDetailsSchema } from '../validators/todoValidators';

const router = Router();
const account = (req: Request) => (req as AuthenticatedRequest).user!.userId;
const date = (req: Request) => calendarDateSchema.parse(req.params.date);

const handle = (fn: (req: Request) => Promise<unknown>, status = 200): RequestHandler =>
  async (req, res, next) => {
    try {
      const result = await fn(req);
      if (result === null) {
        sendError(res, 'Daily repeat not found.', 404);
        return;
      }
      sendSuccess(res, result, undefined, status);
    } catch (err) {
      next(err);
    }
  };

router.get('/daily/:date', handle((req) => DailyLogService.get(account(req), date(req))));
router.put('/daily/:date', handle((req) => DailyLogService.save(account(req), date(req), dailySheetSchema.parse(req.body))));
router.delete('/daily/:date', handle((req) => DailyLogService.clear(account(req), date(req))));
router.post('/repeats', handle((req) => DailyLogService.createRepeat(account(req), createRepeatSchema.parse(req.body)), 201));
router.put('/repeats/:id', handle((req) => DailyLogService.changeRepeat(account(req), req.params.id, repeatDetailsSchema.parse(req.body))));
router.delete('/repeats/:id', handle((req) => DailyLogService.changeRepeat(account(req), req.params.id)));

export default router;
