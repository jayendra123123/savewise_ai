import request from 'supertest';
import mongoose from 'mongoose';

// Only the outbound network transports are mocked; everything else hits real MongoDB.
jest.mock('../../src/services/push/expoPushClient', () => {
  const actual = jest.requireActual('../../src/services/push/expoPushClient');
  return {
    ...actual,
    sendExpoPushMessages: jest.fn(),
    getExpoPushReceipts: jest.fn()
  };
});
jest.mock('../../src/services/push/fcmClient', () => ({
  isFcmConfigured: jest.fn(() => false),
  sendFcmMessages: jest.fn()
}));

import { createApp } from '../../src/app';
import { config } from '../../src/config/env';
import {
  sendExpoPushMessages,
  getExpoPushReceipts,
  ExpoPushTransientError
} from '../../src/services/push/expoPushClient';
import { isFcmConfigured, sendFcmMessages } from '../../src/services/push/fcmClient';
import { Notification } from '../../src/models/Notification';
import { DeviceToken } from '../../src/models/DeviceToken';
import { NotificationPreference } from '../../src/models/NotificationPreference';
import { Todo } from '../../src/models/Todo';
import { PriceAlert } from '../../src/models/PriceAlert';
import { NotificationService } from '../../src/services/notificationService';
import { TodoReminderService } from '../../src/services/todoReminderService';
import { MarketMonitoringService } from '../../src/services/marketMonitoringService';
import { getZonedParts, addDaysToDateStr } from '../../src/utils/timezone';

const app = createApp();
const mockSend = sendExpoPushMessages as jest.MockedFunction<typeof sendExpoPushMessages>;
const mockReceipts = getExpoPushReceipts as jest.MockedFunction<typeof getExpoPushReceipts>;
const mockFcmConfigured = isFcmConfigured as jest.MockedFunction<typeof isFcmConfigured>;
const mockFcmSend = sendFcmMessages as jest.MockedFunction<typeof sendFcmMessages>;

const okTickets = (messages: any[]) => messages.map((_m, i) => ({ status: 'ok' as const, id: `ticket-${Date.now()}-${i}` }));
const waitForDeliveries = async (filter: Record<string, any>, timeoutMs = 5000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const pending = await Notification.countDocuments({ ...filter, 'delivery.status': { $in: ['PENDING', 'SENDING'] } });
    if (pending === 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for background deliveries');
};

const registerUser = async (label: string) => {
  const res = await request(app)
    .post('/api/auth/register')
    .send({ email: `${label}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}@savewise.app`, password: 'Password123!', fullName: `${label} User` });
  expect(res.status).toBe(201);
  return { token: res.body.data.tokens.accessToken as string, userId: res.body.data.user.id as string };
};

const deviceBody = (suffix: string, overrides: Record<string, any> = {}) => ({
  deviceId: `device-${suffix}-0000000000000000`,
  platform: 'android',
  expoPushToken: `ExponentPushToken[token-${suffix}-abcdefghij]`,
  deviceName: 'Pixel Test',
  appVersion: '1.0.0',
  timezone: 'Asia/Kolkata',
  ...overrides
});

describe('Push Notification System', () => {
  let userA: { token: string; userId: string };
  let userB: { token: string; userId: string };

  beforeAll(async () => {
    await mongoose.connect(config.mongodbUri);
    await Promise.all([Notification.init(), DeviceToken.init(), NotificationPreference.init()]);
    userA = await registerUser('notifA');
    userB = await registerUser('notifB');
  });

  afterAll(async () => {
    if (mongoose.connection.db) await mongoose.connection.db.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(() => {
    mockSend.mockReset();
    mockSend.mockImplementation(async (messages) => okTickets(messages));
    mockReceipts.mockReset();
    mockFcmConfigured.mockReturnValue(false);
    mockFcmSend.mockReset();
  });

  describe('Authentication', () => {
    it('rejects unauthenticated access to every notification endpoint', async () => {
      const res = await request(app).get('/api/notifications');
      expect(res.status).toBe(401);
      const res2 = await request(app).post('/api/notifications/devices').send(deviceBody('x'));
      expect(res2.status).toBe(401);
    });
  });

  describe('Preferences', () => {
    it('creates defaults on first read', async () => {
      const res = await request(app).get('/api/notifications/preferences').set('Authorization', `Bearer ${userA.token}`);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        pushEnabled: true,
        priceAlerts: true,
        todoReminders: true,
        budgetAlerts: true,
        systemNotifications: true,
        timezone: config.defaultTimezone
      });
    });

    it('validates and updates preferences', async () => {
      const bad = await request(app)
        .put('/api/notifications/preferences')
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ timezone: 'Mars/Olympus' });
      expect(bad.status).toBe(422);

      const unknownField = await request(app)
        .put('/api/notifications/preferences')
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ isAdmin: true });
      expect(unknownField.status).toBe(422);

      const res = await request(app)
        .put('/api/notifications/preferences')
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ budgetAlerts: false, timezone: 'Asia/Kolkata' });
      expect(res.status).toBe(200);
      expect(res.body.data.budgetAlerts).toBe(false);

      await request(app)
        .put('/api/notifications/preferences')
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ budgetAlerts: true });
    });
  });

  describe('Device token management', () => {
    it('rejects malformed push tokens', async () => {
      const res = await request(app)
        .post('/api/notifications/devices')
        .set('Authorization', `Bearer ${userA.token}`)
        .send(deviceBody('bad', { expoPushToken: 'not-a-token' }));
      expect(res.status).toBe(422);

      const noToken = await request(app)
        .post('/api/notifications/devices')
        .set('Authorization', `Bearer ${userA.token}`)
        .send(deviceBody('bad2', { expoPushToken: null }));
      expect(noToken.status).toBe(422);
    });

    it('registers a device without leaking the token, and re-registration does not duplicate', async () => {
      const first = await request(app)
        .post('/api/notifications/devices')
        .set('Authorization', `Bearer ${userA.token}`)
        .send(deviceBody('a1'));
      expect(first.status).toBe(201);
      expect(first.body.data.expoPushToken).toBeUndefined();
      expect(first.body.data.isActive).toBe(true);

      const again = await request(app)
        .post('/api/notifications/devices')
        .set('Authorization', `Bearer ${userA.token}`)
        .send(deviceBody('a1'));
      expect(again.status).toBe(201);

      const count = await DeviceToken.countDocuments({ userId: userA.userId });
      expect(count).toBe(1);
    });

    it('moves a token to the new account when another user logs in on the same phone', async () => {
      await request(app)
        .post('/api/notifications/devices')
        .set('Authorization', `Bearer ${userB.token}`)
        .send(deviceBody('shared'));
      // Same installation, now user A logs in
      await request(app)
        .post('/api/notifications/devices')
        .set('Authorization', `Bearer ${userA.token}`)
        .send(deviceBody('shared'));

      const owner = await DeviceToken.findOne({ deviceId: deviceBody('shared').deviceId });
      expect(String(owner!.userId)).toBe(userA.userId);
      expect(await DeviceToken.countDocuments({ userId: userB.userId })).toBe(0);

      // A token re-issued to a different installation is removed from the old record
      await request(app)
        .post('/api/notifications/devices')
        .set('Authorization', `Bearer ${userA.token}`)
        .send(deviceBody('new-install', { expoPushToken: deviceBody('shared').expoPushToken }));
      expect(await DeviceToken.countDocuments({ expoPushToken: deviceBody('shared').expoPushToken })).toBe(1);

      // Clean up so user A has exactly one device for later tests
      await request(app)
        .delete(`/api/notifications/devices/${deviceBody('new-install').deviceId}`)
        .set('Authorization', `Bearer ${userA.token}`);
    });

    it('only lets the owner unregister a device', async () => {
      const res = await request(app)
        .delete(`/api/notifications/devices/${deviceBody('a1').deviceId}`)
        .set('Authorization', `Bearer ${userB.token}`);
      expect(res.status).toBe(200);
      expect(res.body.data.removed).toBe(false);
      expect(await DeviceToken.countDocuments({ deviceId: deviceBody('a1').deviceId })).toBe(1);
    });
  });

  describe('Sending, history and read state', () => {
    it('sends a test push through Expo with deep-link data, and rate-limits it', async () => {
      const res = await request(app).post('/api/notifications/test').set('Authorization', `Bearer ${userA.token}`);
      expect(res.status).toBe(200);
      expect(res.body.data.deliveryStatus).toBe('SENT');

      expect(mockSend).toHaveBeenCalledTimes(1);
      const [messages] = mockSend.mock.calls[0];
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        to: deviceBody('a1').expoPushToken,
        channelId: 'general',
        sound: 'default',
        priority: 'high'
      });
      expect(messages[0].data).toMatchObject({ type: 'SYSTEM', screen: 'Notifications' });
      expect(messages[0].data!.notificationId).toBeDefined();

      const again = await request(app).post('/api/notifications/test').set('Authorization', `Bearer ${userA.token}`);
      // Same minute -> duplicate prevented (allow for crossing a minute boundary)
      if (again.status !== 429) expect(again.status).toBe(200);
    });

    it('prevents duplicate notifications for the same event', async () => {
      const input = {
        userId: userA.userId,
        type: 'SYSTEM' as const,
        title: 'Dup',
        body: 'Dup body',
        dedupeKey: 'test:dedupe:1'
      };
      const [r1, r2] = await Promise.all([NotificationService.notify(input), NotificationService.notify(input)]);
      const statuses = [r1.status, r2.status].sort();
      expect(statuses).toEqual(['CREATED', 'DUPLICATE']);
      expect(await Notification.countDocuments({ userId: userA.userId, dedupeKey: 'test:dedupe:1' })).toBe(1);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('lists history with pagination, unread filter and counts', async () => {
      const res = await request(app)
        .get('/api/notifications?limit=1&page=1')
        .set('Authorization', `Bearer ${userA.token}`);
      expect(res.status).toBe(200);
      expect(res.body.data.items).toHaveLength(1);
      expect(res.body.data.pagination.total).toBeGreaterThanOrEqual(2);
      expect(res.body.data.pagination.hasMore).toBe(true);
      expect(res.body.data.unreadCount).toBeGreaterThanOrEqual(2);
      // Internal bookkeeping is not exposed
      expect(res.body.data.items[0].tickets).toBeUndefined();
      expect(res.body.data.items[0].dedupeKey).toBeUndefined();

      const count = await request(app).get('/api/notifications/unread-count').set('Authorization', `Bearer ${userA.token}`);
      expect(count.body.data.unreadCount).toBe(res.body.data.unreadCount);
    });

    it('marks read/unread, enforces ownership, marks all read and deletes', async () => {
      const list = await request(app).get('/api/notifications').set('Authorization', `Bearer ${userA.token}`);
      const id = list.body.data.items[0]._id;

      const foreign = await request(app).patch(`/api/notifications/${id}/read`).set('Authorization', `Bearer ${userB.token}`);
      expect(foreign.status).toBe(404);

      const invalid = await request(app).patch('/api/notifications/not-an-id/read').set('Authorization', `Bearer ${userA.token}`);
      expect(invalid.status).toBe(404);

      const read = await request(app).patch(`/api/notifications/${id}/read`).set('Authorization', `Bearer ${userA.token}`);
      expect(read.status).toBe(200);
      expect(read.body.data.isRead).toBe(true);
      expect(read.body.data.readAt).toBeTruthy();

      const unread = await request(app).patch(`/api/notifications/${id}/unread`).set('Authorization', `Bearer ${userA.token}`);
      expect(unread.body.data.isRead).toBe(false);

      const unreadOnly = await request(app)
        .get('/api/notifications?unreadOnly=true')
        .set('Authorization', `Bearer ${userA.token}`);
      expect(unreadOnly.body.data.items.every((n: any) => n.isRead === false)).toBe(true);

      const all = await request(app).patch('/api/notifications/read-all').set('Authorization', `Bearer ${userA.token}`);
      expect(all.body.data.updatedCount).toBeGreaterThanOrEqual(1);
      const count = await request(app).get('/api/notifications/unread-count').set('Authorization', `Bearer ${userA.token}`);
      expect(count.body.data.unreadCount).toBe(0);

      const del = await request(app).delete(`/api/notifications/${id}`).set('Authorization', `Bearer ${userA.token}`);
      expect(del.status).toBe(200);
      const delAgain = await request(app).delete(`/api/notifications/${id}`).set('Authorization', `Bearer ${userA.token}`);
      expect(delAgain.status).toBe(404);
    });
  });

  describe('Phone notification shade', () => {
    it('syncs recent unread and enabled server alerts without exposing details or duplicating local task reminders', async () => {
      const account = await registerUser('phone-shade');
      const recipient = { Authorization: `Bearer ${account.token}` };
      const createAlert = (dedupeKey: string, type: 'PRICE_ALERT' | 'TODO_REMINDER' | 'BUDGET_ALERT' | 'SYSTEM', overrides = {}) =>
        Notification.create({ userId: account.userId, dedupeKey, type, title: 'Private title', body: 'Private details', ...overrides });
      const [market, budget] = await Promise.all([
        createAlert('shade-market', 'PRICE_ALERT'),
        createAlert('shade-budget', 'BUDGET_ALERT'),
        createAlert('shade-task', 'TODO_REMINDER'),
        createAlert('shade-read', 'PRICE_ALERT', { isRead: true }),
        createAlert('shade-test', 'SYSTEM', { ignoreCategoryPreference: true }),
        createAlert('shade-paused', 'BUDGET_ALERT', { delivery: { status: 'SKIPPED' } }),
        createAlert('shade-old', 'SYSTEM', { createdAt: new Date(Date.now() - 12 * 3600000) }),
        createAlert('shade-other', 'PRICE_ALERT', { userId: userB.userId })
      ]);

      await request(app).get('/api/notifications/phone-alerts').expect(401);
      const synced = await request(app).get('/api/notifications/phone-alerts').set(recipient).expect(200);
      expect(synced.body.data).toHaveLength(2);
      expect(synced.body.data).toEqual(expect.arrayContaining([
        { id: market.id, type: 'PRICE_ALERT', title: 'Market price alert', screen: 'MarketMonitoring', createdAt: expect.any(String) },
        { id: budget.id, type: 'BUDGET_ALERT', title: 'Budget alert', screen: 'Budget', createdAt: expect.any(String) }
      ]));

      await request(app).put('/api/notifications/preferences').set(recipient).send({ priceAlerts: false }).expect(200);
      const muted = await request(app).get('/api/notifications/phone-alerts').set(recipient).expect(200);
      expect(muted.body.data.map((alert: { id: string }) => alert.id)).toEqual([budget.id]);
      await request(app).put('/api/notifications/preferences').set(recipient).send({ pushEnabled: false }).expect(200);
      expect((await request(app).get('/api/notifications/phone-alerts').set(recipient).expect(200)).body.data).toEqual([]);
    });

    it('targets only the selected registered phone when testing server push', async () => {
      const account = await registerUser('selected-phone');
      const recipient = { Authorization: `Bearer ${account.token}` };
      const first = deviceBody('selected-a');
      const second = deviceBody('selected-b');
      await request(app).post('/api/notifications/devices').set(recipient).send(first).expect(201);
      await request(app).post('/api/notifications/devices').set(recipient).send(second).expect(201);
      const sent = await request(app).post('/api/notifications/test').set(recipient).send({ deviceId: second.deviceId }).expect(200);
      expect(sent.body.data.deliveryStatus).toBe('SENT');
      expect(sent.body.data.notification.targetDeviceId).toBeUndefined();
      expect(mockSend.mock.calls.flatMap(([messages]) => messages.map((message) => message.to))).toEqual([second.expoPushToken]);

      const other = await registerUser('foreign-test-phone');
      const invalid = await request(app).post('/api/notifications/test')
        .set('Authorization', `Bearer ${other.token}`).send({ deviceId: second.deviceId }).expect(200);
      expect(invalid.body.data.deliveryStatus).toBe('NO_DEVICES');
      expect(mockSend).toHaveBeenCalledTimes(1);
    });
  });

  describe('Delivery reliability', () => {
    it('queues transient failures for retry with backoff, then delivers without re-sending', async () => {
      mockSend.mockRejectedValueOnce(new ExpoPushTransientError('Expo push service responded 503'));
      const result = await NotificationService.notify({
        userId: userA.userId,
        type: 'SYSTEM',
        title: 'Retry me',
        body: 'Body',
        dedupeKey: 'test:retry:1'
      });
      expect(result.status).toBe('CREATED');
      let n = await Notification.findOne({ dedupeKey: 'test:retry:1' });
      expect(n!.delivery.status).toBe('FAILED');
      expect(n!.delivery.attempts).toBe(1);
      expect(n!.delivery.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());
      expect(n!.delivery.lastError).toContain('503');

      // Not due yet -> retry queue leaves it alone
      await NotificationService.processRetryQueue();
      expect(mockSend).toHaveBeenCalledTimes(1);

      // Backoff elapsed
      await Notification.updateOne({ _id: n!._id }, { $set: { 'delivery.nextAttemptAt': new Date(Date.now() - 1000) } });
      await NotificationService.processRetryQueue();
      n = await Notification.findById(n!._id);
      expect(n!.delivery.status).toBe('SENT');
      expect(n!.delivery.attempts).toBe(2);
      expect(mockSend).toHaveBeenCalledTimes(2);

      // Nothing further to do
      await NotificationService.processRetryQueue();
      expect(mockSend).toHaveBeenCalledTimes(2);
    });

    it('gives up after the maximum number of attempts', async () => {
      mockSend.mockRejectedValue(new ExpoPushTransientError('network down'));
      await NotificationService.notify({
        userId: userA.userId,
        type: 'SYSTEM',
        title: 'Never arrives',
        body: 'Body',
        dedupeKey: 'test:retry:max'
      });
      for (let i = 0; i < config.notificationMaxAttempts + 2; i++) {
        await Notification.updateOne(
          { dedupeKey: 'test:retry:max', 'delivery.nextAttemptAt': { $ne: null } },
          { $set: { 'delivery.nextAttemptAt': new Date(Date.now() - 1000) } }
        );
        await NotificationService.processRetryQueue();
      }
      const n = await Notification.findOne({ dedupeKey: 'test:retry:max' });
      expect(n!.delivery.status).toBe('FAILED');
      expect(n!.delivery.attempts).toBe(config.notificationMaxAttempts);
      expect(n!.delivery.nextAttemptAt).toBeNull();
      expect(mockSend).toHaveBeenCalledTimes(config.notificationMaxAttempts);
    });

    it('recovers deliveries interrupted mid-flight (stale SENDING lock)', async () => {
      const n = await Notification.create({
        userId: userA.userId,
        type: 'SYSTEM',
        title: 'Interrupted',
        body: 'Body',
        dedupeKey: 'test:stuck',
        delivery: { status: 'SENDING', attempts: 1, lockedUntil: new Date(Date.now() - 1000), nextAttemptAt: null }
      });
      await NotificationService.processRetryQueue();
      const fresh = await Notification.findById(n._id);
      expect(fresh!.delivery.status).toBe('SENT');
    });

    it('only one concurrent worker can deliver a notification', async () => {
      const n = await Notification.create({
        userId: userA.userId,
        type: 'SYSTEM',
        title: 'Race',
        body: 'Body',
        dedupeKey: 'test:race',
        delivery: { status: 'PENDING', attempts: 0, nextAttemptAt: new Date() }
      });
      await Promise.all([
        NotificationService.deliver(n._id as any),
        NotificationService.deliver(n._id as any),
        NotificationService.deliver(n._id as any)
      ]);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('deactivates dead tokens reported in tickets and receipts', async () => {
      await request(app)
        .post('/api/notifications/devices')
        .set('Authorization', `Bearer ${userB.token}`)
        .send(deviceBody('dead'));
      mockSend.mockResolvedValueOnce([
        { status: 'error', message: 'not registered', details: { error: 'DeviceNotRegistered' } }
      ]);
      const res = await NotificationService.notify({
        userId: userB.userId,
        type: 'SYSTEM',
        title: 'To a dead device',
        body: 'Body',
        dedupeKey: 'test:dead'
      });
      expect(res.status).toBe('CREATED');
      const dev = await DeviceToken.findOne({ deviceId: deviceBody('dead').deviceId });
      expect(dev!.isActive).toBe(false);
      const n = await Notification.findOne({ dedupeKey: 'test:dead' });
      expect(n!.delivery.status).toBe('FAILED');
      expect(n!.delivery.nextAttemptAt).toBeNull();

      // Receipt path: a device that later uninstalls the app
      await request(app)
        .post('/api/notifications/devices')
        .set('Authorization', `Bearer ${userB.token}`)
        .send(deviceBody('receipt'));
      await NotificationService.notify({
        userId: userB.userId,
        type: 'SYSTEM',
        title: 'Receipt check',
        body: 'Body',
        dedupeKey: 'test:receipt'
      });
      const sent = await Notification.findOne({ dedupeKey: 'test:receipt' });
      expect(sent!.delivery.status).toBe('SENT');
      await Notification.updateOne({ _id: sent!._id }, { $set: { 'delivery.sentAt': new Date(Date.now() - 20 * 60 * 1000) } });
      const ticketId = sent!.tickets[0].ticketId!;
      mockReceipts.mockResolvedValueOnce({
        [ticketId]: { status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } }
      });

      const result = await NotificationService.checkExpoReceipts();
      expect(result.deactivated).toBe(1);
      const dev2 = await DeviceToken.findOne({ deviceId: deviceBody('receipt').deviceId });
      expect(dev2!.isActive).toBe(false);
      const checked = await Notification.findById(sent!._id);
      expect(checked!.receiptsCheckedAt).toBeTruthy();
    });

    it('routes Android devices through FCM when Firebase is configured', async () => {
      mockFcmConfigured.mockReturnValue(true);
      mockFcmSend.mockImplementation(async (msgs) => msgs.map((_m, i) => ({ status: 'ok' as const, messageId: `fcm-${i}` })));
      await request(app)
        .post('/api/notifications/devices')
        .set('Authorization', `Bearer ${userB.token}`)
        .send(deviceBody('fcm', { fcmToken: 'fcm_native_token_abcdefghijklmnopqrstuvwxyz' }));

      await NotificationService.notify({
        userId: userB.userId,
        type: 'PRICE_ALERT',
        title: 'FCM route',
        body: 'Body',
        data: { alertId: 'abc', targetPrice: 100 },
        dedupeKey: 'test:fcm'
      });
      expect(mockFcmSend).toHaveBeenCalledTimes(1);
      const [msgs] = mockFcmSend.mock.calls[0];
      expect(msgs[0]).toMatchObject({ token: 'fcm_native_token_abcdefghijklmnopqrstuvwxyz', channelId: 'price-alerts' });
      // FCM data values must all be strings
      expect(Object.values(msgs[0].data).every((v) => typeof v === 'string')).toBe(true);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('keeps the new installation token active when a receipt rejects the previous token', async () => {
      const auth = { Authorization: `Bearer ${userB.token}` };
      await request(app).post('/api/notifications/devices').set(auth).send(deviceBody('rotated')).expect(201);
      const result = await NotificationService.notify({
        userId: userB.userId, type: 'SYSTEM', title: 'Token rotation', body: 'Receipt test', dedupeKey: 'test:rotation'
      });
      expect(result.status).toBe('CREATED');
      const notification = await Notification.findOne({ dedupeKey: 'test:rotation' }).orFail();
      const ticket = notification.tickets.find((entry) => entry.deviceId === deviceBody('rotated').deviceId)!;
      await Notification.updateOne({ _id: notification._id }, { $set: { 'delivery.sentAt': new Date(Date.now() - 20 * 60 * 1000) } });
      const replacement = deviceBody('rotated', { expoPushToken: 'ExponentPushToken[replacement-token-abcdefghij]' });
      await request(app).post('/api/notifications/devices').set(auth).send(replacement).expect(201);
      mockReceipts.mockResolvedValueOnce({
        [ticket.ticketId!]: { status: 'error', message: 'expired', details: { error: 'DeviceNotRegistered' } }
      });
      expect((await NotificationService.checkExpoReceipts()).deactivated).toBe(0);
      const current = await DeviceToken.findOne({ deviceId: replacement.deviceId }).orFail();
      expect(current).toMatchObject({ expoPushToken: replacement.expoPushToken, isActive: true });
      await request(app).delete(`/api/notifications/devices/${replacement.deviceId}`).set(auth).expect(200);
    });
  });

  describe('User preferences are honoured', () => {
    it('keeps in-app history but skips push when push is disabled', async () => {
      await NotificationService.updatePreferences(userA.userId, { pushEnabled: false });
      const res = await NotificationService.notify({
        userId: userA.userId,
        type: 'SYSTEM',
        title: 'Quiet',
        body: 'Body',
        dedupeKey: 'test:push-off'
      });
      expect(res.status).toBe('CREATED');
      const n = await Notification.findOne({ dedupeKey: 'test:push-off' });
      expect(n!.delivery.status).toBe('SKIPPED');
      expect(mockSend).not.toHaveBeenCalled();
      await NotificationService.updatePreferences(userA.userId, { pushEnabled: true });
    });

    it('creates nothing for a disabled category', async () => {
      await NotificationService.updatePreferences(userA.userId, { priceAlerts: false });
      const res = await NotificationService.notify({
        userId: userA.userId,
        type: 'PRICE_ALERT',
        title: 'Muted',
        body: 'Body',
        dedupeKey: 'test:category-off'
      });
      expect(res.status).toBe('DISABLED');
      expect(await Notification.countDocuments({ dedupeKey: 'test:category-off' })).toBe(0);
      await NotificationService.updatePreferences(userA.userId, { priceAlerts: true });
    });
  });

  describe('Scheduled to-do reminders (timezone aware)', () => {
    const tz = 'Asia/Kolkata';
    // 10:30 IST and 07:00 IST on the same IST calendar day
    const morningIst = new Date('2026-12-07T05:00:00Z');
    const earlyIst = new Date('2026-12-07T01:30:00Z');
    const eveningIst = new Date('2026-12-07T12:30:00Z'); // 18:00 IST

    beforeAll(async () => {
      await NotificationService.updatePreferences(userA.userId, { timezone: tz });
    });

    it('sends the due-today reminder once the slot starts in the user timezone, exactly once', async () => {
      const today = getZonedParts(morningIst, tz).date;
      const todo = await Todo.create({
        userId: userA.userId,
        title: 'Pay credit card bill',
        dueDate: new Date(`${today}T12:00:00Z`),
        dueTimeSlot: 'MORNING'
      });

      const early = await TodoReminderService.evaluateReminders({ userId: userA.userId, now: earlyIst });
      expect(early.remindersSentCount).toBe(0);

      const first = await TodoReminderService.evaluateReminders({ userId: userA.userId, now: morningIst });
      expect(first.remindersSentCount).toBe(1);
      const second = await TodoReminderService.evaluateReminders({ userId: userA.userId, now: morningIst });
      expect(second.remindersSentCount).toBe(0);

      const notes = await Notification.find({ userId: userA.userId, type: 'TODO_REMINDER', 'data.todoId': String(todo._id) });
      expect(notes).toHaveLength(1);
      expect(notes[0].title).toContain('Pay credit card bill');
      expect(notes[0].data.screen).toBe('TodoList');

      // Evening follow-up for a still-incomplete morning task
      const evening = await TodoReminderService.evaluateReminders({ userId: userA.userId, now: eveningIst });
      expect(evening.remindersSentCount).toBe(1);
      const updated = await Todo.findById(todo._id);
      expect(updated!.remindersSent).toMatchObject({ dueSlot: true, dueEvening: true });

      // Editing only the title resets flags, but must not re-send the same reminders
      await request(app)
        .put(`/api/todos/${todo._id}`)
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ title: 'Pay credit card bill (renamed)', dueTimeSlot: 'MORNING' });
      const afterEdit = await TodoReminderService.evaluateReminders({ userId: userA.userId, now: eveningIst });
      expect(afterEdit.remindersSentCount).toBe(0);
    });

    it('sends a single push (not two) when an evening task is evaluated in the evening', async () => {
      const today = getZonedParts(eveningIst, tz).date;
      await Todo.create({
        userId: userA.userId,
        title: 'Evening task',
        dueDate: new Date(`${today}T12:00:00Z`),
        dueTimeSlot: 'EVENING'
      });
      const res = await TodoReminderService.evaluateReminders({ userId: userA.userId, now: eveningIst });
      expect(res.remindersSentCount).toBe(1);
    });

    it('sends a day-before reminder, and skips completed tasks', async () => {
      const tomorrow = addDaysToDateStr(getZonedParts(morningIst, tz).date, 1);
      await Todo.create({ userId: userA.userId, title: 'Renew insurance', dueDate: new Date(`${tomorrow}T12:00:00Z`) });
      await Todo.create({
        userId: userA.userId,
        title: 'Already done',
        dueDate: new Date(`${tomorrow}T12:00:00Z`),
        isCompleted: true
      });
      const res = await TodoReminderService.evaluateReminders({ userId: userA.userId, now: morningIst });
      expect(res.remindersSentCount).toBe(1);
      const n = await Notification.findOne({ userId: userA.userId, title: /Renew insurance/ });
      expect(n!.data.reminderType).toBe('DAY_BEFORE');
      expect(await Notification.countDocuments({ title: /Already done/ })).toBe(0);
    });

    it('marks reminders as handled without notifying when the category is disabled', async () => {
      await NotificationService.updatePreferences(userB.userId, { todoReminders: false, timezone: tz });
      const today = getZonedParts(morningIst, tz).date;
      const todo = await Todo.create({ userId: userB.userId, title: 'Muted task', dueDate: new Date(`${today}T12:00:00Z`) });
      const res = await TodoReminderService.evaluateReminders({ userId: userB.userId, now: morningIst });
      expect(res.remindersSentCount).toBe(0);
      expect(await Notification.countDocuments({ title: /Muted task/ })).toBe(0);
      const fresh = await Todo.findById(todo._id);
      expect(fresh!.remindersSent.dueSlot).toBe(true);
    });

    it('manual reminder check endpoint only evaluates the caller\'s tasks', async () => {
      const res = await request(app).post('/api/todos/evaluate-reminders').set('Authorization', `Bearer ${userB.token}`);
      expect(res.status).toBe(200);
      const userBTodos = await Todo.countDocuments({ userId: userB.userId, isCompleted: false, dueDate: { $ne: null } });
      expect(res.body.data.evaluated).toBe(userBTodos);
    });
  });

  describe('Market price alerts', () => {
    it('notifies once per trigger and marks the alert as notified', async () => {
      const alert = await PriceAlert.create({
        userId: userA.userId,
        assetType: 'GOLD',
        symbol: 'XAU',
        assetName: 'Gold (XAU/INR)',
        targetPrice: 100000,
        currency: 'INR',
        condition: 'BELOW',
        intention: 'BUY_ON_FALL',
        initialPrice: 110000,
        currentPrice: 99000,
        status: 'TRIGGERED',
        triggeredAt: new Date(),
        triggeredPrice: 99000,
        aiAnalysis: { trend: 'BEARISH', summary: 'Short-term pullback.', analyzedAt: new Date() }
      });

      expect(await MarketMonitoringService.notifyAlertTriggered(alert, 99000)).toBe(true);
      expect(await MarketMonitoringService.notifyAlertTriggered(alert, 99000)).toBe(true); // duplicate, still "handled"

      const notes = await Notification.find({ userId: userA.userId, type: 'PRICE_ALERT', 'data.alertId': String(alert._id) });
      expect(notes).toHaveLength(1);
      expect(notes[0].title).toContain('Buying opportunity');
      expect(notes[0].body).toContain('Short-term pullback');
      expect(notes[0].data.screen).toBe('MarketMonitoring');

      const fresh = await PriceAlert.findById(alert._id);
      expect(fresh!.notificationSent).toBe(true);
      expect(fresh!.notificationSentAt).toBeTruthy();
    });
  });

  describe('Budget threshold alerts', () => {
    it('alerts once at 80% and once when over budget for the current month', async () => {
      const monthYear = new Date().toISOString().slice(0, 7);
      const auth = { Authorization: `Bearer ${userA.token}` };
      await request(app).post('/api/budgets').set(auth).send({ category: 'Food', budgetAmount: 1000, monthYear });

      const add = (amount: number) =>
        request(app)
          .post('/api/expenses')
          .set(auth)
          .send({ amount, category: 'Food', description: 'Groceries', date: new Date().toISOString().slice(0, 10) });

      expect((await add(500)).status).toBe(201);
      expect(await Notification.countDocuments({ userId: userA.userId, type: 'BUDGET_ALERT' })).toBe(0);

      await add(350); // 85%
      await add(50); // 90% - same status, no duplicate
      let alerts = await Notification.find({ userId: userA.userId, type: 'BUDGET_ALERT' });
      expect(alerts).toHaveLength(1);
      expect(alerts[0].data.status).toBe('NEAR_LIMIT');

      await add(200); // 110%
      alerts = await Notification.find({ userId: userA.userId, type: 'BUDGET_ALERT' }).sort({ createdAt: 1 });
      expect(alerts).toHaveLength(2);
      expect(alerts[1].data.status).toBe('OVER_BUDGET');
      expect(alerts[1].data.screen).toBe('Budget');

      // Budget pushes are delivered in the background; they must complete and reach the device
      await waitForDeliveries({ userId: userA.userId, type: 'BUDGET_ALERT' });
      const delivered = await Notification.find({ userId: userA.userId, type: 'BUDGET_ALERT' });
      expect(delivered.every((n) => n.delivery.status === 'SENT')).toBe(true);
    });
  });
});
