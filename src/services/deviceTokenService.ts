import mongoose from 'mongoose';
import { config } from '../config/env';
import { DeviceToken, IDeviceToken, DevicePlatform } from '../models/DeviceToken';
import { NotificationPreference } from '../models/NotificationPreference';
import { NotificationService } from './notificationService';
import { isValidTimezone } from '../utils/timezone';

export interface RegisterDeviceInput {
  deviceId: string;
  platform: DevicePlatform;
  expoPushToken?: string | null;
  fcmToken?: string | null;
  deviceName?: string | null;
  appVersion?: string | null;
  timezone?: string | null;
}

const INACTIVE_RETENTION_DAYS = 30;
const STALE_DEVICE_DAYS = 90;

export class DeviceTokenService {
  /**
   * Registers (or refreshes) the push tokens of an app installation for the authenticated user.
   * - Upserts by deviceId, so repeated registrations never create duplicates.
   * - A token can belong to only one installation: stale copies elsewhere are removed, so a phone
   *   that switched accounts stops receiving the previous account's notifications.
   */
  static async registerDevice(userId: string, input: RegisterDeviceInput): Promise<IDeviceToken> {
    const userObjectId = new mongoose.Types.ObjectId(userId);
    const expoPushToken = input.expoPushToken || null;
    const fcmToken = input.fcmToken || null;

    const tokenOwners: Record<string, any>[] = [];
    if (expoPushToken) tokenOwners.push({ expoPushToken });
    if (fcmToken) tokenOwners.push({ fcmToken });
    if (tokenOwners.length > 0) {
      await DeviceToken.deleteMany({ deviceId: { $ne: input.deviceId }, $or: tokenOwners });
    }

    const device = await DeviceToken.findOneAndUpdate(
      { deviceId: input.deviceId },
      {
        $set: {
          userId: userObjectId,
          platform: input.platform,
          expoPushToken,
          fcmToken,
          deviceName: input.deviceName || null,
          appVersion: input.appVersion || null,
          isActive: true,
          failureCount: 0,
          lastError: null,
          deactivatedAt: null,
          lastSeenAt: new Date()
        }
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    if (input.timezone && isValidTimezone(input.timezone)) {
      await NotificationService.getPreferences(userObjectId);
      await NotificationPreference.updateOne(
        { userId: userObjectId, timezoneExplicit: { $ne: true }, timezone: config.defaultTimezone },
        { $set: { timezone: input.timezone } }
      );
    }

    return device!;
  }

  /** Removes an installation's tokens (called on logout). Only the owner can remove it. */
  static async unregisterDevice(userId: string, deviceId: string): Promise<boolean> {
    const res = await DeviceToken.deleteOne({
      deviceId,
      userId: new mongoose.Types.ObjectId(userId)
    });
    return res.deletedCount > 0;
  }

  static async listDevices(userId: string): Promise<IDeviceToken[]> {
    return DeviceToken.find({ userId: new mongoose.Types.ObjectId(userId) }).sort({ lastSeenAt: -1 });
  }

  /** Housekeeping: drop long-dead and long-unused installations */
  static async cleanupStaleDevices(): Promise<{ removed: number }> {
    const now = Date.now();
    const res = await DeviceToken.deleteMany({
      $or: [
        { isActive: false, deactivatedAt: { $lte: new Date(now - INACTIVE_RETENTION_DAYS * 86400000) } },
        { lastSeenAt: { $lte: new Date(now - STALE_DEVICE_DAYS * 86400000) } }
      ]
    });
    return { removed: res.deletedCount };
  }
}
