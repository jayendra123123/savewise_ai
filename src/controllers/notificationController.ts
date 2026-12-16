import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from '../middleware/authMiddleware';
import { NotificationService } from '../services/notificationService';
import { DeviceTokenService } from '../services/deviceTokenService';
import {
  registerDeviceSchema,
  unregisterDeviceSchema,
  updatePreferencesSchema,
  testNotificationSchema,
  listNotificationsQuerySchema
} from '../validators/notificationValidators';
import { sendSuccess, sendError } from '../utils/apiResponse';

export class NotificationController {
  static async phoneAlerts(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      res.set('Cache-Control', 'no-store');
      sendSuccess(res, await NotificationService.listPhoneAlerts(req.user!.userId));
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/notifications?page=&limit=&unreadOnly=&type= */
  static async list(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const query = listNotificationsQuerySchema.parse(req.query);
      const result = await NotificationService.listNotifications(req.user!.userId, query);
      sendSuccess(res, result, 'Notifications retrieved successfully');
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/notifications/unread-count */
  static async unreadCount(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const count = await NotificationService.getUnreadCount(req.user!.userId);
      sendSuccess(res, { unreadCount: count });
    } catch (err) {
      next(err);
    }
  }

  /** PATCH /api/notifications/:id/read */
  static async markRead(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const updated = await NotificationService.markAsRead(req.user!.userId, req.params.id);
      if (!updated) {
        sendError(res, 'Notification not found', 404);
        return;
      }
      sendSuccess(res, updated, 'Notification marked as read');
    } catch (err) {
      next(err);
    }
  }

  /** PATCH /api/notifications/:id/unread */
  static async markUnread(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const updated = await NotificationService.markAsUnread(req.user!.userId, req.params.id);
      if (!updated) {
        sendError(res, 'Notification not found', 404);
        return;
      }
      sendSuccess(res, updated, 'Notification marked as unread');
    } catch (err) {
      next(err);
    }
  }

  /** PATCH /api/notifications/read-all */
  static async markAllRead(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const count = await NotificationService.markAllAsRead(req.user!.userId);
      sendSuccess(res, { updatedCount: count }, `${count} notification(s) marked as read`);
    } catch (err) {
      next(err);
    }
  }

  /** DELETE /api/notifications/:id */
  static async remove(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const deleted = await NotificationService.deleteNotification(req.user!.userId, req.params.id);
      if (!deleted) {
        sendError(res, 'Notification not found', 404);
        return;
      }
      sendSuccess(res, { id: req.params.id }, 'Notification deleted');
    } catch (err) {
      next(err);
    }
  }

  /** DELETE /api/notifications/read/all */
  static async clearRead(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const count = await NotificationService.clearRead(req.user!.userId);
      sendSuccess(res, { deletedCount: count }, `${count} read notification(s) cleared`);
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/notifications/preferences */
  static async getPreferences(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const prefs = await NotificationService.getPreferences(req.user!.userId);
      sendSuccess(res, prefs);
    } catch (err) {
      next(err);
    }
  }

  /** PUT /api/notifications/preferences */
  static async updatePreferences(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const updates = updatePreferencesSchema.parse(req.body);
      const prefs = await NotificationService.updatePreferences(req.user!.userId, updates);
      sendSuccess(res, prefs, 'Notification preferences updated');
    } catch (err) {
      next(err);
    }
  }

  /** POST /api/notifications/devices */
  static async registerDevice(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const input = registerDeviceSchema.parse(req.body);
      const device = await DeviceTokenService.registerDevice(req.user!.userId, input);
      sendSuccess(res, device, 'Device registered for push notifications', 201);
    } catch (err) {
      next(err);
    }
  }

  /** DELETE /api/notifications/devices/:deviceId */
  static async unregisterDevice(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const { deviceId } = unregisterDeviceSchema.parse(req.params);
      const removed = await DeviceTokenService.unregisterDevice(req.user!.userId, deviceId);
      sendSuccess(res, { removed }, removed ? 'Device unregistered' : 'Device was not registered');
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/notifications/devices */
  static async listDevices(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const devices = await DeviceTokenService.listDevices(req.user!.userId);
      sendSuccess(res, devices);
    } catch (err) {
      next(err);
    }
  }

  /** POST /api/notifications/test - sends a test push (limited to one per minute) */
  static async sendTest(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const { deviceId } = testNotificationSchema.parse(req.body ?? {});
      const minuteBucket = new Date().toISOString().slice(0, 16);
      const result = await NotificationService.notify({
        userId: req.user!.userId,
        type: 'SYSTEM',
        title: '🔔 SaveWise test notification',
        body: 'Push notifications are working on this device.',
        dedupeKey: `system:test:${minuteBucket}`,
        ignoreCategoryPreference: true,
        targetDeviceId: deviceId
      });

      if (result.status === 'DUPLICATE') {
        sendError(res, 'A test notification was already sent this minute. Please wait a moment.', 429);
        return;
      }
      if (result.status !== 'CREATED') {
        sendError(res, 'Test notification could not be created', 400);
        return;
      }
      sendSuccess(
        res,
        { notification: result.notification, deliveryStatus: result.notification.delivery.status },
        'Test notification sent'
      );
    } catch (err) {
      next(err);
    }
  }
}
