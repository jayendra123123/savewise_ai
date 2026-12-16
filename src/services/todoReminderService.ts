import mongoose from 'mongoose';
import { Todo, ITodo, DueTimeSlot } from '../models/Todo';
import { NotificationPreference } from '../models/NotificationPreference';
import { NotificationService } from './notificationService';
import { getZonedParts, addDaysToDateStr, getZonedReminderTime } from '../utils/timezone';
import { config } from '../config/env';
import { DailyLogService } from './dailyLogService';

export type TodoReminderType = 'DUE_TODAY_SLOT' | 'DAY_BEFORE' | 'DUE_DATE_EVENING';

const SLOT_START_HOUR: Record<DueTimeSlot, number> = { MORNING: 9, EVENING: 17, NIGHT: 21 };
const SLOT_LABEL: Record<DueTimeSlot, string> = { MORNING: 'Morning (9:00 AM)', EVENING: 'Evening (5:00 PM)', NIGHT: 'Night (9:00 PM)' };
const FLAG_BY_TYPE: Record<TodoReminderType, 'dueSlot' | 'dayBefore' | 'dueEvening'> = {
  DUE_TODAY_SLOT: 'dueSlot',
  DAY_BEFORE: 'dayBefore',
  DUE_DATE_EVENING: 'dueEvening'
};

/**
 * Due dates are stored at 12:00 UTC of the chosen calendar day, so the UTC date part
 * is the calendar day the user picked, independent of server timezone.
 */
const dueDateStr = (dueDate: Date): string => new Date(dueDate).toISOString().slice(0, 10);

const deviceScheduleDays = 7;
const dayBeforeHour = 9;

export const buildTodoReminderContent = (
  todo: Pick<ITodo, 'title' | 'description' | 'dueTimeSlot'>,
  reminderType: TodoReminderType
): { title: string; body: string } => {
  const slot = SLOT_LABEL[todo.dueTimeSlot] || 'today';
  const detail = todo.description ? ` — ${todo.description}` : '';
  switch (reminderType) {
    case 'DUE_TODAY_SLOT':
      return { title: `⏰ Task due today: ${todo.title}`, body: `Scheduled for ${slot}${detail}`.slice(0, 1000) };
    case 'DAY_BEFORE':
      return { title: `📅 Due tomorrow: ${todo.title}`, body: `Heads-up! This task is due tomorrow${detail}`.slice(0, 1000) };
    case 'DUE_DATE_EVENING':
      return {
        title: `🌙 Still pending: ${todo.title}`,
        body: `This task is due today and is not completed yet${detail}`.slice(0, 1000)
      };
  }
};

export class TodoReminderService {
  /** Read the next week of task alerts for Expo Go, which can schedule only local notifications. */
  static async getDeviceSchedule(userId: string, now = new Date()) {
    const prefs = await NotificationService.getPreferences(userId);
    const enabled = prefs.pushEnabled && prefs.todoReminders;
    if (!enabled) return { enabled, timezone: prefs.timezone, reminders: [] };

    const user = new mongoose.Types.ObjectId(userId);
    const today = getZonedParts(now, prefs.timezone).date;
    const dates = Array.from({ length: deviceScheduleDays }, (_, offset) => addDaysToDateStr(today, offset));
    const repeatRules = await DailyLogService.prepareReminderDates(user, dates);
    const pending = await Todo.find({
      userId: user, isCompleted: false, removedAt: { $exists: false },
      dueDate: { $gte: new Date(`${today}T00:00:00Z`), $lt: new Date(`${addDaysToDateStr(today, deviceScheduleDays + 1)}T00:00:00Z`) }
    }).select('_id dueDate dueTimeSlot sheetDate repeatRuleId');
    const reminders = [];
    for (const task of pending) {
      if (!task.dueDate) continue;
      const due = dueDateStr(task.dueDate);
      if (task.repeatRuleId && task.sheetDate) {
        const enabled = dates.includes(task.sheetDate)
          ? repeatRules.get(task.sheetDate)?.has(String(task.repeatRuleId))
          : await DailyLogService.repeatIsEnabled(user, task.sheetDate, task.repeatRuleId);
        if (!enabled) continue;
      }
      const todoId = String(task._id);
      const sheetDate = task.sheetDate || due;
      const slot = task.dueTimeSlot || 'MORNING';
      const deadline = getZonedReminderTime(due, SLOT_START_HOUR[slot], prefs.timezone);
      if (dates.includes(due)) {
        // A missed slot can be shown once on the same day after the phone syncs.
        reminders.push({ id: `${todoId}:${due}:${slot}:due`, todoId, sheetDate, at: deadline.toISOString(), kind: 'due' as const });
        if (slot === 'MORNING') {
          const evening = getZonedReminderTime(due, SLOT_START_HOUR.EVENING, prefs.timezone);
          reminders.push({ id: `${todoId}:${due}:${slot}:evening`, todoId, sheetDate, at: evening.toISOString(), kind: 'evening' as const });
        }
      }
      if (!task.repeatRuleId || task.sheetDate !== due) {
        const previousDay = addDaysToDateStr(due, -1);
        if (dates.includes(previousDay)) {
          const headsUp = getZonedReminderTime(previousDay, dayBeforeHour, prefs.timezone);
          reminders.push({ id: `${todoId}:${due}:${slot}:before`, todoId, sheetDate, at: headsUp.toISOString(), kind: 'before' as const });
        }
      }
    }
    reminders.sort((left, right) => left.at.localeCompare(right.at));
    return { enabled, timezone: prefs.timezone, reminders };
  }

  /**
   * Evaluates incomplete to-dos and sends push reminders in each user's own timezone.
   *
   * Rules (unchanged from the previous email implementation):
   * 1. Due today: remind once the selected slot starts (Morning >= 9:00, Evening >= 17:00, Night >= 21:00).
   * 2. Due tomorrow: remind once, the day before.
   * 3. Due today and still incomplete at >= 17:00: one evening follow-up
   *    (for Morning tasks, or after the slot reminder was delivered).
   * Duplicates are prevented twice: by the todo's remindersSent flags and by the
   * notification dedupe key (which includes due date + slot: editing only the title never re-sends,
   * while rescheduling re-arms the reminders).
   */
  static async evaluateReminders(options: { userId?: string; now?: Date } = {}): Promise<{
    evaluated: number;
    remindersSentCount: number;
  }> {
    const now = options.now || new Date();
    const earliest = getZonedParts(now, 'Etc/GMT+12').date;
    const latest = getZonedParts(now, 'Pacific/Kiritimati').date;
    const filter: Record<string, any> = {
      isCompleted: false,
      removedAt: { $exists: false },
      dueDate: { $gte: new Date(`${earliest}T00:00:00Z`), $lt: new Date(`${addDaysToDateStr(latest, 2)}T00:00:00Z`) }
    };
    if (options.userId) filter.userId = new mongoose.Types.ObjectId(options.userId);

    const currentRepeats = await DailyLogService.prepareReminders(now, options.userId);
    const [pendingTodos, manualCount] = await Promise.all([
      Todo.find(filter),
      options.userId ? Todo.countDocuments({
        userId: options.userId, isCompleted: false, removedAt: { $exists: false },
        repeatRuleId: { $exists: false }, dueDate: { $type: 'date' }
      }) : Promise.resolve(null)
    ]);
    const evaluated = manualCount === null ? pendingTodos.length : manualCount + pendingTodos.filter((todo) => todo.repeatRuleId).length;
    if (pendingTodos.length === 0) return { evaluated, remindersSentCount: 0 };

    // Resolve each user's timezone once
    const userIds = [...new Set(pendingTodos.map((t) => String(t.userId)))];
    const prefs = await NotificationPreference.find({ userId: { $in: userIds } }).select('userId timezone');
    const tzByUser = new Map(prefs.map((p) => [String(p.userId), p.timezone]));

    let remindersSentCount = 0;

    for (const todo of pendingTodos) {
      if (!todo.dueDate) continue;
      try {
        const tz = tzByUser.get(String(todo.userId)) || config.defaultTimezone;
        const local = getZonedParts(now, tz);
        const due = dueDateStr(todo.dueDate);
        if (todo.repeatRuleId && todo.sheetDate) {
          const current = currentRepeats.get(String(todo.userId));
          if (todo.sheetDate === due && due !== local.date) continue;
          const enabled = current?.date === todo.sheetDate
            ? current.ruleIds.has(String(todo.repeatRuleId))
            : await DailyLogService.repeatIsEnabled(todo.userId, todo.sheetDate, todo.repeatRuleId);
          if (!enabled) continue;
        }
        const slot: DueTimeSlot = todo.dueTimeSlot || 'MORNING';
        const sent = todo.remindersSent || { dueSlot: false, dayBefore: false, dueEvening: false };

        const toSend: TodoReminderType[] = [];
        const markHandled: TodoReminderType[] = [];
        if (due === local.date) {
          const slotReached = local.hour >= SLOT_START_HOUR[slot];
          // Evening/Night slot reminders already fire at/after 17:00, so a separate
          // "still pending" follow-up would be a duplicate; it only applies to Morning tasks.
          const eveningDue = slot === 'MORNING' && local.hour >= 17 && !sent.dueEvening;
          if (slotReached && !sent.dueSlot) {
            toSend.push('DUE_TODAY_SLOT');
            // Task added late in the day: one push is enough
            if (eveningDue) markHandled.push('DUE_DATE_EVENING');
          } else if (eveningDue) {
            toSend.push('DUE_DATE_EVENING');
          }
        } else if (due === addDaysToDateStr(local.date, 1) && !sent.dayBefore) {
          toSend.push('DAY_BEFORE');
        }

        for (const reminderType of toSend) {
          const delivered = await this.sendReminder(todo, reminderType, due);
          if (delivered) remindersSentCount++;
        }
        for (const reminderType of markHandled) {
          await Todo.updateOne(this.reminderFilter(todo), { $set: { [`remindersSent.${FLAG_BY_TYPE[reminderType]}`]: true } });
        }
      } catch (err: any) {
        console.warn(`[Todo Reminders] Failed to evaluate todo ${todo._id}:`, err?.message || err);
      }
    }

    return { evaluated, remindersSentCount };
  }

  /** Creates the notification and flips the matching remindersSent flag. Returns true if a new reminder was created. */
  private static async sendReminder(todo: ITodo, reminderType: TodoReminderType, due: string): Promise<boolean> {
    if (!(await Todo.exists(this.reminderFilter(todo)))) return false;
    const { title, body } = buildTodoReminderContent(todo, reminderType);
    const result = await NotificationService.notify({
      userId: todo.userId,
      type: 'TODO_REMINDER',
      title,
      body,
      data: { todoId: String(todo._id), reminderType, dueDate: due, sheetDate: todo.sheetDate || due, dueTimeSlot: todo.dueTimeSlot },
      dedupeKey: `todo:${todo._id}:${due}:${todo.dueTimeSlot || 'MORNING'}:${reminderType}`,
      queueOnly: true
    });

    // CREATED, DUPLICATE (already sent earlier) and DISABLED (user opted out) all mean
    // "this reminder is handled" - mark it so it is not re-evaluated every minute.
    await Todo.updateOne(
      this.reminderFilter(todo),
      { $set: { [`remindersSent.${FLAG_BY_TYPE[reminderType]}`]: true } }
    );
    if (!todo.remindersSent) todo.remindersSent = { dueSlot: false, dayBefore: false, dueEvening: false };
    todo.remindersSent[FLAG_BY_TYPE[reminderType]] = true;

    return result.status === 'CREATED';
  }

  private static reminderFilter(todo: ITodo) {
    return { _id: todo._id, dueDate: todo.dueDate, dueTimeSlot: todo.dueTimeSlot, isCompleted: false, removedAt: { $exists: false } };
  }
}
