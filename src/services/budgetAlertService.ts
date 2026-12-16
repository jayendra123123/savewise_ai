import mongoose from 'mongoose';
import { Budget } from '../models/Budget';
import { FinancialProfile } from '../models/FinancialProfile';
import { ExpenseCategory } from '../models/Expense';
import { ExpenseService } from './expenseService';
import { NotificationService } from './notificationService';
import { calculateBudgetStatus } from '../calculations/financialEngine';
import { getZonedParts } from '../utils/timezone';

const CURRENCY_FALLBACK = '₹';

export class BudgetAlertService {
  /**
   * Called after an expense is created/updated. Sends at most one push per
   * (month, category, status) when the category budget reaches 80% (NEAR_LIMIT)
   * or is exceeded (OVER_BUDGET). Only the current month is checked, so back-filling
   * old expenses never produces stale alerts.
   */
  static async checkCategoryBudget(
    userId: string,
    category: ExpenseCategory,
    expenseDate: Date
  ): Promise<'NOTIFIED' | 'NONE'> {
    const monthYear = new Date(expenseDate).toISOString().slice(0, 7); // expenses are bucketed by UTC month
    const prefs = await NotificationService.getPreferences(userId);
    const currentMonth = getZonedParts(new Date(), prefs.timezone).date.slice(0, 7);
    if (monthYear !== currentMonth) return 'NONE';

    const userObjectId = new mongoose.Types.ObjectId(userId);
    const budget = await Budget.findOne({ userId: userObjectId, category, monthYear });
    if (!budget || budget.budgetAmount <= 0) return 'NONE';

    const totals = await ExpenseService.getCategoryTotals(userId, monthYear);
    const spent = totals.find((t) => t.category === category)?.amount || 0;
    const status = calculateBudgetStatus(spent, budget.budgetAmount);
    if (status.status === 'SAFE') return 'NONE';

    const profile = await FinancialProfile.findOne({ userId: userObjectId }).select('currency');
    const cur = profile?.currency || CURRENCY_FALLBACK;
    const fmt = (n: number) => `${cur}${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

    const isOver = status.status === 'OVER_BUDGET';
    const result = await NotificationService.notify({
      userId,
      type: 'BUDGET_ALERT',
      title: isOver ? `🚨 Over budget: ${category}` : `⚠️ ${category} budget ${Math.floor(status.percentageUsed)}% used`,
      body: isOver
        ? `You've spent ${fmt(spent)} against a ${fmt(budget.budgetAmount)} budget for ${category} this month (${fmt(Math.abs(status.remainingAmount))} over).`
        : `You've spent ${fmt(spent)} of your ${fmt(budget.budgetAmount)} ${category} budget. ${fmt(status.remainingAmount)} left this month.`,
      data: { category, monthYear, status: status.status, percentageUsed: status.percentageUsed },
      dedupeKey: `budget:${monthYear}:${category}:${status.status}`,
      deliverInBackground: true
    });

    return result.status === 'CREATED' ? 'NOTIFIED' : 'NONE';
  }
}
