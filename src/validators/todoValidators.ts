import { z } from 'zod';

export const calendarDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  if (value < '0001-01-01' || value > '9999-12-30') return false;
  const date = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}, 'Enter a valid date in YYYY-MM-DD format.');

const dueDateSchema = z.string().refine((value) =>
  calendarDateSchema.safeParse(value.slice(0, 10)).success &&
  (value.length === 10 || (z.string().datetime({ offset: true }).safeParse(value).success &&
    Number.isFinite(Date.parse(value)))), 'Enter a valid date or ISO timestamp.').nullable().optional();

const title = z.string().trim().min(1, 'Task title cannot be empty').max(200);
const category = z.string().trim().max(60);
const priority = z.enum(['LOW', 'MEDIUM', 'HIGH']);
const dueTimeSlot = z.enum(['MORNING', 'EVENING', 'NIGHT']);

export const createTodoSchema = z.object({
  title,
  description: z.string().trim().max(1000).optional().default(''),
  category: category.default(''),
  priority: priority.default('MEDIUM'),
  dueTimeSlot: dueTimeSlot.default('MORNING'),
  dueDate: dueDateSchema,
  sheetDate: calendarDateSchema.nullable().optional(),
  isCompleted: z.boolean().default(false)
});

export const updateTodoSchema = z.object({
  title: title.optional(),
  description: z.string().trim().max(1000).optional().nullable(),
  category: category.optional().nullable(),
  priority: priority.optional(),
  dueTimeSlot: dueTimeSlot.optional(),
  isCompleted: z.boolean().optional(),
  dueDate: dueDateSchema,
  sheetDate: calendarDateSchema.nullable().optional()
});

export const dailySheetSchema = z.object({
  title: z.string().trim().max(120).default(''),
  notes: z.string().trim().max(2000).default(''),
  showRepeats: z.boolean().default(true)
});

export const repeatDetailsSchema = createTodoSchema.pick({ title: true, description: true, category: true, priority: true, dueTimeSlot: true });
export const createRepeatSchema = repeatDetailsSchema.extend({ startsOn: calendarDateSchema });

export type CreateTodoInput = z.infer<typeof createTodoSchema>;
export type UpdateTodoInput = z.infer<typeof updateTodoSchema>;
