import mongoose from 'mongoose';
import { Todo, ITodo, TodoPriority, DueTimeSlot, ITodoRemindersSent } from '../models/Todo';
import { CreateTodoInput, UpdateTodoInput } from '../validators/todoValidators';

export interface TodoItemResponse {
  _id: string;
  userId: string;
  title: string;
  description: string;
  category: string;
  sheetDate: string | null;
  repeatRuleId: string | null;
  isCompleted: boolean;
  priority: TodoPriority;
  dueDate: string | null;
  dueTimeSlot: DueTimeSlot;
  remindersSent: ITodoRemindersSent;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export class TodoService {
  /**
   * Formats a mongoose Todo document into a clean API response
   */
  static formatTodo(todo: ITodo): TodoItemResponse {
    return {
      _id: todo._id.toString(),
      userId: todo.userId.toString(),
      title: todo.title,
      description: todo.description || '',
      category: todo.category || '',
      sheetDate: todo.sheetDate || null,
      repeatRuleId: todo.repeatRuleId?.toString() || null,
      isCompleted: todo.isCompleted,
      priority: todo.priority,
      dueDate: todo.dueDate ? todo.dueDate.toISOString() : null,
      dueTimeSlot: todo.dueTimeSlot || 'MORNING',
      remindersSent: todo.remindersSent || {
        dueSlot: false,
        dayBefore: false,
        dueEvening: false
      },
      completedAt: todo.completedAt ? todo.completedAt.toISOString() : null,
      createdAt: todo.createdAt.toISOString(),
      updatedAt: todo.updatedAt.toISOString()
    };
  }

  /**
   * Retrieves all todo items for the authenticated user
   */
  static async getTodos(userId: string): Promise<TodoItemResponse[]> {
    const todos = await Todo.find({
      userId: new mongoose.Types.ObjectId(userId),
      repeatRuleId: { $exists: false }
    }).sort({ isCompleted: 1, createdAt: -1 });

    return todos.map(this.formatTodo);
  }

  /**
   * Creates a new todo item for the authenticated user
   */
  static async createTodo(
    userId: string,
    data: CreateTodoInput
  ): Promise<TodoItemResponse> {
    const todo = await Todo.create({
      userId: new mongoose.Types.ObjectId(userId),
      title: data.title,
      description: data.description || '',
      category: data.category,
      sheetDate: data.sheetDate,
      sheetAssignedAt: data.sheetDate ? new Date() : undefined,
      priority: data.priority || 'MEDIUM',
      dueDate: data.dueDate ? new Date(data.dueDate) : null,
      dueTimeSlot: data.dueTimeSlot || 'MORNING',
      remindersSent: {
        dueSlot: false,
        dayBefore: false,
        dueEvening: false
      },
      isCompleted: data.isCompleted,
      completedAt: data.isCompleted ? new Date() : null
    });

    return this.formatTodo(todo);
  }

  /**
   * Updates an existing todo item
   */
  static async updateTodo(
    userId: string,
    todoId: string,
    data: UpdateTodoInput
  ): Promise<TodoItemResponse | null> {
    if (!mongoose.Types.ObjectId.isValid(todoId)) {
      return null;
    }

    const filter = { _id: todoId, userId, removedAt: { $exists: false } };
    const existing = await Todo.findOne(filter);
    if (!existing) return null;
    const updatePayload: Record<string, unknown> = {};

    if (data.title !== undefined) updatePayload.title = data.title;
    if (data.description !== undefined) updatePayload.description = data.description || '';
    if (data.category !== undefined) updatePayload.category = data.category || '';
    if (data.priority !== undefined) updatePayload.priority = data.priority;
    if (!existing.repeatRuleId && data.sheetDate !== undefined && data.sheetDate !== (existing.sheetDate || null)) {
      updatePayload.sheetDate = data.sheetDate;
      updatePayload.sheetAssignedAt = new Date();
    }

    let resetReminders = false;
    if (data.dueTimeSlot !== undefined && data.dueTimeSlot !== existing.dueTimeSlot) {
      updatePayload.dueTimeSlot = data.dueTimeSlot;
      resetReminders = true;
    }
    const dueDate = data.dueDate ? new Date(data.dueDate) : null;
    if (data.dueDate !== undefined && dueDate?.getTime() !== existing.dueDate?.getTime()) {
      updatePayload.dueDate = dueDate;
      if (!existing.sheetDate && !existing.repeatRuleId && dueDate &&
        dueDate.toISOString().slice(0, 10) !== existing.dueDate?.toISOString().slice(0, 10)) {
        updatePayload.sheetAssignedAt = new Date();
      }
      resetReminders = true;
    }
    if (resetReminders) {
      updatePayload.remindersSent = {
        dueSlot: false,
        dayBefore: false,
        dueEvening: false
      };
    }

    if (existing.repeatRuleId && Object.keys(updatePayload).length > 0) updatePayload.repeatCustomized = true;

    if (data.isCompleted !== undefined && data.isCompleted !== existing.isCompleted) {
      updatePayload.isCompleted = data.isCompleted;
      updatePayload.completedAt = data.isCompleted ? new Date() : null;
    }

    if (Object.keys(updatePayload).length === 0) return this.formatTodo(existing);
    const updated = await Todo.findOneAndUpdate(
      filter,
      { $set: updatePayload },
      { new: true, runValidators: true }
    );

    return updated ? this.formatTodo(updated) : null;
  }

  /**
   * Atomically toggles completion status for a task
   */
  static async toggleTodo(
    userId: string,
    todoId: string
  ): Promise<TodoItemResponse | null> {
    if (!mongoose.Types.ObjectId.isValid(todoId)) {
      return null;
    }

    const updated = await Todo.findOneAndUpdate(
      { _id: todoId, userId, removedAt: { $exists: false } },
      [{ $set: {
        isCompleted: { $not: ['$isCompleted'] },
        completedAt: { $cond: ['$isCompleted', null, '$$NOW'] }
      } }],
      { new: true }
    );
    return updated ? this.formatTodo(updated) : null;
  }

  /**
   * Deletes a single todo item
   */
  static async deleteTodo(
    userId: string,
    todoId: string
  ): Promise<boolean> {
    if (!mongoose.Types.ObjectId.isValid(todoId)) {
      return false;
    }

    const filter = { _id: todoId, userId };
    const skipped = await Todo.updateOne(
      { ...filter, repeatRuleId: { $exists: true }, removedAt: { $exists: false } },
      { $set: { removedAt: new Date() } }
    );
    if (skipped.modifiedCount) return true;
    const result = await Todo.deleteOne({ ...filter, repeatRuleId: { $exists: false } });

    return result.deletedCount > 0;
  }

  /**
   * Clears all completed todos for the authenticated user
   */
  static async clearCompleted(userId: string): Promise<number> {
    const result = await Todo.deleteMany({
      userId: new mongoose.Types.ObjectId(userId),
      isCompleted: true,
      repeatRuleId: { $exists: false }
    });

    return result.deletedCount;
  }
}
