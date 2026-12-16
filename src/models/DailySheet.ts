import mongoose, { Schema, Types } from 'mongoose';

interface DailySheetFields {
  userId: Types.ObjectId;
  date: string;
  title: string;
  notes: string;
  showRepeats: boolean;
  customized: boolean;
  clearedAt?: Date;
}

const schema = new Schema<DailySheetFields>({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  date: { type: String, required: true },
  title: { type: String, default: '', maxlength: 120 },
  notes: { type: String, default: '', maxlength: 2000 },
  showRepeats: { type: Boolean, default: true },
  customized: { type: Boolean, default: false },
  clearedAt: Date
}, { timestamps: true });

schema.index({ userId: 1, date: 1 }, { unique: true });

export const DailySheet = mongoose.model('DailySheet', schema);
