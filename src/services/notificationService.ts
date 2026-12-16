import mongoose, { Types } from 'mongoose';
import { createHash } from 'node:crypto';
import { config } from '../config/env';
import {
  Notification,
  INotification,
  IPushTicket,
  NotificationType,
  NOTIFICATION_TYPES
} from '../models/Notification';
import {
  NotificationPreference,
  INotificationPreference,
  PREFERENCE_FIELD_BY_TYPE
} from '../models/NotificationPreference';
import { DeviceToken, IDeviceToken } from '../models/DeviceToken';
import {
  sendExpoPushMessages,
  getExpoPushReceipts,
  ExpoPushMessage,
  EXPO_PERMANENT_TOKEN_ERRORS
} from './push/expoPushClient';
import { isFcmConfigured, sendFcmMessages, FcmMessage } from './push/fcmClient';
import { isValidTimezone } from '../utils/timezone';
import { Todo } from '../models/Todo';
import { DailyLogService } from './dailyLogService';

export interface NotifyInput {
  userId: string | Types.ObjectId;
  type: NotificationType;
  title: string;
  body: string;
  /** Extra payload delivered to the app (e.g. ids used for deep-linking) */
  data?: Record<string, any>;
  /**
   * Stable identifier of the logical event. The same (userId, dedupeKey) pair can only
   * ever produce one notification, which prevents duplicates across retries, scheduler
   * overlaps and multiple server instances.
   */
  dedupeKey: string;
  /** Deliver even if the user's category toggle is off (used for explicit test pushes) */
  ignoreCategoryPreference?: boolean;
  targetDeviceId?: string;
  /**
   * Push in the background instead of awaiting the network call (for latency-sensitive
   * request handlers). The notification is already persisted, so the retry queue covers failures.
   */
  deliverInBackground?: boolean;
  /** Leave the persisted notification for the scheduled delivery worker. */
  queueOnly?: boolean;
}

export type NotifyResult =
  | { status: 'CREATED'; notification: INotification }
  | { status: 'DUPLICATE' }
  | { status: 'DISABLED' };

export interface NotificationListOptions {
  page?: number;
  limit?: number;
  unreadOnly?: boolean;
  type?: NotificationType;
}

/** Android notification channels (must match the channels created by the mobile app) */
export const CHANNEL_BY_TYPE: Record<NotificationType, string> = {
  PRICE_ALERT: 'price-alerts',
  TODO_REMINDER: 'reminders',
  BUDGET_ALERT: 'budget-alerts',
  SYSTEM: 'general'
};

/** Screen the app opens when the notification is tapped */
export const SCREEN_BY_TYPE: Record<NotificationType, string> = {
  PRICE_ALERT: 'MarketMonitoring',
  TODO_REMINDER: 'TodoList',
  BUDGET_ALERT: 'Budget',
  SYSTEM: 'Notifications'
};

const LOCK_MS = 2 * 60 * 1000;
const RECEIPT_DELAY_MS = 15 * 60 * 1000;
const RECEIPT_WINDOW_MS = 24 * 60 * 60 * 1000;
const PHONE_ALERT_WINDOW_MS = 4 * 60 * 60 * 1000;

/** Exponential backoff: 1m, 2m, 4m, 8m ... capped at 30m */
export const retryDelayMs = (attempts: number): number =>
  Math.min(60 * 1000 * 2 ** Math.max(0, attempts - 1), 30 * 60 * 1000);

const toObjectId = (id: string | Types.ObjectId): Types.ObjectId =>
  typeof id === 'string' ? new mongoose.Types.ObjectId(id) : id;

const digestToken = (token: string) => createHash('sha256').update(token).digest('hex');

const PUSH_TITLE: Record<NotificationType, string> = {
  PRICE_ALERT: 'Market price alert',
  TODO_REMINDER: 'Task reminder',
  BUDGET_ALERT: 'Budget alert',
  SYSTEM: 'SaveWise AI notification'
};

interface DeviceOutcome {
  device: IDeviceToken;
  ticket: IPushTicket;
  kind: 'ok' | 'transient' | 'permanent-token' | 'permanent-message';
}

export class NotificationService {
  // ---------------------------------------------------------------------------
  // Preferences
  // ---------------------------------------------------------------------------

  static async getPreferences(userId: string | Types.ObjectId): Promise<INotificationPreference> {
    const uid = toObjectId(userId);
    try {
      const prefs = await NotificationPreference.findOneAndUpdate(
        { userId: uid },
        { $setOnInsert: { userId: uid } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
      return prefs!;
    } catch (err: any) {
      // Two concurrent first-time upserts can race on the unique index
      if (err?.code === 11000) {
        const existing = await NotificationPreference.findOne({ userId: uid });
        if (existing) return existing;
      }
      throw err;
    }
  }

  static async updatePreferences(
    userId: string,
    updates: Partial<
      Pick<
        INotificationPreference,
        'pushEnabled' | 'priceAlerts' | 'todoReminders' | 'budgetAlerts' | 'systemNotifications' | 'timezone'
      >
    >
  ): Promise<INotificationPreference> {
    await this.getPreferences(userId);
    const $set: Record<string, any> = {};
    for (const key of ['pushEnabled', 'priceAlerts', 'todoReminders', 'budgetAlerts', 'systemNotifications'] as const) {
      if (typeof updates[key] === 'boolean') $set[key] = updates[key];
    }
    if (updates.timezone !== undefined) {
      if (!isValidTimezone(updates.timezone)) {
        const err: any = new Error('Invalid timezone. Use an IANA name such as Asia/Kolkata.');
        err.status = 400;
        throw err;
      }
      $set.timezone = updates.timezone;
      $set.timezoneExplicit = true;
    }
    const prefs = await NotificationPreference.findOneAndUpdate(
      { userId: toObjectId(userId) },
      { $set },
      { new: true }
    );
    return prefs!;
  }

  // ---------------------------------------------------------------------------
  // Creating notifications
  // ---------------------------------------------------------------------------

  /**
   * Records a notification in the user's history and pushes it to their devices.
   * Never throws for delivery problems: failed pushes are queued for automatic retry.
   */
  static async notify(input: NotifyInput): Promise<NotifyResult> {
    const userId = toObjectId(input.userId);
    const prefs = await this.getPreferences(userId);

    if (!input.ignoreCategoryPreference && !prefs[PREFERENCE_FIELD_BY_TYPE[input.type]]) {
      return { status: 'DISABLED' };
    }

    let notification: INotification;
    try {
      notification = await Notification.create({
        userId,
        type: input.type,
        title: input.title.slice(0, 200),
        body: input.body.slice(0, 1000),
        data: { screen: SCREEN_BY_TYPE[input.type], ...(input.data || {}) },
        dedupeKey: input.dedupeKey,
        ignoreCategoryPreference: input.ignoreCategoryPreference,
        targetDeviceId: input.targetDeviceId,
        isRead: false,
        delivery: {
          status: prefs.pushEnabled ? 'PENDING' : 'SKIPPED',
          attempts: 0,
          nextAttemptAt: prefs.pushEnabled ? new Date() : null,
          lockedUntil: null,
          lastError: null,
          sentAt: null
        }
      });
    } catch (err: any) {
      if (err?.code === 11000) return { status: 'DUPLICATE' };
      throw err;
    }

    if (input.queueOnly) return { status: 'CREATED', notification };
    if (prefs.pushEnabled && input.deliverInBackground) {
      const id = notification._id as Types.ObjectId;
      setImmediate(() => {
        this.deliver(id).catch((err: any) =>
          console.warn(`[Notifications] Background delivery failed for ${id}:`, err?.message || err)
        );
      });
    } else if (prefs.pushEnabled) {
      try {
        await this.deliver(notification._id as Types.ObjectId);
      } catch (err: any) {
        // The retry queue will pick it up again
        console.warn(`[Notifications] Immediate delivery failed for ${notification._id}:`, err?.message || err);
      }
      const fresh = await Notification.findById(notification._id);
      if (fresh) notification = fresh;
    }

    return { status: 'CREATED', notification };
  }

  // ---------------------------------------------------------------------------
  // Delivery
  // ---------------------------------------------------------------------------

  /**
   * Atomically claims a notification and pushes it to every active device that has not
   * already received it. Safe to call concurrently: only one caller wins the claim.
   */
  static async deliver(notificationId: Types.ObjectId | string): Promise<INotification | null> {
    const now = new Date();
    const claimed = await Notification.findOneAndUpdate(
      {
        _id: notificationId,
        'delivery.attempts': { $lt: config.notificationMaxAttempts },
        $or: [
          { 'delivery.status': { $in: ['PENDING', 'FAILED'] }, 'delivery.nextAttemptAt': { $ne: null, $lte: now } },
          { 'delivery.status': 'SENDING', 'delivery.lockedUntil': { $lte: now } }
        ]
      },
      {
        $set: { 'delivery.status': 'SENDING', 'delivery.lockedUntil': new Date(now.getTime() + LOCK_MS) },
        $inc: { 'delivery.attempts': 1 }
      },
      { new: true }
    );
    if (!claimed) return null;

    const finalize = async (fields: Record<string, any>, tickets?: IPushTicket[]) => {
      const $set: Record<string, any> = { 'delivery.lockedUntil': null };
      for (const [k, v] of Object.entries(fields)) $set[`delivery.${k}`] = v;
      if (tickets) $set.tickets = tickets;
      return Notification.findOneAndUpdate(
        { _id: claimed._id, 'delivery.status': 'SENDING', 'delivery.attempts': claimed.delivery.attempts },
        { $set }, { new: true }
      );
    };

    const prefs = await this.getPreferences(claimed.userId);
    if (!prefs.pushEnabled || (!claimed.ignoreCategoryPreference && !prefs[PREFERENCE_FIELD_BY_TYPE[claimed.type]])) {
      return finalize({ status: 'SKIPPED', nextAttemptAt: null });
    }
    if (claimed.type === 'TODO_REMINDER' && claimed.data.dueTimeSlot && mongoose.isValidObjectId(claimed.data.todoId)) {
      const task = await Todo.findOne({
        _id: claimed.data.todoId, userId: claimed.userId, isCompleted: false, removedAt: { $exists: false }
      }).select('userId sheetDate repeatRuleId dueDate dueTimeSlot');
      const stillDue = task?.dueDate?.toISOString().slice(0, 10) === claimed.data.dueDate &&
        task?.dueTimeSlot === claimed.data.dueTimeSlot;
      if (!stillDue || (task?.sheetDate && task.repeatRuleId &&
        !(await DailyLogService.repeatIsEnabled(task.userId, task.sheetDate, task.repeatRuleId)))) {
        return finalize({ status: 'SKIPPED', nextAttemptAt: null, lastError: null });
      }
    }

    const devices = await DeviceToken.find({
      userId: claimed.userId, isActive: true,
      ...(claimed.targetDeviceId ? { deviceId: claimed.targetDeviceId } : {})
    });
    const deliveredDeviceIds = new Set(claimed.tickets.filter((t) => t.status === 'ok').map((t) => t.deviceId));
    const targets = devices.filter(
      (d) => !deliveredDeviceIds.has(d.deviceId) && (d.expoPushToken || d.fcmToken)
    );

    if (targets.length === 0) {
      if (deliveredDeviceIds.size > 0) {
        return finalize({ status: 'SENT', nextAttemptAt: null, lastError: null });
      }
      return finalize({ status: 'NO_DEVICES', nextAttemptAt: null, lastError: 'No active push devices registered' });
    }

    const unreadCount = await Notification.countDocuments({ userId: claimed.userId, isRead: false });
    const payloadData: Record<string, any> = {
      screen: SCREEN_BY_TYPE[claimed.type],
      notificationId: String(claimed._id),
      recipientId: String(claimed.userId),
      type: claimed.type
    };
    if (claimed.type === 'TODO_REMINDER') {
      for (const key of ['todoId', 'sheetDate', 'dueDate']) {
        if (typeof claimed.data?.[key] === 'string') payloadData[key] = claimed.data[key];
      }
    }
    const channelId = CHANNEL_BY_TYPE[claimed.type] || 'general';

    const useFcm = isFcmConfigured();
    const fcmTargets = useFcm ? targets.filter((d) => d.platform === 'android' && d.fcmToken) : [];
    const expoTargets = targets.filter((d) => !fcmTargets.includes(d) && d.expoPushToken);

    const outcomes: DeviceOutcome[] = [];
    outcomes.push(...(await this.sendViaExpo(expoTargets, claimed, payloadData, channelId, unreadCount)));
    outcomes.push(...(await this.sendViaFcm(fcmTargets, claimed, payloadData, channelId)));

    // Device bookkeeping
    for (const o of outcomes) {
      const tokenFilter = {
        _id: o.device._id,
        userId: o.device.userId,
        expoPushToken: o.device.expoPushToken ?? null,
        fcmToken: o.device.fcmToken ?? null
      };
      if (o.kind === 'ok') {
        await DeviceToken.updateOne(tokenFilter, { $set: { failureCount: 0, lastError: null } });
      } else if (o.kind === 'permanent-token') {
        if (o.ticket.provider === 'fcm' && o.device.expoPushToken) {
          await DeviceToken.updateOne(tokenFilter, { $set: { fcmToken: null, lastError: o.ticket.error } });
          o.kind = 'transient';
          continue;
        }
        await DeviceToken.updateOne(
          tokenFilter,
          { $set: { isActive: false, deactivatedAt: new Date(), lastError: o.ticket.error } }
        );
        console.warn(`[Notifications] Deactivated dead push token for device ${o.device.deviceId}: ${o.ticket.error}`);
      } else {
        await DeviceToken.updateOne(
          tokenFilter,
          { $inc: { failureCount: 1 }, $set: { lastError: o.ticket.error } }
        );
      }
    }

    // Keep successful tickets from earlier attempts, replace everything else with this attempt's results
    const attemptedIds = new Set(outcomes.map((o) => o.device.deviceId));
    const tickets: IPushTicket[] = [
      ...claimed.tickets.filter((t) => t.status === 'ok' && !attemptedIds.has(t.deviceId)),
      ...outcomes.map((o) => o.ticket)
    ];

    const anyOk = deliveredDeviceIds.size > 0 || outcomes.some((o) => o.kind === 'ok');
    const transient = outcomes.filter((o) => o.kind === 'transient');
    const sentAt = claimed.delivery.sentAt || (anyOk ? new Date() : null);

    if (transient.length > 0) {
      const attempts = claimed.delivery.attempts;
      const canRetry = attempts < config.notificationMaxAttempts;
      return finalize(
        {
          status: 'FAILED',
          nextAttemptAt: canRetry ? new Date(Date.now() + retryDelayMs(attempts)) : null,
          lastError: transient[0].ticket.error || 'Push delivery failed',
          sentAt
        },
        tickets
      );
    }

    if (anyOk) {
      return finalize({ status: 'SENT', nextAttemptAt: null, lastError: null, sentAt }, tickets);
    }

    const firstError = outcomes.find((o) => o.ticket.error)?.ticket.error || 'Push delivery failed';
    return finalize({ status: 'FAILED', nextAttemptAt: null, lastError: firstError, sentAt }, tickets);
  }

  private static async sendViaExpo(
    devices: IDeviceToken[],
    notification: INotification,
    data: Record<string, any>,
    channelId: string,
    badge: number
  ): Promise<DeviceOutcome[]> {
    if (devices.length === 0) return [];

    const messages: ExpoPushMessage[] = devices.map((d) => ({
      to: d.expoPushToken!,
      title: notification.type === 'SYSTEM' ? notification.title : PUSH_TITLE[notification.type],
      body: notification.type === 'SYSTEM' ? notification.body : 'Open SaveWise AI to view the details.',
      data,
      sound: 'default',
      channelId,
      priority: 'high',
      badge
    }));

    try {
      const tickets = await sendExpoPushMessages(messages);
      return devices.map((device, i): DeviceOutcome => {
        const t = tickets[i];
        if (t.status === 'ok') {
          return { device, kind: 'ok', ticket: {
            deviceId: device.deviceId, provider: 'expo', status: 'ok', ticketId: t.id,
            tokenDigest: digestToken(device.expoPushToken!)
          } };
        }
        const code = t.details?.error || 'UnknownError';
        const ticket: IPushTicket = {
          deviceId: device.deviceId,
          provider: 'expo',
          status: 'error',
          error: `${code}: ${t.message}`
        };
        if (EXPO_PERMANENT_TOKEN_ERRORS.has(code)) return { device, kind: 'permanent-token', ticket };
        if (['MessageTooBig', 'MismatchSenderId', 'InvalidCredentials', 'RequestRejected'].includes(code)) {
          console.warn(`[Notifications] Expo rejected delivery: ${code}`);
          return { device, kind: 'permanent-message', ticket };
        }
        return { device, kind: 'transient', ticket };
      });
    } catch (err: any) {
      const message = err?.message || 'Expo push request failed';
      return devices.map((device): DeviceOutcome => ({
        device,
        kind: 'transient',
        ticket: { deviceId: device.deviceId, provider: 'expo', status: 'error', error: message }
      }));
    }
  }

  private static async sendViaFcm(
    devices: IDeviceToken[],
    notification: INotification,
    data: Record<string, any>,
    channelId: string
  ): Promise<DeviceOutcome[]> {
    if (devices.length === 0) return [];

    // FCM data payload values must be strings
    const stringData: Record<string, string> = {};
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined || v === null) continue;
      stringData[k] = typeof v === 'string' ? v : JSON.stringify(v);
    }

    const messages: FcmMessage[] = devices.map((d) => ({
      token: d.fcmToken!,
      title: notification.type === 'SYSTEM' ? notification.title : PUSH_TITLE[notification.type],
      body: notification.type === 'SYSTEM' ? notification.body : 'Open SaveWise AI to view the details.',
      data: stringData,
      channelId
    }));

    try {
      const results = await sendFcmMessages(messages);
      return devices.map((device, i): DeviceOutcome => {
        const r = results[i];
        if (r.status === 'ok') {
          return { device, kind: 'ok', ticket: { deviceId: device.deviceId, provider: 'fcm', status: 'ok', ticketId: r.messageId } };
        }
        const ticket: IPushTicket = {
          deviceId: device.deviceId,
          provider: 'fcm',
          status: 'error',
          error: `${r.code}: ${r.message}`
        };
        return { device, kind: r.permanent ? 'permanent-token' : 'transient', ticket };
      });
    } catch (err: any) {
      const message = err?.message || 'FCM request failed';
      return devices.map((device): DeviceOutcome => ({
        device,
        kind: 'transient',
        ticket: { deviceId: device.deviceId, provider: 'fcm', status: 'error', error: message }
      }));
    }
  }

  /**
   * Retries failed deliveries whose backoff has elapsed and recovers deliveries that were
   * interrupted mid-flight (e.g. server restart while SENDING).
   */
  static async processRetryQueue(limit = 50): Promise<{ processed: number }> {
    const now = new Date();

    // Interrupted deliveries that already used every attempt are finalised as failed
    await Notification.updateMany(
      {
        'delivery.status': 'SENDING',
        'delivery.lockedUntil': { $lte: now },
        'delivery.attempts': { $gte: config.notificationMaxAttempts }
      },
      {
        $set: {
          'delivery.status': 'FAILED',
          'delivery.nextAttemptAt': null,
          'delivery.lockedUntil': null,
          'delivery.lastError': 'Delivery interrupted after maximum attempts'
        }
      }
    );

    const due = await Notification.find({
      'delivery.attempts': { $lt: config.notificationMaxAttempts },
      $or: [
        { 'delivery.status': { $in: ['PENDING', 'FAILED'] }, 'delivery.nextAttemptAt': { $ne: null, $lte: now } },
        { 'delivery.status': 'SENDING', 'delivery.lockedUntil': { $lte: now } }
      ]
    })
      .sort({ 'delivery.nextAttemptAt': 1 })
      .limit(limit)
      .select('_id');

    let processed = 0;
    for (const n of due) {
      try {
        if (await this.deliver(n._id as Types.ObjectId)) processed++;
      } catch (err: any) {
        console.warn(`[Notifications] Retry failed for ${n._id}:`, err?.message || err);
      }
    }
    return { processed };
  }

  /**
   * Expo reports final delivery problems (like uninstalled apps) through receipts.
   * Dead tokens are deactivated so we stop sending to them.
   */
  static async checkExpoReceipts(): Promise<{ checked: number; deactivated: number }> {
    const now = Date.now();
    const candidates = await Notification.find({
      receiptsCheckedAt: null,
      'delivery.status': { $in: ['SENT', 'FAILED', 'SKIPPED'] },
      'delivery.nextAttemptAt': null,
      'delivery.sentAt': { $lte: new Date(now - RECEIPT_DELAY_MS), $gte: new Date(now - RECEIPT_WINDOW_MS) },
      tickets: { $elemMatch: { provider: 'expo', status: 'ok', receiptStatus: null } }
    }).sort({ 'delivery.sentAt': 1 }).limit(300);

    const ticketIds = candidates.flatMap((n) =>
      n.tickets.filter((t) => t.provider === 'expo' && t.status === 'ok' && !t.receiptStatus && t.ticketId).map((t) => t.ticketId!)
    );
    if (ticketIds.length === 0) return { checked: 0, deactivated: 0 };

    const receipts = await getExpoPushReceipts(ticketIds);
    let deactivated = 0;

    for (const n of candidates) {
      let pending = false;
      for (const t of n.tickets) {
        if (t.provider !== 'expo' || t.status !== 'ok' || t.receiptStatus || !t.ticketId) continue;
        const receipt = receipts[t.ticketId];
        if (!receipt) {
          pending = true;
          continue;
        }
        t.receiptStatus = receipt.status;
        if (receipt.status === 'error') {
          const code = receipt.details?.error || 'UnknownError';
          t.receiptError = `${code}: ${receipt.message}`;
          if (EXPO_PERMANENT_TOKEN_ERRORS.has(code) && t.tokenDigest) {
            const device = await DeviceToken.findOne({ deviceId: t.deviceId, userId: n.userId, isActive: true });
            if (device?.expoPushToken && digestToken(device.expoPushToken) === t.tokenDigest) {
              const res = await DeviceToken.updateOne(
                { _id: device._id, userId: n.userId, isActive: true, expoPushToken: device.expoPushToken },
                { $set: { isActive: false, deactivatedAt: new Date(), lastError: t.receiptError } }
              );
              deactivated += res.modifiedCount;
            }
          } else if (!EXPO_PERMANENT_TOKEN_ERRORS.has(code)) {
            console.warn(`[Notifications] Expo receipt rejected delivery: ${code}`);
          }
        }
        await Notification.updateOne(
          { _id: n._id, tickets: { $elemMatch: { ticketId: t.ticketId, receiptStatus: null } } },
          { $set: { 'tickets.$.receiptStatus': t.receiptStatus, 'tickets.$.receiptError': t.receiptError ?? null } }
        );
      }
      if (!pending) {
        const allRejected = n.tickets.every((ticket) => ticket.status !== 'ok' || ticket.receiptStatus === 'error');
        await Notification.updateOne(
          { _id: n._id, receiptsCheckedAt: null },
          { $set: {
            receiptsCheckedAt: new Date(),
            ...(allRejected && n.delivery.status === 'SENT' ? {
              'delivery.status': 'FAILED', 'delivery.lastError': 'Push providers rejected all deliveries'
            } : {})
          } }
        );
      }
    }

    return { checked: ticketIds.length, deactivated };
  }

  // ---------------------------------------------------------------------------
  // History / read state (user-facing API)
  // ---------------------------------------------------------------------------

  static async listPhoneAlerts(userId: string) {
    const prefs = await NotificationPreference.findOne({ userId }) || await this.getPreferences(userId);
    if (!prefs.pushEnabled) return [];
    // Expo Go schedules tasks from their deadlines to avoid duplicating those reminders.
    const enabled = NOTIFICATION_TYPES.filter((type) => type !== 'TODO_REMINDER' && prefs[PREFERENCE_FIELD_BY_TYPE[type]]);
    if (!enabled.length) return [];
    const items = await Notification.find({
      userId: prefs.userId, isRead: false, type: { $in: enabled },
      ignoreCategoryPreference: { $ne: true },
      'delivery.status': { $ne: 'SKIPPED' },
      createdAt: { $gte: new Date(Date.now() - PHONE_ALERT_WINDOW_MS) }
    }).sort({ createdAt: -1, _id: -1 }).limit(8).select('type createdAt').lean();

    return items.map((item) => ({
      id: String(item._id),
      type: item.type,
      title: PUSH_TITLE[item.type],
      screen: SCREEN_BY_TYPE[item.type],
      createdAt: item.createdAt.toISOString()
    }));
  }

  static async listNotifications(userId: string, options: NotificationListOptions = {}) {
    const page = Math.max(1, Math.floor(options.page || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(options.limit || 20)));
    const filter: Record<string, any> = { userId: toObjectId(userId) };
    if (options.unreadOnly) filter.isRead = false;
    if (options.type && NOTIFICATION_TYPES.includes(options.type)) filter.type = options.type;

    const [items, total, unreadCount] = await Promise.all([
      Notification.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit),
      Notification.countDocuments(filter),
      this.getUnreadCount(userId)
    ]);

    return {
      items,
      unreadCount,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        hasMore: page * limit < total
      }
    };
  }

  static async getUnreadCount(userId: string): Promise<number> {
    return Notification.countDocuments({ userId: toObjectId(userId), isRead: false });
  }

  static async markAsRead(userId: string, notificationId: string): Promise<INotification | null> {
    if (!mongoose.isValidObjectId(notificationId)) return null;
    const uid = toObjectId(userId);
    const updated = await Notification.findOneAndUpdate(
      { _id: notificationId, userId: uid, isRead: false },
      { $set: { isRead: true, readAt: new Date() } },
      { new: true }
    );
    return updated || Notification.findOne({ _id: notificationId, userId: uid });
  }

  static async markAsUnread(userId: string, notificationId: string): Promise<INotification | null> {
    if (!mongoose.isValidObjectId(notificationId)) return null;
    return Notification.findOneAndUpdate(
      { _id: notificationId, userId: toObjectId(userId) },
      { $set: { isRead: false, readAt: null } },
      { new: true }
    );
  }

  static async markAllAsRead(userId: string): Promise<number> {
    const res = await Notification.updateMany(
      { userId: toObjectId(userId), isRead: false },
      { $set: { isRead: true, readAt: new Date() } }
    );
    return res.modifiedCount;
  }

  static async deleteNotification(userId: string, notificationId: string): Promise<boolean> {
    if (!mongoose.isValidObjectId(notificationId)) return false;
    const res = await Notification.deleteOne({ _id: notificationId, userId: toObjectId(userId) });
    return res.deletedCount > 0;
  }

  static async clearRead(userId: string): Promise<number> {
    const res = await Notification.deleteMany({ userId: toObjectId(userId), isRead: true });
    return res.deletedCount;
  }
}
