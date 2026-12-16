import {
  FinancialContextSnapshot,
  AiCoachResponse,
  AiCoachResponseSchema
} from './aiTypes';
import { generateFallbackFinancialInsights } from './fallbackCoach';
import { generateGroqJson, isGroqConfigured } from './groqClient';

const LOG_TAG = '[Groq Financial Coach]';

export class FinancialCoachAi {
  static async generateCoaching(
    snapshot: FinancialContextSnapshot
  ): Promise<AiCoachResponse> {
    if (!isGroqConfigured()) {
      console.log(`${LOG_TAG} No valid API key provided. Using rule-grounded financial coach engine.`);
      return generateFallbackFinancialInsights(snapshot);
    }

    try {
      const prompt = `
You are the SaveWise AI Financial Coach, a friendly, encouraging, and financially prudent personal financial assistant.
Our core product philosophy is:
INCOME -> SAVE FIRST -> CONTROL SPENDING -> ANALYZE -> IMPROVE -> REACH FINANCIAL GOALS.

CRITICAL INSTRUCTIONS:
1. Grounding: Do NOT invent or alter financial figures. Use ONLY the backend-calculated numbers provided in the context snapshot.
2. Tone: Clear, direct, empathetic, and actionable. Avoid banking jargon.
3. If hasTransactions is false, provide a warm explanation that no expenses are logged for this month yet and invite the user to log their first expense.
4. If transactions exist, output strictly valid JSON matching this schema:
{
  "summary": "Concise executive overview of the month",
  "financialSummary": {
    "earnedText": "e.g. Earned ₹30,000 this month",
    "spentText": "e.g. Spent ₹12,400 across 8 transactions",
    "savedText": "e.g. Retained ₹17,600 (58.7% savings rate)",
    "targetStatusText": "e.g. On track for your ₹10,000 target with a ₹7,600 surplus",
    "momChangeText": "e.g. Spending decreased by 12% (₹1,500) vs last month"
  },
  "spendingAnalysis": {
    "overview": "Detailed overview of where most money went",
    "topCategoryInsights": ["Insight on category 1 with amounts", "Insight on category 2..."],
    "unnecessarySpending": ["Specific reducible or discretionary spending callouts..."]
  },
  "warnings": ["Warning for over-budget or high-risk categories..."],
  "saveMoreOpportunities": [
    {
      "category": "Food",
      "insight": "Your Food spending increased by ₹800 compared with last month. Reducing Food spending by ₹500 this month would increase your expected savings from ₹8,000 to ₹8,500.",
      "suggestedCut": 500,
      "potentialSavings": 500,
      "projectedSavingsTotal": 8500
    }
  ],
  "goalProgress": [
    {
      "goalTitle": "Emergency Fund",
      "progressText": "60% completed (₹30,000 of ₹50,000)",
      "advice": "At your current pace, you will reach this goal in 4 months."
    }
  ],
  "actionPlan": [
    "Practical action 1",
    "Practical action 2",
    "Practical action 3"
  ],
  "insights": ["General key takeaway 1", "General key takeaway 2"],
  "recommendations": ["Recommendation 1", "Recommendation 2"],
  "goalAdvice": ["Goal takeaway 1"],
  "disclaimer": "SaveWise AI Financial Coach insights are for educational and informational purposes only and do not constitute certified financial advice."
}

FINANCIAL DATA CONTEXT:
${JSON.stringify(snapshot, null, 2)}
`;

      const parsed = await generateGroqJson({
        prompt,
        system: 'You are a financial coaching assistant. Always respond with a single valid JSON object only.',
        logTag: LOG_TAG,
        maxTokens: 6144
      });

      // Validate response with Zod
      return AiCoachResponseSchema.parse(parsed);
    } catch (err: any) {
      console.warn(
        `${LOG_TAG} Groq API error or timeout, smoothly switching to fallback coach engine:`,
        err?.message || err
      );
      return generateFallbackFinancialInsights(snapshot);
    }
  }
}
