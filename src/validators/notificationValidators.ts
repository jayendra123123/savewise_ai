import { z } from 'zod';
import { NOTIFICATION_TYPES } from '../models/Notification';
import { isExpoPushToken } from '../services/push/expoPushClient';
import { isValidTimezone } from '../utils/timezone';

export const registerDeviceSchema = z
  .object({
    deviceId: z
      .string()
      .trim()
      .min(16, 'deviceId is too short')
      .max(128)
      .regex(/^[A-Za-z0-9._:-]+$/, 'deviceId contains invalid characters'),
    platform: z.enum(['ios', 'android', 'web']),
    expoPushToken: z
      .string()
      .trim()
      .refine(isExpoPushToken, 'Invalid Expo push token format')
      .nullish(),
    fcmToken: z
      .string()
      .trim()
      .min(20, 'Invalid FCM token')
      .max(4096)
      .regex(/^[A-Za-z0-9_:\-.]+$/, 'Invalid FCM token')
      .nullish(),
    deviceName: z.string().trim().max(120).nullish(),
    appVersion: z.string().trim().max(40).nullish(),
    timezone: z.string().trim().refine(isValidTimezone, 'Invalid timezone').nullish()
  })
  .refine((v) => !!v.expoPushToken || !!v.fcmToken, {
    message: 'Either expoPushToken or fcmToken is required',
    path: ['expoPushToken']
  });

export const unregisterDeviceSchema = z.object({
  deviceId: z.string().trim().min(1).max(128)
});

export const testNotificationSchema = z.object({
  deviceId: z.string().trim().min(16).max(128).regex(/^[A-Za-z0-9._:-]+$/).optional()
});

export const updatePreferencesSchema = z
  .object({
    pushEnabled: z.boolean().optional(),
    priceAlerts: z.boolean().optional(),
    todoReminders: z.boolean().optional(),
    budgetAlerts: z.boolean().optional(),
    systemNotifications: z.boolean().optional(),
    timezone: z.string().trim().refine(isValidTimezone, 'Invalid timezone').optional()
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'Provide at least one preference to update' });

export const listNotificationsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  unreadOnly: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((v) => v === true || v === 'true')
    .optional(),
  type: z.enum(NOTIFICATION_TYPES).optional()
});
