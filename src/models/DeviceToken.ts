import mongoose, { Document, Schema, Types } from 'mongoose';

export type DevicePlatform = 'ios' | 'android' | 'web';

/**
 * A push-capable app installation belonging to a user.
 *
 * Keyed by `deviceId` (a random UUID generated once per installation on the device),
 * so re-registering the same installation updates its record instead of creating duplicates,
 * and logging in as a different user on the same phone moves the device to that user.
 */
export interface IDeviceToken extends Document {
  userId: Types.ObjectId;
  deviceId: string;
  platform: DevicePlatform;
  expoPushToken?: string | null;
  fcmToken?: string | null;
  deviceName?: string | null;
  appVersion?: string | null;
  isActive: boolean;
  failureCount: number;
  lastError?: string | null;
  lastSeenAt: Date;
  deactivatedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const DeviceTokenSchema = new Schema<IDeviceToken>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    deviceId: { type: String, required: true, unique: true, trim: true, maxlength: 128 },
    platform: { type: String, enum: ['ios', 'android', 'web'], required: true },
    expoPushToken: { type: String, default: null, trim: true, maxlength: 256 },
    fcmToken: { type: String, default: null, trim: true, maxlength: 4096 },
    deviceName: { type: String, default: null, trim: true, maxlength: 120 },
    appVersion: { type: String, default: null, trim: true, maxlength: 40 },
    isActive: { type: Boolean, default: true, index: true },
    failureCount: { type: Number, default: 0 },
    lastError: { type: String, default: null },
    lastSeenAt: { type: Date, default: Date.now },
    deactivatedAt: { type: Date, default: null }
  },
  { timestamps: true }
);

DeviceTokenSchema.index({ userId: 1, isActive: 1 });
DeviceTokenSchema.index({ expoPushToken: 1 }, { sparse: true });
DeviceTokenSchema.index({ fcmToken: 1 }, { sparse: true });

// Never leak raw push tokens through the API
DeviceTokenSchema.set('toJSON', {
  transform: (_doc, ret: any) => {
    delete ret.expoPushToken;
    delete ret.fcmToken;
    delete ret.__v;
    return ret;
  }
});

export const DeviceToken = mongoose.model<IDeviceToken>('DeviceToken', DeviceTokenSchema);
