import fs from 'fs';
import { config } from '../../config/env';

/**
 * Optional direct Firebase Cloud Messaging (free) via firebase-admin.
 * Enabled only when a service account is configured; otherwise everything goes through Expo.
 */

export interface FcmMessage {
  token: string;
  title: string;
  body: string;
  data: Record<string, string>;
  channelId: string;
}

export type FcmResult =
  | { status: 'ok'; messageId: string }
  | { status: 'error'; code: string; message: string; permanent: boolean };

/** Error codes meaning the registration token is dead and must be deactivated */
const PERMANENT_TOKEN_ERRORS = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token'
]);

let messagingInstance: any | null = null;
let initAttempted = false;

const loadServiceAccount = (): Record<string, any> | null => {
  try {
    if (config.firebaseServiceAccountJson) {
      const raw = config.firebaseServiceAccountJson.trim();
      const jsonText = raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
      return JSON.parse(jsonText);
    }
    if (config.firebaseServiceAccountPath) {
      return JSON.parse(fs.readFileSync(config.firebaseServiceAccountPath, 'utf8'));
    }
  } catch (err: any) {
    console.error('[FCM] Invalid Firebase service account configuration:', err?.message || err);
  }
  return null;
};

const getMessaging = (): any | null => {
  if (messagingInstance || initAttempted) return messagingInstance;
  initAttempted = true;

  const serviceAccount = loadServiceAccount();
  if (!serviceAccount) return null;

  try {
    // Lazy-load so the SDK costs nothing when FCM is not configured
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { initializeApp, cert, getApps } = require('firebase-admin/app');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { getMessaging: getFirebaseMessaging } = require('firebase-admin/messaging');
    const app =
      getApps().find((a: any) => a.name === 'savewise-push') ||
      initializeApp({ credential: cert(serviceAccount) }, 'savewise-push');
    messagingInstance = getFirebaseMessaging(app);
    console.log('[FCM] Firebase Cloud Messaging initialised for direct Android delivery');
  } catch (err: any) {
    console.error('[FCM] Failed to initialise firebase-admin:', err?.message || err);
    messagingInstance = null;
  }
  return messagingInstance;
};

export const isFcmConfigured = (): boolean => getMessaging() !== null;

/**
 * Sends one message per token; returns results in the same order.
 * Throws only if the whole batch could not be sent (treated as transient by the caller).
 */
export const sendFcmMessages = async (messages: FcmMessage[]): Promise<FcmResult[]> => {
  const messaging = getMessaging();
  if (!messaging) throw new Error('FCM is not configured');
  if (messages.length === 0) return [];

  const results: FcmResult[] = [];
  // FCM sendEach accepts up to 500 messages per call
  for (let i = 0; i < messages.length; i += 500) {
    const batch = messages.slice(i, i + 500);
    const response = await messaging.sendEach(
      batch.map((m) => ({
        token: m.token,
        notification: { title: m.title, body: m.body },
        data: m.data,
        android: {
          priority: 'high',
          notification: { channelId: m.channelId, sound: 'default', priority: 'high' }
        }
      }))
    );

    response.responses.forEach((r: any) => {
      if (r.success) {
        results.push({ status: 'ok', messageId: r.messageId });
      } else {
        const code: string = r.error?.code || 'messaging/unknown-error';
        results.push({
          status: 'error',
          code,
          message: r.error?.message || code,
          permanent: PERMANENT_TOKEN_ERRORS.has(code)
        });
      }
    });
  }
  return results;
};
