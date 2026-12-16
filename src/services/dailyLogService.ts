import { AnyBulkWriteOperation, FilterQuery, HydratedDocument, Types } from 'mongoose';
import { z } from 'zod';
import { config } from '../config/env';
import { DailyRepeat, DailyRepeatFields } from '../models/DailyRepeat';
import { DailySheet } from '../models/DailySheet';
import { NotificationPreference } from '../models/NotificationPreference';
import { ITodo, Todo } from '../models/Todo';
import { addDaysToDateStr, getZonedParts } from '../utils/timezone';
import { createRepeatSchema, dailySheetSchema, repeatDetailsSchema } from '../validators/todoValidators';
import { TodoService } from './todoService';

type Repeat = HydratedDocument<DailyRepeatFields>;
type SheetDetails = z.infer<typeof dailySheetSchema>;
type RepeatDetails = z.infer<typeof repeatDetailsSchema>;

const onDate = (date: string): FilterQuery<DailyRepeatFields> => ({
  startsOn: { $lte: date },
  $or: [{ stopsOn: { $exists: false } }, { stopsOn: { $gt: date } }]
});

const updateSheet = async (userId: string, date: string, fields: SheetDetails & { customized: boolean; clearedAt?: Date }) => {
  try {
    await DailySheet.updateOne({ userId, date }, { $set: fields }, { upsert: true });
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err;
    await DailySheet.updateOne({ userId, date }, { $set: fields });
  }
};

async function materialize(userId: Types.ObjectId, date: string, repeats: Repeat[]) {
  if (!repeats.length) return;
  const existing = await Todo.find({ userId, sheetDate: date, repeatRuleId: { $in: repeats.map((repeat) => repeat._id) } })
    .select('repeatRuleId repeatVersion repeatCustomized removedAt').lean();
  const byRepeat = new Map(existing.map((entry) => [String(entry.repeatRuleId), entry]));
  const now = new Date();
  const operations: AnyBulkWriteOperation<ITodo>[] = [];
  for (const repeat of repeats) {
    const version = [...repeat.versions].reverse().find((entry) => entry.effectiveDate <= date)!;
    const { title, description, category, priority, dueTimeSlot } = version;
    const key = { userId, sheetDate: date, repeatRuleId: repeat._id };
    const values = { title, description, category, priority, dueTimeSlot, repeatVersion: version.version };
    const occurrence = byRepeat.get(repeat.id);
    if (!occurrence) {
      operations.push({ updateOne: {
        filter: key,
        update: { $setOnInsert: { ...key, ...values, dueDate: new Date(`${date}T12:00:00Z`), createdAt: now, updatedAt: now } },
        upsert: true,
        timestamps: false
      } });
    } else if (!occurrence.repeatCustomized && !occurrence.removedAt && (occurrence.repeatVersion ?? -1) < version.version) {
      operations.push({ updateOne: {
        filter: { ...key, repeatCustomized: { $ne: true }, removedAt: { $exists: false }, repeatVersion: { $lt: version.version } },
        update: { $set: values }
      } });
    }
  }
  if (!operations.length) return;
  try {
    await Todo.bulkWrite(operations, { ordered: false });
  } catch (err) {
    const errors = (err as { writeErrors?: { code: number }[] }).writeErrors;
    if (!errors?.length || errors.some((error) => error.code !== 11000)) throw err;
    await materialize(userId, date, repeats);
  }
}

export class DailyLogService {
  private static async today(userId: string, now = new Date()) {
    const prefs = await NotificationPreference.findOne({ userId }).select('timezone');
    return getZonedParts(now, prefs?.timezone || config.defaultTimezone).date;
  }

  static async get(userId: string, date: string) {
    const user = new Types.ObjectId(userId);
    const [sheet, today] = await Promise.all([
      DailySheet.findOne({ userId: user, date }), this.today(userId)
    ]);
    const repeats = sheet?.showRepeats === false ? [] : await DailyRepeat.find({ userId: user, ...onDate(date) });
    await materialize(user, date, repeats);
    const dayStart = new Date(`${date}T00:00:00Z`);
    const nextDay = new Date(dayStart.getTime() + 86400000);
    const standalone: FilterQuery<ITodo> = {
      repeatRuleId: { $exists: false },
      $or: [{ sheetDate: date }, { sheetDate: null, dueDate: { $gte: dayStart, $lt: nextDay } }]
    };
    if (sheet?.clearedAt) {
      standalone.$and = [{ $or: [
        { sheetAssignedAt: { $gt: sheet.clearedAt } },
        { createdAt: { $gt: sheet.clearedAt } }
      ] }];
    }
    const tasks = await Todo.find({
      userId: user,
      removedAt: { $exists: false },
      $or: [standalone, { sheetDate: date, repeatRuleId: { $in: repeats.map((repeat) => repeat._id) } }]
    }).sort({ isCompleted: 1, createdAt: -1, _id: -1 });
    return {
      date, today, title: sheet?.title || '', notes: sheet?.notes || '',
      showRepeats: sheet?.showRepeats ?? true,
      customized: sheet?.customized ?? false,
      tasks: tasks.map(TodoService.formatTodo)
    };
  }

  static async save(userId: string, date: string, details: SheetDetails) {
    await updateSheet(userId, date, { ...details, customized: true });
    return this.get(userId, date);
  }

  static async clear(userId: string, date: string) {
    await updateSheet(userId, date, { title: '', notes: '', showRepeats: false, customized: false, clearedAt: new Date() });
    return this.get(userId, date);
  }

  static async createRepeat(userId: string, { startsOn, ...details }: z.infer<typeof createRepeatSchema>) {
    const today = await this.today(userId);
    if (startsOn < today) throw Object.assign(new Error('Daily repeats must start today or later.'), { status: 422 });
    const repeat = await DailyRepeat.create({ userId, startsOn, versions: [{ ...details, effectiveDate: startsOn, version: 0 }] });
    return { id: repeat.id };
  }

  static async changeRepeat(userId: string, repeatId: string, details?: RepeatDetails) {
    if (!Types.ObjectId.isValid(repeatId)) return null;
    const repeat = await DailyRepeat.findOne({ _id: repeatId, userId, stopsOn: { $exists: false } });
    if (!repeat) return null;
    const tomorrow = addDaysToDateStr(await this.today(userId), 1);
    const effectiveDate = repeat.startsOn > tomorrow ? repeat.startsOn : tomorrow;
    if (details) {
      repeat.versions = repeat.versions.filter((entry) => entry.effectiveDate < effectiveDate);
      repeat.versions.push({ ...details, effectiveDate, version: repeat.__v + 1 });
    } else {
      repeat.stopsOn = effectiveDate;
    }
    try {
      await repeat.save();
    } catch (err) {
      if ((err as Error).name === 'VersionError') {
        throw Object.assign(new Error('This repeat schedule was updated. Reload the log and try again.'), { status: 409 });
      }
      throw err;
    }
    return { effectiveDate };
  }

  static async prepareReminders(now: Date, userId?: string) {
    const earliest = getZonedParts(now, 'Etc/GMT+12').date;
    const latest = getZonedParts(now, 'Pacific/Kiritimati').date;
    const filter = { startsOn: { $lte: latest }, $or: [{ stopsOn: { $exists: false } }, { stopsOn: { $gt: earliest } }] };
    const currentByUser = new Map<string, { date: string; showRepeats: boolean; ruleIds: Set<string> }>();
    for await (const repeat of DailyRepeat.find(userId ? { ...filter, userId } : filter).sort({ userId: 1 }).cursor()) {
      const id = repeat.userId.toString();
      let current = currentByUser.get(id);
      if (!current) {
        const date = await this.today(id, now);
        const sheet = await DailySheet.findOne({ userId: id, date }).select('showRepeats');
        current = { date, showRepeats: sheet?.showRepeats !== false, ruleIds: new Set() };
        currentByUser.set(id, current);
      }
      if (current.showRepeats && repeat.startsOn <= current.date && (!repeat.stopsOn || repeat.stopsOn > current.date)) {
        current.ruleIds.add(repeat.id);
      }
    }
    for (const [id, current] of currentByUser) {
      if (!current.ruleIds.size) continue;
      const repeats = await DailyRepeat.find({ _id: { $in: [...current.ruleIds] }, ...onDate(current.date) });
      await materialize(new Types.ObjectId(id), current.date, repeats);
    }
    return currentByUser;
  }

  static async prepareReminderDates(userId: Types.ObjectId, dates: string[]) {
    const firstDay = dates[0];
    const lastDay = dates[dates.length - 1];
    const [repeats, paused] = await Promise.all([
      DailyRepeat.find({
        userId, startsOn: { $lte: lastDay },
        $or: [{ stopsOn: { $exists: false } }, { stopsOn: { $gt: firstDay } }]
      }),
      DailySheet.find({ userId, date: { $in: dates }, showRepeats: false }).distinct('date')
    ]);
    const rulesByDate = new Map<string, Set<string>>();
    for (const date of dates) {
      if (paused.includes(date)) continue;
      const active = repeats.filter((repeat) => repeat.startsOn <= date && (!repeat.stopsOn || repeat.stopsOn > date));
      await materialize(userId, date, active);
      rulesByDate.set(date, new Set(active.map((repeat) => repeat.id)));
    }
    return rulesByDate;
  }

  static async repeatIsEnabled(userId: Types.ObjectId, date: string, repeatRuleId: Types.ObjectId) {
    const [sheet, repeat] = await Promise.all([
      DailySheet.findOne({ userId, date }).select('showRepeats'),
      DailyRepeat.exists({ _id: repeatRuleId, userId, ...onDate(date) })
    ]);
    return Boolean(repeat && sheet?.showRepeats !== false);
  }
}
