import { config } from '../../config/env';

/**
 * Minimal client for the free Expo Push Service (https://docs.expo.dev/push-notifications/sending-notifications/).
 * Expo relays to FCM (Android) and APNs (iOS). Implemented with Node's built-in fetch so the backend
 * stays CommonJS-compatible (the official SDK is ESM-only).
 */

const EXPO_PUSH_SEND_URL = 'https://exp.host/--/api/v2/push/send';
const EXPO_PUSH_RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';
const SEND_CHUNK_SIZE = 100; // Expo limit per request
const RECEIPT_CHUNK_SIZE = 300; // Expo limit is 1000; keep requests small
const REQUEST_TIMEOUT_MS = 15000;
const MAX_HTTP_ATTEMPTS = 3;

export interface ExpoPushMessage {
  to: string;
  title: string;
  body: string;
  data?: Record<string, unknown>;
  sound?: 'default' | null;
  channelId?: string;
  priority?: 'default' | 'normal' | 'high';
  badge?: number;
  ttl?: number;
}

export type ExpoPushTicket =
  | { status: 'ok'; id: string }
  | { status: 'error'; message: string; details?: { error?: string } };

export type ExpoPushReceipt =
  | { status: 'ok' }
  | { status: 'error'; message: string; details?: { error?: string } };

/** Raised when the whole request failed (network, 5xx, 429 after retries). Safe to retry later. */
export class ExpoPushTransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExpoPushTransientError';
  }
}

class ExpoPushRequestError extends Error {}

export const isExpoPushToken = (token: unknown): token is string =>
  typeof token === 'string' && /^(ExponentPushToken|ExpoPushToken)\[[^\]\s]{10,200}\]$/.test(token);

/** Ticket/receipt error codes meaning the token is permanently dead and must be deactivated. */
export const EXPO_PERMANENT_TOKEN_ERRORS = new Set(['DeviceNotRegistered']);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const chunk = <T>(items: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

const postJson = async (url: string, payload: unknown): Promise<any> => {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Accept-Encoding': 'gzip, deflate',
    'Content-Type': 'application/json'
  };
  if (config.expoAccessToken) {
    headers.Authorization = `Bearer ${config.expoAccessToken}`;
  }

  let lastError = 'Unknown Expo push error';
  for (let attempt = 1; attempt <= MAX_HTTP_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });

      if (res.status === 429 || res.status >= 500) {
        lastError = `Expo push service responded ${res.status}`;
      } else {
        const json: any = await res.json().catch(() => null);
        if (!res.ok || !json) {
          // 4xx other than 429: request itself is invalid; retrying will not help
          const detail = json?.errors?.[0]?.message || `HTTP ${res.status}`;
          throw new ExpoPushRequestError(`Expo push request rejected: ${detail}`);
        }
        if (json.errors?.length && !json.data) {
          throw new ExpoPushRequestError(`Expo push request rejected: ${json.errors[0]?.message || 'unknown error'}`);
        }
        return json;
      }
    } catch (err: any) {
      if (err instanceof ExpoPushRequestError) throw err;
      lastError = err?.name === 'TimeoutError' ? 'Expo push request timed out' : err?.message || String(err);
    }

    if (attempt < MAX_HTTP_ATTEMPTS) {
      await sleep(500 * 2 ** (attempt - 1)); // 500ms, 1s
    }
  }

  throw new ExpoPushTransientError(lastError);
};

/**
 * Sends messages and returns one ticket per message, in the same order.
 */
export const sendExpoPushMessages = async (messages: ExpoPushMessage[]): Promise<ExpoPushTicket[]> => {
  const tickets: ExpoPushTicket[] = [];
  for (const batch of chunk(messages, SEND_CHUNK_SIZE)) {
    try {
      const json = await postJson(EXPO_PUSH_SEND_URL, batch);
      if (!Array.isArray(json.data) || json.data.length !== batch.length) {
        throw new ExpoPushTransientError('Expo push response did not include a ticket for every message');
      }
      tickets.push(...json.data);
    } catch (err) {
      const error = err instanceof ExpoPushRequestError ? 'RequestRejected' : 'TransportError';
      for (const _ of batch) {
        tickets.push({ status: 'error', message: (err as Error).message, details: { error } });
      }
    }
  }
  return tickets;
};

export const getExpoPushReceipts = async (ticketIds: string[]): Promise<Record<string, ExpoPushReceipt>> => {
  const receipts: Record<string, ExpoPushReceipt> = {};
  for (const batch of chunk(ticketIds, RECEIPT_CHUNK_SIZE)) {
    const json = await postJson(EXPO_PUSH_RECEIPTS_URL, { ids: batch });
    Object.assign(receipts, json.data || {});
  }
  return receipts;
};
