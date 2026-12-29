export interface WilsonCI {
  proportion: number;
  lower: number;
  upper: number;
}

/**
 * Computes the Wilson score 95% confidence interval for a binomial proportion k/n.
 */
export function wilsonInterval(successes: number, total: number, z = 1.96): WilsonCI {
  if (total <= 0) {
    return { proportion: 0, lower: 0, upper: 0 };
  }
  const p = successes / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const halfWidth = (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
  return {
    proportion: Number(p.toFixed(4)),
    lower: Number(Math.max(0, center - halfWidth).toFixed(4)),
    upper: Number(Math.min(1, center + halfWidth).toFixed(4)),
  };
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}
