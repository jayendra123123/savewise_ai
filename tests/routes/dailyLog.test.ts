import request from 'supertest';
import mongoose from 'mongoose';
import { createApp } from '../../src/app';
import { config } from '../../src/config/env';
import { DailyRepeat } from '../../src/models/DailyRepeat';
import { DailySheet } from '../../src/models/DailySheet';
import { Notification } from '../../src/models/Notification';
import { NotificationPreference } from '../../src/models/NotificationPreference';
import { Todo } from '../../src/models/Todo';
import { TodoReminderService } from '../../src/services/todoReminderService';
import { addDaysToDateStr } from '../../src/utils/timezone';

const api = request(createApp());
const date = new Date().toISOString().slice(0, 10);
const tomorrow = addDaysToDateStr(date, 1);
const nextDay = addDaysToDateStr(date, 2);

async function register(label: string) {
  const response = await api.post('/api/auth/register').send({
    fullName: `Daily log ${label}`, email: `daily-${label}@savewise.test`, password: 'TestPassword123!'
  }).expect(201);
  const { tokens, user } = response.body.data;
  const auth = { Authorization: `Bearer ${tokens.accessToken}` };
  await api.put('/api/notifications/preferences').set(auth).send({ timezone: 'UTC', pushEnabled: false }).expect(200);
  return { auth, id: user.id as string };
}

describe('Daily Log', () => {
  let owner: Awaited<ReturnType<typeof register>>;
  let other: Awaited<ReturnType<typeof register>>;

  beforeAll(async () => {
    await mongoose.connect(config.mongodbUri);
    await Promise.all([DailySheet.init(), DailyRepeat.init(), Notification.init(), NotificationPreference.init(), Todo.init()]);
    owner = await register('owner');
    other = await register('other');
  });

  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase();
    await mongoose.disconnect();
  });

  const getSheet = async (day: string) => (await api.get(`/api/todos/daily/${day}`).set(owner.auth).expect(200)).body.data;

  it('protects each account and rejects invalid calendar dates', async () => {
    await api.get(`/api/todos/daily/${date}`).expect(401);
    await api.get('/api/todos/daily/2025-02-29').set(owner.auth).expect(422);
    await api.post('/api/todos').set(owner.auth).send({ title: 'Invalid', dueDate: '2026-04-31T12:00:00Z' }).expect(422);
    await api.post('/api/todos/repeats').set(owner.auth).send({ title: 'Retroactive repeat', startsOn: addDaysToDateStr(date, -1) }).expect(422);
    await api.put(`/api/todos/daily/${date}`).set(owner.auth).send({ title: 'My daily sheet', notes: 'My notes' }).expect(200);
    const result = await api.get(`/api/todos/daily/${date}`).set(other.auth).expect(200);
    expect(result.body.data).toMatchObject({ title: '', notes: '', tasks: [] });
  });

  it('shares legacy and newly scheduled tasks across views and moves a task independently of its deadline', async () => {
    const legacy = await Todo.create({ userId: owner.id, title: 'Legacy deadline', dueDate: new Date(`${date}T12:00:00Z`) });
    const { body } = await api.post('/api/todos').set(owner.auth).send({
      title: 'Bring receipts', category: 'Household', priority: 'HIGH', sheetDate: date, dueDate: tomorrow
    }).expect(201);
    const id = body.data._id;
    expect((await getSheet(date)).tasks.map((todo: any) => todo._id)).toEqual(expect.arrayContaining([String(legacy._id), id]));
    expect((await getSheet(tomorrow)).tasks).toHaveLength(0);
    await api.put(`/api/todos/${id}`).set(other.auth).send({ isCompleted: true }).expect(404);
    const updated = await api.put(`/api/todos/${id}`).set(owner.auth).send({ sheetDate: tomorrow, isCompleted: true }).expect(200);
    expect(updated.body.data.completedAt).toBeTruthy();
    expect((await getSheet(tomorrow)).tasks[0]).toMatchObject({ _id: id, dueDate: `${tomorrow}T00:00:00.000Z`, isCompleted: true });
    expect((await getSheet(date)).tasks).toHaveLength(1);
    const all = await api.get('/api/todos').set(owner.auth).expect(200);
    expect(all.body.data).toContainEqual(expect.objectContaining({ _id: id, category: 'Household', priority: 'HIGH', isCompleted: true }));
  });

  it('materializes daily repeats once and isolates completion, schedule changes and deleted occurrences', async () => {
    const { body } = await api.post('/api/todos/repeats').set(owner.auth).send({ title: 'Check budget', startsOn: date }).expect(201);
    const rule = body.data.id;
    await api.put(`/api/todos/repeats/${rule}`).set(other.auth).send({ title: 'Unauthorized edit' }).expect(404);
    const sheets = await Promise.all(Array.from({ length: 5 }, () => getSheet(date)));
    const entries = sheets.map((sheet) => sheet.tasks.filter((task: any) => task.repeatRuleId === rule));
    expect(entries.every((tasks) => tasks.length === 1 && tasks[0]._id === entries[0][0]._id)).toBe(true);
    await api.put(`/api/todos/${entries[0][0]._id}`).set(owner.auth).send({ isCompleted: true }).expect(200);
    const advance = (await getSheet(tomorrow)).tasks.find((task: any) => task.repeatRuleId === rule);
    expect(advance).toMatchObject({ title: 'Check budget', isCompleted: false });
    await api.put(`/api/todos/repeats/${rule}`).set(owner.auth).send({ title: 'Review budget', category: 'Budget', dueTimeSlot: 'NIGHT' }).expect(200);
    const updated = (await getSheet(tomorrow)).tasks.find((task: any) => task.repeatRuleId === rule);
    expect(updated).toMatchObject({ _id: advance._id, title: 'Review budget', dueTimeSlot: 'NIGHT' });
    expect((await getSheet(date)).tasks.find((task: any) => task.repeatRuleId === rule)).toMatchObject({ title: 'Check budget', isCompleted: true });
    await api.delete(`/api/todos/${updated._id}`).set(owner.auth).expect(200);
    expect((await getSheet(tomorrow)).tasks.some((task: any) => task.repeatRuleId === rule)).toBe(false);
    expect((await getSheet(nextDay)).tasks.some((task: any) => task.repeatRuleId === rule)).toBe(true);
    await api.delete(`/api/todos/repeats/${rule}`).set(owner.auth).expect(200);
    expect((await getSheet(nextDay)).tasks.some((task: any) => task.repeatRuleId === rule)).toBe(false);
    expect((await getSheet(date)).tasks.some((task: any) => task.repeatRuleId === rule)).toBe(true);
  });

  it('clears exactly one sheet while keeping standalone tasks and other dates', async () => {
    await api.put(`/api/todos/daily/${tomorrow}`).set(owner.auth).send({ title: 'Tomorrow plan' }).expect(200);
    await api.delete(`/api/todos/daily/${date}`).set(owner.auth).expect(200);
    expect(await getSheet(date)).toMatchObject({ title: '', notes: '', showRepeats: false, customized: false, tasks: [] });
    expect(await getSheet(tomorrow)).toMatchObject({ title: 'Tomorrow plan' });
    expect((await api.get('/api/todos').set(owner.auth).expect(200)).body.data.some((task: any) => task.title === 'Legacy deadline')).toBe(true);
    await api.post('/api/todos').set(owner.auth).send({ title: 'Fresh task', sheetDate: date }).expect(201);
    expect((await getSheet(date)).tasks).toEqual([expect.objectContaining({ title: 'Fresh task' })]);
  });

  it('queues a recurring reminder without opening the sheet, with a link to that date', async () => {
    await api.post('/api/todos/repeats').set(other.auth).send({ title: 'Unopened log', startsOn: date, dueTimeSlot: 'EVENING' }).expect(201);
    await TodoReminderService.evaluateReminders({ userId: other.id, now: new Date(`${date}T18:00:00Z`) });
    const notification = await Notification.findOne({ userId: other.id, type: 'TODO_REMINDER' });
    expect(notification?.data).toMatchObject({ screen: 'TodoList', sheetDate: date, reminderType: 'DUE_TODAY_SLOT' });
    await TodoReminderService.evaluateReminders({ userId: other.id, now: new Date(`${date}T18:02:00Z`) });
    expect(await Notification.countDocuments({ userId: other.id })).toBe(1);
  });

  it('offers an Expo Go schedule at 5 PM in the account timezone, even if a server reminder was already recorded', async () => {
    const member = await register('local-reminder');
    await api.put('/api/notifications/preferences').set(member.auth).send({ timezone: 'Asia/Kolkata', pushEnabled: true }).expect(200);
    const deadline = '2026-03-09';
    const task = await Todo.create({
      userId: member.id, title: 'Evening reminder', dueDate: new Date(`${deadline}T12:00:00Z`),
      dueTimeSlot: 'EVENING', remindersSent: { dueSlot: true, dayBefore: true, dueEvening: false }
    });
    await Todo.create({ userId: owner.id, title: 'Different account', dueDate: task.dueDate, dueTimeSlot: 'EVENING' });

    const lateInIndia = new Date(`${deadline}T11:42:00Z`);
    const plan = await TodoReminderService.getDeviceSchedule(member.id, lateInIndia);
    expect(plan).toMatchObject({ enabled: true, timezone: 'Asia/Kolkata', reminders: [
      { todoId: String(task._id), sheetDate: deadline, at: `${deadline}T11:30:00.000Z`, kind: 'due' }
    ] });
    expect(plan.reminders).toHaveLength(1);

    await api.put('/api/notifications/preferences').set(member.auth).send({ timezone: 'America/New_York' }).expect(200);
    const springClock = await TodoReminderService.getDeviceSchedule(member.id, new Date(`${deadline}T20:00:00Z`));
    expect(springClock.reminders[0].at).toBe(`${deadline}T21:00:00.000Z`);

    await api.put(`/api/todos/${task._id}`).set(member.auth).send({ isCompleted: true }).expect(200);
    expect((await TodoReminderService.getDeviceSchedule(member.id, lateInIndia)).reminders).toEqual([]);
    await api.get('/api/todos/reminder-schedule').expect(401);
    await api.put('/api/notifications/preferences').set(member.auth).send({ todoReminders: false }).expect(200);
    expect((await api.get('/api/todos/reminder-schedule').set(member.auth).expect(200)).body.data)
      .toMatchObject({ enabled: false, reminders: [] });
  });
});
