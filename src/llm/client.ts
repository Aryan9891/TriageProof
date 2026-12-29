import { GoogleGenAI } from '@google/genai';
import type { z } from 'zod';

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

export class LLMError extends Error {
  constructor(
    message: string,
    public readonly code: 'QUOTA_EXCEEDED' | 'TIMEOUT' | 'MALFORMED_OUTPUT' | 'CIRCUIT_OPEN' | 'API_ERROR',
    public readonly status?: number,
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
}

export interface LLMClient {
  generateStructured<T>(params: GenerateStructuredParams<T>): Promise<GenerateStructuredResult<T>>;
}

export interface GeminiClientOptions {
  apiKey?: string;
  model?: string;
  maxRetries?: number;
  baseDelayMs?: number;
  circuitBreakerThreshold?: number;
  circuitCooldownMs?: number;
}

export class GeminiLLMClient implements LLMClient {
  private readonly ai: GoogleGenAI | null;
  private readonly model: string;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly cbThreshold: number;
  private readonly cbCooldownMs: number;

  private consecutiveQuotaErrors = 0;
  private circuitOpenUntil = 0;

  constructor(options: GeminiClientOptions = {}) {
    const key = options.apiKey ?? process.env.GEMINI_API_KEY;
    this.ai = key ? new GoogleGenAI({ apiKey: key }) : null;
    this.model = options.model ?? DEFAULT_GEMINI_MODEL;
    this.maxRetries = options.maxRetries ?? 2;
    this.baseDelayMs = options.baseDelayMs ?? 400;
    this.cbThreshold = options.circuitBreakerThreshold ?? 2;
    this.cbCooldownMs = options.circuitCooldownMs ?? 60000;
  }

  isConfigured(): boolean {
    return this.ai !== null;
  }

  private checkCircuit(): void {
    if (Date.now() < this.circuitOpenUntil) {
      throw new LLMError('Circuit breaker is open after repeated 429/503 responses.', 'CIRCUIT_OPEN', 503);
    }
  }

  private recordQuotaFailure(): void {
    this.consecutiveQuotaErrors++;
    if (this.consecutiveQuotaErrors >= this.cbThreshold) {
      this.circuitOpenUntil = Date.now() + this.cbCooldownMs;
    }
  }

  private recordSuccess(): void {
    this.consecutiveQuotaErrors = 0;
    this.circuitOpenUntil = 0;
  }

  async generateStructured<T>(
    params: GenerateStructuredParams<T>,
  ): Promise<GenerateStructuredResult<T>> {
    if (!this.ai) {
      throw new LLMError('GEMINI_API_KEY is not configured.', 'QUOTA_EXCEEDED', 503);
    }
    this.checkCircuit();

    const timeoutMs = params.timeoutMs ?? 8000;
    let lastErr: unknown;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const raw = await this.callWithTimeout(
          params.systemPrompt,
          params.userPrompt,
          timeoutMs,
        );
        this.recordSuccess();

        const parsed = parseAndValidateJson(raw.text, params.schema);
        if (parsed.ok) {
          return { data: parsed.data, tokensUsed: raw.tokensUsed, repaired: false };
        }

        // Single-pass JSON repair
        const repairPrompt = `Fix the following malformed JSON so it strictly matches the required schema (${params.schemaName}). Return ONLY valid JSON, no markdown.\n\nError: ${parsed.error}\n\nMalformed output:\n${raw.text.slice(0, 2500)}`;
        const repairedRaw = await this.callWithTimeout(
          'You repair malformed JSON into valid JSON matching the user schema. Output JSON only.',
          repairPrompt,
          Math.min(timeoutMs, 5000),
        );
        const repairedParsed = parseAndValidateJson(repairedRaw.text, params.schema);
        if (repairedParsed.ok) {
          return {
            data: repairedParsed.data,
            tokensUsed: raw.tokensUsed + repairedRaw.tokensUsed,
            repaired: true,
          };
        }

        throw new LLMError(
          `Malformed model output after repair: ${repairedParsed.error}`,
          'MALFORMED_OUTPUT',
        );
      } catch (err) {
        lastErr = err;
        if (err instanceof LLMError && (err.code === 'MALFORMED_OUTPUT' || err.code === 'CIRCUIT_OPEN')) {
          throw err;
        }
        const status = extractHttpStatus(err);
        if (status === 429 || status === 503) {
          this.recordQuotaFailure();
          if (Date.now() < this.circuitOpenUntil) {
            throw new LLMError(`Gemini ${status} tripped circuit breaker.`, 'QUOTA_EXCEEDED', status);
          }
        }
        if (attempt < this.maxRetries) {
          const jitter = Math.floor(Math.random() * 150);
          const delay = this.baseDelayMs * 2 ** attempt + jitter;
          await new Promise((r) => setTimeout(r, delay));
        }
      }
    }

    if (lastErr instanceof LLMError) throw lastErr;
    const status = extractHttpStatus(lastErr);
    if (status === 429 || status === 503) {
      throw new LLMError(`Gemini API ${status}`, 'QUOTA_EXCEEDED', status);
    }
    throw new LLMError(
      lastErr instanceof Error ? lastErr.message : String(lastErr),
      'API_ERROR',
      status,
    );
  }

  private async callWithTimeout(
    systemPrompt: string,
    userPrompt: string,
    timeoutMs: number,
  ): Promise<{ text: string; tokensUsed: number }> {
    if (!this.ai) {
      throw new LLMError('GEMINI_API_KEY is not configured.', 'QUOTA_EXCEEDED', 503);
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new LLMError(`Gemini call timed out after ${timeoutMs}ms`, 'TIMEOUT', 504));
      }, timeoutMs);
    });

    try {
      const response = await Promise.race([
        this.ai.models.generateContent({
          model: this.model,
          contents: userPrompt,
          config: {
            systemInstruction: systemPrompt,
            responseMimeType: 'application/json',
            temperature: 0.1,
          },
        }),
        timeoutPromise,
      ]);

      const text = response.text ?? '';
      const usage = response.usageMetadata;
      const tokensUsed =
        (usage?.promptTokenCount ?? 0) + (usage?.candidatesTokenCount ?? 0);
      return { text, tokensUsed };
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
  }
  return undefined;
}
