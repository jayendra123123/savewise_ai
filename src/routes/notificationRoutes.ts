import { Router } from 'express';
import { NotificationController } from '../controllers/notificationController';
import { requireAuth } from '../middleware/authMiddleware';

const router = Router();

router.use(requireAuth);

// Preferences
router.get('/preferences', NotificationController.getPreferences);
router.put('/preferences', NotificationController.updatePreferences);

// Device token management
router.get('/devices', NotificationController.listDevices);
router.post('/devices', NotificationController.registerDevice);
router.delete('/devices/:deviceId', NotificationController.unregisterDevice);

// Test push
router.post('/test', NotificationController.sendTest);

// History & read state
router.get('/', NotificationController.list);
router.get('/unread-count', NotificationController.unreadCount);
router.get('/phone-alerts', NotificationController.phoneAlerts);
router.patch('/read-all', NotificationController.markAllRead);
router.delete('/read/all', NotificationController.clearRead);
router.patch('/:id/read', NotificationController.markRead);
router.patch('/:id/unread', NotificationController.markUnread);
router.delete('/:id', NotificationController.remove);

export default router;
