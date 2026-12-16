import { createApp } from './app';
import { config } from './config/env';
import { connectDB } from './config/db';
import { DailySheet } from './models/DailySheet';
import { DailyRepeat } from './models/DailyRepeat';
import { Todo } from './models/Todo';
import { Notification } from './models/Notification';
import { DeviceToken } from './models/DeviceToken';
import os from 'os';

const getLanIp = (): string => {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const net of interfaces[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        return net.address;
      }
    }
  }
  return '127.0.0.1';
};

const startServer = async (): Promise<void> => {
  await connectDB();
  await Promise.all([DailySheet.init(), DailyRepeat.init(), Todo.init(), Notification.init(), DeviceToken.init()]);

  const app = createApp();
  const PORT = config.port;
  const lanIp = getLanIp();

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`===============================================`);
    console.log(`🚀 SaveWise AI Backend`);
    console.log(`Host Interface: 0.0.0.0 (All network interfaces)`);
    console.log(`Local Access:   http://localhost:${PORT}`);
    console.log(`LAN Access:     http://${lanIp}:${PORT}`);
    console.log(`API Base:       /api`);
    console.log(`📡 Health Check: http://${lanIp}:${PORT}/api/health`);
    console.log(`MongoDB:        Connected`);
    console.log(`Environment:    ${config.nodeEnv}`);
    console.log(`===============================================`);

    // Background jobs (node-cron): to-do reminders, price alerts, push retries & receipts
    if (config.enableSchedulers) {
      import('./jobs/scheduler')
        .then(({ startSchedulers }) => startSchedulers())
        .catch((err) => console.warn('[Scheduler] Startup notice:', err));
    } else {
      console.log('[Scheduler] Disabled via ENABLE_SCHEDULERS=false');
    }
  });
};

if (process.env.NODE_ENV !== 'test') {
  startServer().catch((err) => {
    console.error('Fatal startup error:', err);
    process.exit(1);
  });
}

