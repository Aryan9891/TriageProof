import { GoogleGenAI } from '@google/genai';
import type { z } from 'zod';

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const TRANSIENT_RETRY_DELAYS_MS = [2000, 6000, 15000] as const;

export class LLMError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'QUOTA_EXCEEDED'
      | 'TIMEOUT'
      | 'MALFORMED_OUTPUT'
      | 'CIRCUIT_OPEN'
      | 'API_ERROR',
    public readonly status?: number,
    public readonly retriesUsed = 0,
  ) {
    super(message);
    this.name = 'LLMError';
  }
}

export interface GenerateStructuredParams<T> {
  systemPrompt: string;
  userPrompt: string;
  schema: z.ZodType<T>;
  schemaName: string;
  timeoutMs?: number;
}

export interface GenerateStructuredResult<T> {
  data: T;
  tokensUsed: number;
  repaired: boolean;
  retriesUsed: number;
}

export interface LLMClient {
  generateStructured<T>(params: GenerateStructuredParams<T>): Promise<GenerateStructuredResult<T>>;
}

export type RawGenerateFn = (params: {
  model: string;
  contents: string;
  systemInstruction: string;
}) => Promise<{ text: string; tokensUsed: number }>;

export interface GeminiClientOptions {
  apiKey?: string;
  model?: string;
  /** Max retries for transient 5xx (503, 500, 502, 504). Default: 3. */
  maxTransientRetries?: number;
  /** Backoff schedule in ms for transient 5xx retries. Default: [2000, 6000, 15000]. */
  retryDelaysMs?: readonly number[];
  /** Max jitter added to each retry backoff in ms. Default: 400. */
  maxJitterMs?: number;
  /** Consecutive 429/5xx failures before opening circuit breaker. Default: 5. */
  circuitBreakerThreshold?: number;
  /** Circuit breaker open duration in ms. Default: 60000. */
  circuitCooldownMs?: number;
  /** Hook called before every underlying API attempt (including retries). */
  onBeforeAttempt?: (info: { schemaName: string; attempt: number }) => Promise<void> | void;
  /** Optional custom generator for unit testing retry/circuit-breaker logic. */
  generateFn?: RawGenerateFn;
}

export class GeminiLLMClient implements LLMClient {
  private readonly ai: GoogleGenAI | null;
  private readonly generateFn: RawGenerateFn | null;
  private readonly model: string;
  private readonly maxTransientRetries: number;
  private readonly retryDelaysMs: readonly number[];
  private readonly maxJitterMs: number;
  private readonly cbThreshold: number;
  private readonly cbCooldownMs: number;
  private readonly onBeforeAttempt?: GeminiClientOptions['onBeforeAttempt'];

  private consecutiveFailures = 0;
  private circuitOpenUntil = 0;

  constructor(options: GeminiClientOptions = {}) {
    const key = options.apiKey ?? process.env.GEMINI_API_KEY;
    this.ai = key ? new GoogleGenAI({ apiKey: key }) : null;
    this.generateFn = options.generateFn ?? null;
    this.model = options.model ?? DEFAULT_GEMINI_MODEL;
    this.maxTransientRetries = options.maxTransientRetries ?? 3;
    this.retryDelaysMs = options.retryDelaysMs ?? TRANSIENT_RETRY_DELAYS_MS;
    this.maxJitterMs = options.maxJitterMs ?? 400;
    this.cbThreshold = options.circuitBreakerThreshold ?? 5;
    this.cbCooldownMs = options.circuitCooldownMs ?? 60_000;
    this.onBeforeAttempt = options.onBeforeAttempt;
  }

  isConfigured(): boolean {
    return this.ai !== null || this.generateFn !== null;
  }

  getCircuitState(): { open: boolean; consecutiveFailures: number; threshold: number } {
    return {
      open: Date.now() < this.circuitOpenUntil,
      consecutiveFailures: this.consecutiveFailures,
      threshold: this.cbThreshold,
    };
  }

  private checkCircuit(): void {
    if (Date.now() < this.circuitOpenUntil) {
      throw new LLMError(
        `Circuit breaker open after ${this.consecutiveFailures} consecutive failures.`,
        'CIRCUIT_OPEN',
        503,
      );
    }
  }

  private recordFailure(): void {
    this.consecutiveFailures++;
    if (this.consecutiveFailures >= this.cbThreshold) {
      this.circuitOpenUntil = Date.now() + this.cbCooldownMs;
    }
  }

  private recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.circuitOpenUntil = 0;
  }

  async generateStructured<T>(
    params: GenerateStructuredParams<T>,
  ): Promise<GenerateStructuredResult<T>> {
    if (!this.isConfigured()) {
      throw new LLMError('GEMINI_API_KEY is not configured.', 'QUOTA_EXCEEDED', 503);
    }
    this.checkCircuit();

    const timeoutMs = params.timeoutMs ?? 15_000;
    let retriesUsed = 0;
    let usedShort429Retry = false;
    let lastErr: unknown;

    for (let attempt = 0; ; attempt++) {
      this.checkCircuit();
      if (this.onBeforeAttempt) {
        await this.onBeforeAttempt({ schemaName: params.schemaName, attempt });
      }

      try {
        const raw = await this.callWithTimeout(params.systemPrompt, params.userPrompt, timeoutMs);
        this.recordSuccess();

        const parsed = parseAndValidateJson(raw.text, params.schema);
        if (parsed.ok) {
          return { data: parsed.data, tokensUsed: raw.tokensUsed, repaired: false, retriesUsed };
        }

        // Single-pass JSON repair
        if (this.onBeforeAttempt) {
          await this.onBeforeAttempt({ schemaName: `${params.schemaName}:repair`, attempt: 0 });
        }
        const repairPrompt = `Fix the following malformed JSON so it strictly matches the required schema (${params.schemaName}). Return ONLY valid JSON, no markdown.\n\nError: ${parsed.error}\n\nMalformed output:\n${raw.text.slice(0, 2500)}`;
        const repairedRaw = await this.callWithTimeout(
          'You repair malformed JSON into valid JSON matching the user schema. Output JSON only.',
          repairPrompt,
          Math.min(timeoutMs, 8000),
        );
        const repairedParsed = parseAndValidateJson(repairedRaw.text, params.schema);
        if (repairedParsed.ok) {
          return {
            data: repairedParsed.data,
            tokensUsed: raw.tokensUsed + repairedRaw.tokensUsed,
            repaired: true,
            retriesUsed,
          };
        }

        throw new LLMError(
          `Malformed model output after repair: ${repairedParsed.error}`,
          'MALFORMED_OUTPUT',
          undefined,
          retriesUsed,
        );
      } catch (err) {
        lastErr = err;
        if (err instanceof LLMError && (err.code === 'MALFORMED_OUTPUT' || err.code === 'CIRCUIT_OPEN')) {
          throw err;
        }

        const status = extractHttpStatus(err);

        // 429 / quota: never retry in a loop; honor short Retry-After < 30s once, otherwise stop
        if (status === 429 || (err instanceof LLMError && err.code === 'QUOTA_EXCEEDED')) {
          this.recordFailure();
          const retryAfterSec = extractRetryAfterSec(err);
          if (!usedShort429Retry && retryAfterSec !== undefined && retryAfterSec > 0 && retryAfterSec < 30) {
            usedShort429Retry = true;
            retriesUsed++;
            await new Promise((r) => setTimeout(r, retryAfterSec * 1000));
            continue;
          }
          throw new LLMError(
            `Gemini 429 rate limit / quota exceeded`,
            'QUOTA_EXCEEDED',
            429,
            retriesUsed,
          );
        }

        // 503, transient 5xx, and transient network/timeout errors: up to maxTransientRetries (3) with backoff + jitter
        const transient = isTransientError(err, status);
        if (transient && attempt < this.maxTransientRetries) {
          this.recordFailure();
          const base = this.retryDelaysMs[Math.min(attempt, this.retryDelaysMs.length - 1)] ?? 2000;
          const jitter = this.maxJitterMs > 0 ? Math.floor(Math.random() * this.maxJitterMs) : 0;
          retriesUsed++;
          await new Promise((r) => setTimeout(r, base + jitter));
          continue;
        }

        if (transient) {
          this.recordFailure();
        }
        break;
      }
    }

    if (lastErr instanceof LLMError) {
      throw new LLMError(lastErr.message, lastErr.code, lastErr.status, retriesUsed);
    }
    const status = extractHttpStatus(lastErr);
    throw new LLMError(
      lastErr instanceof Error ? lastErr.message : String(lastErr),
      'API_ERROR',
      status,
      retriesUsed,
    );
  }

  private async callWithTimeout(
    systemPrompt: string,
    userPrompt: string,
    timeoutMs: number,
  ): Promise<{ text: string; tokensUsed: number }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new LLMError(`Gemini call timed out after ${timeoutMs}ms`, 'TIMEOUT', 504));
      }, timeoutMs);
    });

    const work = this.generateFn
      ? this.generateFn({
          model: this.model,
          contents: userPrompt,
          systemInstruction: systemPrompt,
        })
      : (async () => {
          if (!this.ai) {
            throw new LLMError('GEMINI_API_KEY is not configured.', 'QUOTA_EXCEEDED', 503);
          }
          const response = await this.ai.models.generateContent({
            model: this.model,
            contents: userPrompt,
            config: {
              systemInstruction: systemPrompt,
              responseMimeType: 'application/json',
              temperature: 0.1,
            },
          });
          const text = response.text ?? '';
          const usage = response.usageMetadata;
          const tokensUsed = (usage?.promptTokenCount ?? 0) + (usage?.candidatesTokenCount ?? 0);
          return { text, tokensUsed };
        })();

    try {
      return await Promise.race([work, timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

export function parseAndValidateJson<T>(
  rawText: string,
  schema: z.ZodType<T>,
): { ok: true; data: T } | { ok: false; error: string } {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let jsonVal: unknown;
  try {
    jsonVal = JSON.parse(cleaned);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Invalid JSON syntax',
    };
  }

  const res = schema.safeParse(jsonVal);
  if (!res.success) {
    return {
      ok: false,
      error: res.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    };
  }
  return { ok: true, data: res.data };
}

function extractHttpStatus(err: unknown): number | undefined {
  if (typeof err === 'object' && err !== null) {
    const rec = err as Record<string, unknown>;
    if (typeof rec.status === 'number') return rec.status;
    if (typeof rec.code === 'number') return rec.code;
  }
  if (err instanceof Error) {
    if (/\b429\b/.test(err.message)) return 429;
    if (/\b503\b/.test(err.message)) return 503;
    if (/\b502\b/.test(err.message)) return 502;
    if (/\b504\b/.test(err.message)) return 504;
    if (/\b500\b/.test(err.message)) return 500;
  }
  return undefined;
}

function extractRetryAfterSec(err: unknown): number | undefined {
  if (typeof err === 'object' && err !== null) {
    const rec = err as Record<string, unknown>;
    if (typeof rec.retryAfterSec === 'number') return rec.retryAfterSec;
  }
  return undefined;
}

const TRANSIENT_NET_RE =
  /(?:fetch\s+failed|econnreset|etimedout|econnrefused|eai_again|enotfound|socket\s+hang\s+up|aborted|und_err_)/i;

function isTransientError(err: unknown, status?: number): boolean {
  if (status !== undefined && status >= 500 && status < 600) return true;
  if (err instanceof LLMError && err.code === 'TIMEOUT') return true;
  if (err instanceof Error) {
    if (TRANSIENT_NET_RE.test(err.message) || TRANSIENT_NET_RE.test(err.name)) return true;
    const rec = err as unknown as Record<string, unknown>;
    if (typeof rec.code === 'string' && TRANSIENT_NET_RE.test(rec.code)) return true;
    if (rec.cause instanceof Error && TRANSIENT_NET_RE.test(rec.cause.message)) return true;
    if (
      typeof rec.cause === 'object' &&
      rec.cause !== null &&
      typeof (rec.cause as Record<string, unknown>).code === 'string' &&
      TRANSIENT_NET_RE.test(String((rec.cause as Record<string, unknown>).code))
    ) {
      return true;
    }
  }
  return false;
}
