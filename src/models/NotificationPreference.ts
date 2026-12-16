import mongoose, { Document, Schema, Types } from 'mongoose';
import { config } from '../config/env';
import { NotificationType } from './Notification';

export interface INotificationPreference extends Document {
  userId: Types.ObjectId;
  /** Master switch for push delivery. In-app history is still recorded when off. */
  pushEnabled: boolean;
  /** Per-category switches. A disabled category creates no notification at all. */
  priceAlerts: boolean;
  todoReminders: boolean;
  budgetAlerts: boolean;
  systemNotifications: boolean;
  /** IANA timezone (e.g. Asia/Kolkata) used for time-of-day reminders */
  timezone: string;
  timezoneExplicit: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export const PREFERENCE_FIELD_BY_TYPE: Record<NotificationType, keyof Pick<
  INotificationPreference,
  'priceAlerts' | 'todoReminders' | 'budgetAlerts' | 'systemNotifications'
>> = {
  PRICE_ALERT: 'priceAlerts',
  TODO_REMINDER: 'todoReminders',
  BUDGET_ALERT: 'budgetAlerts',
  SYSTEM: 'systemNotifications'
};

const NotificationPreferenceSchema = new Schema<INotificationPreference>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    pushEnabled: { type: Boolean, default: true },
    priceAlerts: { type: Boolean, default: true },
    todoReminders: { type: Boolean, default: true },
    budgetAlerts: { type: Boolean, default: true },
    systemNotifications: { type: Boolean, default: true },
    timezone: { type: String, default: () => config.defaultTimezone, trim: true, maxlength: 64 },
    timezoneExplicit: { type: Boolean, default: false }
  },
  { timestamps: true }
);

NotificationPreferenceSchema.set('toJSON', {
  transform: (_doc, ret: any) => {
    delete ret.__v;
    delete ret.timezoneExplicit;
    return ret;
  }
});

export const NotificationPreference = mongoose.model<INotificationPreference>(
  'NotificationPreference',
  NotificationPreferenceSchema
);
