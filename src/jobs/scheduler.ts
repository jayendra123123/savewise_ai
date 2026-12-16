import cron, { ScheduledTask } from 'node-cron';
import { MarketMonitoringService } from '../services/marketMonitoringService';
import { TodoReminderService } from '../services/todoReminderService';
import { NotificationService } from '../services/notificationService';
import { DeviceTokenService } from '../services/deviceTokenService';

interface JobDefinition {
  name: string;
  schedule: string;
  run: () => Promise<string | null>;
}

const running = new Set<string>();
const tasks: ScheduledTask[] = [];

/**
 * Runs a job, skipping the tick if the previous run is still in progress
 * and never letting an exception escape into the cron runtime.
 */
const runGuarded = async (job: JobDefinition): Promise<void> => {
  if (running.has(job.name)) return;
  running.add(job.name);
  try {
    const summary = await job.run();
    if (summary) console.log(`[Scheduler:${job.name}] ${summary}`);
  } catch (err: any) {
    console.warn(`[Scheduler:${job.name}] Run failed:`, err?.message || err);
  } finally {
    running.delete(job.name);
  }
};

export const JOBS: JobDefinition[] = [
  {
    name: 'todo-reminders',
    schedule: '* * * * *', // every minute
    run: async () => {
      const res = await TodoReminderService.evaluateReminders();
      return res.remindersSentCount > 0 ? `Queued ${res.remindersSentCount} task reminder(s)` : null;
    }
  },
  {
    name: 'notification-retries',
    schedule: '30 * * * * *', // every minute, offset by 30s from reminders
    run: async () => {
      const res = await NotificationService.processRetryQueue();
      return res.processed > 0 ? `Retried ${res.processed} notification(s)` : null;
    }
  },
  {
    name: 'market-alerts',
    schedule: '*/2 * * * *', // every 2 minutes (respects Twelve Data credit budget)
    run: async () => {
      const res = await MarketMonitoringService.evaluateAlerts();
      return res.triggeredCount > 0 ? `Triggered ${res.triggeredCount} price alert(s)` : null;
    }
  },
  {
    name: 'push-receipts',
    schedule: '*/15 * * * *',
    run: async () => {
      const res = await NotificationService.checkExpoReceipts();
      return res.checked > 0 ? `Checked ${res.checked} receipt(s), deactivated ${res.deactivated} dead token(s)` : null;
    }
  },
  {
    name: 'device-cleanup',
    schedule: '15 3 * * *', // daily at 03:15 server time
    run: async () => {
      const res = await DeviceTokenService.cleanupStaleDevices();
      return res.removed > 0 ? `Removed ${res.removed} stale device(s)` : null;
    }
  }
];

export const startSchedulers = async (): Promise<void> => {
  if (tasks.length > 0) return;

  for (const job of JOBS) {
    tasks.push(cron.schedule(job.schedule, () => runGuarded(job), { name: job.name, noOverlap: true }));
  }
  console.log(`[Scheduler] ${JOBS.length} node-cron jobs scheduled: ${JOBS.map((j) => `${j.name} (${j.schedule})`).join(', ')}`);
  await Promise.allSettled(JOBS.filter((j) => j.name !== 'device-cleanup').map(runGuarded));
};

export const stopSchedulers = async (): Promise<void> => {
  await Promise.all(tasks.map((t) => t.stop()));
  tasks.length = 0;
};
