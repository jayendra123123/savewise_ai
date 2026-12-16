import mongoose, { Schema, Types } from 'mongoose';
import { DueTimeSlot, TodoPriority } from './Todo';

interface RepeatVersion {
  effectiveDate: string;
  version: number;
  title: string;
  description: string;
  category: string;
  priority: TodoPriority;
  dueTimeSlot: DueTimeSlot;
}

export interface DailyRepeatFields {
  userId: Types.ObjectId;
  startsOn: string;
  stopsOn?: string;
  versions: RepeatVersion[];
  __v: number;
}

const versionSchema = new Schema<RepeatVersion>({
  effectiveDate: { type: String, required: true },
  version: { type: Number, required: true },
  title: { type: String, required: true, maxlength: 200 },
  description: { type: String, default: '', maxlength: 1000 },
  category: { type: String, default: '', maxlength: 60 },
  priority: { type: String, enum: ['LOW', 'MEDIUM', 'HIGH'], required: true },
  dueTimeSlot: { type: String, enum: ['MORNING', 'EVENING', 'NIGHT'], required: true }
}, { _id: false });

const schema = new Schema<DailyRepeatFields>({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  startsOn: { type: String, required: true },
  stopsOn: String,
  versions: { type: [versionSchema], required: true }
}, { timestamps: true, optimisticConcurrency: true });

schema.index({ userId: 1, startsOn: 1, stopsOn: 1 });
schema.index({ stopsOn: 1, startsOn: 1 });

export const DailyRepeat = mongoose.model('DailyRepeat', schema);
