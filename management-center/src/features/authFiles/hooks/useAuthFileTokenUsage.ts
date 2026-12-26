import { useEffect, useState } from 'react';
import { apiClient } from '@/services/api/client';

export interface AuthFileTokenUsage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
}

interface SummaryRowPayload {
  key?: unknown;
  requests?: unknown;
  input_tokens?: unknown;
  output_tokens?: unknown;
  cached_tokens?: unknown;
  total_tokens?: unknown;
}

interface SummaryPayload {
  enabled?: unknown;
  rows?: unknown;
}

const toCount = (value: unknown): number => {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

export function formatTokenCompact(value: number): string {
  const n = Number.isFinite(value) ? Math.max(0, value) : 0;
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(0)}K`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export function useAuthFileTokenUsage() {
  const [usageMap, setUsageMap] = useState<Map<string, AuthFileTokenUsage>>(() => new Map());

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      const now = Date.now();
      // Backend allows at most a 366-day window; DB retention is 90 days so 365d covers all records.
      const from = now - 365 * 24 * 60 * 60 * 1000;
      try {
        const data = await apiClient.get<SummaryPayload>('/usage-meters/summary', {
          params: { group_by: 'auth_file', from, to: now },
        });
        if (cancelled) return;
        const next = new Map<string, AuthFileTokenUsage>();
        if (Array.isArray(data?.rows)) {
          data.rows.forEach((raw) => {
            const row = (raw ?? {}) as SummaryRowPayload;
            if (typeof row.key !== 'string' || !row.key) return;
            next.set(row.key, {
              requests: toCount(row.requests),
              inputTokens: toCount(row.input_tokens),
              outputTokens: toCount(row.output_tokens),
              cachedTokens: toCount(row.cached_tokens),
              totalTokens: toCount(row.total_tokens),
            });
          });
        }
        setUsageMap(next);
      } catch {
        // Keep previous map on transient network errors; do not break card rendering.
      }
    };

    void load();
    const timer = window.setInterval(() => {
      void load();
    }, 60_000);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  return usageMap;
}
