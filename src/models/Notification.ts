import mongoose, { Document, Schema, Types } from 'mongoose';
import { config } from '../config/env';

export const NOTIFICATION_TYPES = ['PRICE_ALERT', 'TODO_REMINDER', 'BUDGET_ALERT', 'SYSTEM'] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

/**
 * Push delivery lifecycle:
 *  PENDING    -> created, waiting for first delivery attempt
 *  SENDING    -> claimed by a worker (lockedUntil guards against crashed workers)
 *  SENT       -> accepted by Expo / FCM for at least one device
 *  FAILED     -> transient failure; retried while nextAttemptAt is set, final when it is null
 *  NO_DEVICES -> user has no active push device (still visible in in-app history)
 *  SKIPPED    -> user disabled push delivery (still visible in in-app history)
 */
export type DeliveryStatus = 'PENDING' | 'SENDING' | 'SENT' | 'FAILED' | 'NO_DEVICES' | 'SKIPPED';

export interface IPushTicket {
  deviceId: string;
  provider: 'expo' | 'fcm';
  status: 'ok' | 'error';
  ticketId?: string | null;
  tokenDigest?: string;
  error?: string | null;
  receiptStatus?: 'ok' | 'error' | null;
  receiptError?: string | null;
}

export interface INotificationDelivery {
  status: DeliveryStatus;
  attempts: number;
  nextAttemptAt: Date | null;
  lockedUntil: Date | null;
  lastError: string | null;
  sentAt: Date | null;
}

export interface INotification extends Document {
  userId: Types.ObjectId;
  type: NotificationType;
  title: string;
  body: string;
  data: Record<string, any>;
  dedupeKey: string;
  ignoreCategoryPreference: boolean;
  targetDeviceId?: string;
  isRead: boolean;
  readAt: Date | null;
  delivery: INotificationDelivery;
  tickets: IPushTicket[];
  receiptsCheckedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const PushTicketSchema = new Schema<IPushTicket>(
  {
    deviceId: { type: String, required: true },
    provider: { type: String, enum: ['expo', 'fcm'], required: true },
    status: { type: String, enum: ['ok', 'error'], required: true },
    ticketId: { type: String, default: null },
    tokenDigest: String,
    error: { type: String, default: null },
    receiptStatus: { type: String, enum: ['ok', 'error', null], default: null },
    receiptError: { type: String, default: null }
  },
  { _id: false }
);

const NotificationSchema = new Schema<INotification>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, enum: NOTIFICATION_TYPES, required: true },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    body: { type: String, required: true, trim: true, maxlength: 1000 },
    data: { type: Schema.Types.Mixed, default: {} },
    dedupeKey: { type: String, required: true, maxlength: 300 },
    ignoreCategoryPreference: { type: Boolean, default: false },
    targetDeviceId: { type: String, maxlength: 128 },
    isRead: { type: Boolean, default: false },
    readAt: { type: Date, default: null },
    delivery: {
      status: {
        type: String,
        enum: ['PENDING', 'SENDING', 'SENT', 'FAILED', 'NO_DEVICES', 'SKIPPED'],
        default: 'PENDING'
      },
      attempts: { type: Number, default: 0 },
      nextAttemptAt: { type: Date, default: null },
      lockedUntil: { type: Date, default: null },
      lastError: { type: String, default: null },
      sentAt: { type: Date, default: null }
    },
    tickets: { type: [PushTicketSchema], default: [] },
    receiptsCheckedAt: { type: Date, default: null }
  },
  { timestamps: true, minimize: false }
);

// Duplicate prevention: the same logical event can only ever create one notification per user
NotificationSchema.index({ userId: 1, dedupeKey: 1 }, { unique: true });
// History listing & unread counts
NotificationSchema.index({ userId: 1, createdAt: -1 });
NotificationSchema.index({ userId: 1, isRead: 1 });
// Retry queue scanning
NotificationSchema.index({ 'delivery.status': 1, 'delivery.nextAttemptAt': 1 });
NotificationSchema.index({ receiptsCheckedAt: 1, 'delivery.sentAt': 1 });
// Automatic history retention
NotificationSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: Math.max(1, config.notificationRetentionDays) * 24 * 60 * 60 }
);

NotificationSchema.set('toJSON', {
  transform: (_doc, ret: any) => {
    // Internal delivery bookkeeping (tickets, locks) is not part of the public API
    delete ret.tickets;
    delete ret.receiptsCheckedAt;
    delete ret.dedupeKey;
    delete ret.ignoreCategoryPreference;
    delete ret.targetDeviceId;
    if (ret.delivery) {
      ret.delivery = { status: ret.delivery.status, sentAt: ret.delivery.sentAt };
    }
    delete ret.__v;
    return ret;
  }
});

export const Notification = mongoose.model<INotification>('Notification', NotificationSchema);
