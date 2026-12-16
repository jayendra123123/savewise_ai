"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.config = void 0;
const dotenv_1 = __importDefault(require("dotenv"));
const path_1 = __importDefault(require("path"));
dotenv_1.default.config({ path: path_1.default.resolve(__dirname, '../../.env') });
exports.config = {
    port: parseInt(process.env.PORT || '5000', 10),
    nodeEnv: process.env.NODE_ENV || 'development',
    // Tests drop their database, so they must never use MONGODB_URI (which may point at real data)
    mongodbUri: process.env.NODE_ENV === 'test'
        ? process.env.MONGODB_TEST_URI || 'mongodb://127.0.0.1:27017/savewise_ai_test'
        : process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/savewise_ai',
    jwtAccessSecret: process.env.JWT_ACCESS_SECRET || 'savewise_fallback_access_secret_key',
    jwtRefreshSecret: process.env.JWT_REFRESH_SECRET || 'savewise_fallback_refresh_secret_key',
    jwtAccessExpiresIn: process.env.JWT_ACCESS_EXPIRES_IN || '7d',
    jwtRefreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '30d',
    groqApiKey: process.env.GROQ_API_KEY || '',
    groqModel: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
    groqFallbackModel: process.env.GROQ_FALLBACK_MODEL || 'openai/gpt-oss-20b',
    groqTimeoutMs: parseInt(process.env.GROQ_TIMEOUT_MS || '20000', 10),
    twelveDataApiKey: process.env.TWELVE_DATA_API_KEY || '',
    goldApiKey: process.env.GOLD_API_KEY || '',
    twelveDataDailyLimit: parseInt(process.env.TWELVE_DATA_DAILY_LIMIT || '700', 10),
    // Push notifications (Expo Push Service + optional direct Firebase Cloud Messaging) - both free
    expoAccessToken: process.env.EXPO_ACCESS_TOKEN || '',
    firebaseServiceAccountJson: process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '',
    firebaseServiceAccountPath: process.env.FIREBASE_SERVICE_ACCOUNT_PATH || '',
    notificationMaxAttempts: parseInt(process.env.NOTIFICATION_MAX_ATTEMPTS || '5', 10),
    notificationRetentionDays: parseInt(process.env.NOTIFICATION_RETENTION_DAYS || '90', 10),
    defaultTimezone: process.env.DEFAULT_TIMEZONE || 'Asia/Kolkata',
    enableSchedulers: process.env.ENABLE_SCHEDULERS !== 'false',
};
