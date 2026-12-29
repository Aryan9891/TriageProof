import type { TriageResult } from '@/types/triage';

export interface RateLimitConfig {
  perIpMaxRequests: number;
  perIpWindowMs: number;
  dailyLlmCallCap: number;
  cacheTtlMs: number;
}

const DEFAULT_CONFIG: RateLimitConfig = {
  perIpMaxRequests: 10,
  perIpWindowMs: 60_000,
  dailyLlmCallCap: Number(process.env.DAILY_LLM_CALL_CAP ?? '400') || 400,
  cacheTtlMs: 10 * 60_000,
};

export class EndpointGuard {
  private readonly config: RateLimitConfig;
  private readonly ipTimestamps = new Map<string, number[]>();
  private readonly cache = new Map<string, { expiresAt: number; result: TriageResult }>();
  private llmCallsDateUtc = currentUtcDate();
  private llmCallsToday = 0;

  constructor(config: Partial<RateLimitConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  checkIpRateLimit(ip: string, nowMs = Date.now()): { allowed: boolean; retryAfterSec?: number } {
    const windowStart = nowMs - this.config.perIpWindowMs;
    const prev = (this.ipTimestamps.get(ip) ?? []).filter((t) => t > windowStart);

    if (prev.length >= this.config.perIpMaxRequests) {
      const oldest = prev[0];
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.config.perIpWindowMs - nowMs) / 1000));
      this.ipTimestamps.set(ip, prev);
      return { allowed: false, retryAfterSec };
    }

    prev.push(nowMs);
    this.ipTimestamps.set(ip, prev);
    return { allowed: true };
  }

  canUseLlm(nowDateUtc = currentUtcDate()): { allowed: boolean; used: number; cap: number } {
    if (this.llmCallsDateUtc !== nowDateUtc) {
      this.llmCallsDateUtc = nowDateUtc;
      this.llmCallsToday = 0;
    }
    return {
      allowed: this.llmCallsToday < this.config.dailyLlmCallCap,
      used: this.llmCallsToday,
      cap: this.config.dailyLlmCallCap,
    };
  }

  recordLlmCalls(count: number, nowDateUtc = currentUtcDate()): void {
    if (this.llmCallsDateUtc !== nowDateUtc) {
      this.llmCallsDateUtc = nowDateUtc;
      this.llmCallsToday = 0;
    }
    this.llmCallsToday += Math.max(0, count);
  }

  getCachedResult(canonicalUrl: string, nowMs = Date.now()): TriageResult | null {
    const entry = this.cache.get(canonicalUrl);
    if (!entry) return null;
    if (nowMs >= entry.expiresAt) {
      this.cache.delete(canonicalUrl);
      return null;
    }
    return entry.result;
  }

  setCachedResult(canonicalUrl: string, result: TriageResult, nowMs = Date.now()): void {
    // Bound cache size to 100 entries
    if (this.cache.size >= 100) {
      const firstKey = this.cache.keys().next().value;
      if (firstKey !== undefined) this.cache.delete(firstKey);
    }
    this.cache.set(canonicalUrl, {
      expiresAt: nowMs + this.config.cacheTtlMs,
      result,
    });
  }
}

function currentUtcDate(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Extracts client IP on Vercel: first x-forwarded-for value, then x-real-ip,
 * then falls back to "unknown" (all "unknown" callers share one rate-limit bucket).
 */
export function extractClientIp(headers: Headers): string {
  const fwd = headers.get('x-forwarded-for');
  if (fwd) {
    const first = fwd.split(',')[0]?.trim();
    if (first) return first;
  }
  const realIp = headers.get('x-real-ip')?.trim();
  if (realIp) return realIp;
  return 'unknown';
}

export const globalEndpointGuard = new EndpointGuard();
