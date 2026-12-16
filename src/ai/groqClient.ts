import { config } from '../config/env';

/**
 * Shared Groq client (OpenAI-compatible Chat Completions API).
 *
 * - Uses Node's native fetch (no SDK dependency).
 * - JSON mode responses.
 * - Per-request timeout, retry with backoff on 429 / 5xx (honours `retry-after`).
 * - Model fallback chain: primary -> fallback model.
 *
 * Callers are expected to catch errors and use their own deterministic fallback engine.
 */

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
const MAX_RETRIES_PER_MODEL = 2;
const MAX_BACKOFF_MS = 8000;

export class GroqApiError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly retryable: boolean = false
  ) {
    super(message);
    this.name = 'GroqApiError';
  }
}

export interface GroqJsonRequest {
  /** Prompt sent as the user message. Must mention "JSON" (Groq JSON-mode requirement). */
  prompt: string;
  /** Optional system message. */
  system?: string;
  /** Log prefix used for warnings. */
  logTag?: string;
  temperature?: number;
  maxTokens?: number;
}

export function isGroqConfigured(): boolean {
  const key = config.groqApiKey;
  return Boolean(key) && key !== 'your_groq_api_key_here';
}

function getModelChain(): string[] {
  return Array.from(new Set([config.groqModel, config.groqFallbackModel].filter(Boolean)));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function parseRetryAfterMs(header: string | null, attempt: number): number {
  if (header) {
    const seconds = Number(header);
    if (!Number.isNaN(seconds)) return Math.min(seconds * 1000, MAX_BACKOFF_MS);
  }
  return Math.min(500 * 2 ** attempt, MAX_BACKOFF_MS);
}

async function callModel(model: string, req: GroqJsonRequest): Promise<string> {
  const messages = [
    ...(req.system ? [{ role: 'system', content: req.system }] : []),
    { role: 'user', content: req.prompt }
  ];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.groqTimeoutMs);

  try {
    const res = await fetch(GROQ_CHAT_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.groqApiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: req.temperature ?? 0.4,
        // Reasoning models spend tokens on thinking before the answer, so keep a generous budget.
        max_completion_tokens: req.maxTokens ?? 4096,
        response_format: { type: 'json_object' },
        ...(model.startsWith('openai/gpt-oss') ? { reasoning_effort: 'low', include_reasoning: false } : {})
      }),
      signal: controller.signal
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const retryable = res.status === 429 || res.status >= 500;
      const err = new GroqApiError(
        `Groq API ${res.status}: ${body.slice(0, 300)}`,
        res.status,
        retryable
      );
      (err as any).retryAfter = res.headers.get('retry-after');
      throw err;
    }

    const data: any = await res.json();
    const content: string | undefined = data?.choices?.[0]?.message?.content;
    if (!content || !content.trim()) {
      throw new GroqApiError('Groq API returned an empty response', res.status, true);
    }
    return content.trim();
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      throw new GroqApiError(`Groq API request timed out after ${config.groqTimeoutMs}ms`, undefined, true);
    }
    if (err instanceof GroqApiError) throw err;
    // Network-level failure
    throw new GroqApiError(`Groq API network error: ${err?.message || err}`, undefined, true);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sends a prompt to Groq and returns the parsed JSON object.
 * Tries each model in the chain, retrying transient failures (429/5xx/timeouts).
 * Throws if every model fails — callers should fall back to deterministic engines.
 */
export async function generateGroqJson<T = unknown>(req: GroqJsonRequest): Promise<T> {
  if (!isGroqConfigured()) {
    throw new GroqApiError('GROQ_API_KEY is not configured');
  }

  const tag = req.logTag || '[Groq]';
  let lastError: unknown;

  for (const model of getModelChain()) {
    for (let attempt = 0; attempt <= MAX_RETRIES_PER_MODEL; attempt++) {
      try {
        const text = await callModel(model, req);
        return JSON.parse(text) as T;
      } catch (err: any) {
        lastError = err;
        const isRetryable = err instanceof GroqApiError ? err.retryable : err instanceof SyntaxError;
        const isAuthError = err instanceof GroqApiError && (err.status === 401 || err.status === 403);

        if (isAuthError) {
          // Bad key — no point trying other models.
          throw err;
        }

        if (isRetryable && attempt < MAX_RETRIES_PER_MODEL) {
          const delay = parseRetryAfterMs(err?.retryAfter ?? null, attempt);
          console.warn(
            `${tag} Model ${model} attempt ${attempt + 1} failed (${err?.message || err}); retrying in ${delay}ms...`
          );
          await sleep(delay);
          continue;
        }

        console.warn(`${tag} Model ${model} unavailable (${err?.message || err}), trying fallback model...`);
        break;
      }
    }
  }

  throw lastError instanceof Error ? lastError : new GroqApiError('All Groq models unavailable');
}
