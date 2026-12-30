import {
  LLMError,
  parseAndValidateJson,
  type GenerateStructuredParams,
  type GenerateStructuredResult,
  type LLMClient,
} from '@/llm/client';

export type FakeFault =
  | { type: 'none' }
  | { type: '429' }
  | { type: '503' }
  | { type: 'timeout' }
  | { type: 'malformed_json' }
  | { type: 'throw'; message: string };

export interface FakeLLMOptions {
  /** Map of schemaName -> response object (or array of responses for retries). */
  responses?: Record<string, unknown | unknown[]>;
  /** Fault to inject on a specific schemaName, or '*' for all calls. */
  faults?: Record<string, FakeFault>;
  tokensPerCall?: number;
}

export class FakeLLMClient implements LLMClient {
  public readonly calls: Array<{ schemaName: string; userPrompt: string }> = [];
  private readonly callCounts = new Map<string, number>();
  private readonly responses: Record<string, unknown | unknown[]>;
  private readonly faults: Record<string, FakeFault>;
  private readonly tokensPerCall: number;

  constructor(options: FakeLLMOptions = {}) {
    this.responses = options.responses ?? {};
    this.faults = options.faults ?? {};
    this.tokensPerCall = options.tokensPerCall ?? 120;
  }

  async generateStructured<T>(
    params: GenerateStructuredParams<T>,
  ): Promise<GenerateStructuredResult<T>> {
    this.calls.push({ schemaName: params.schemaName, userPrompt: params.userPrompt });

    const count = this.callCounts.get(params.schemaName) ?? 0;
    this.callCounts.set(params.schemaName, count + 1);

    const fault = this.faults[params.schemaName] ?? this.faults['*'] ?? { type: 'none' };
    if (fault.type === '429') {
      throw new LLMError('Fake 429 Too Many Requests', 'QUOTA_EXCEEDED', 429);
    }
    if (fault.type === '503') {
      throw new LLMError('Fake 503 Service Unavailable', 'QUOTA_EXCEEDED', 503);
    }
    if (fault.type === 'timeout') {
      throw new LLMError('Fake timeout', 'TIMEOUT', 504);
    }
    if (fault.type === 'malformed_json') {
      throw new LLMError('Fake malformed JSON after repair', 'MALFORMED_OUTPUT');
    }
    if (fault.type === 'throw') {
      throw new Error(fault.message);
    }

    const scripted = this.responses[params.schemaName];
    const payload = Array.isArray(scripted)
      ? scripted[Math.min(count, scripted.length - 1)]
      : scripted;

    if (payload === undefined) {
      throw new LLMError(`No scripted fake response for ${params.schemaName}`, 'API_ERROR');
    }

    const rawJson = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const parsed = parseAndValidateJson(rawJson, params.schema);
    if (!parsed.ok) {
      throw new LLMError(`Fake response failed schema: ${parsed.error}`, 'MALFORMED_OUTPUT');
    }

    return {
      data: parsed.data,
      tokensUsed: this.tokensPerCall,
      repaired: false,
      retriesUsed: 0,
    };
  }
}
