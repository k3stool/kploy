/**
 * Parses Kubernetes CPU quantities (e.g. "2", "1500m", "250000000n") to millicores.
 */
export function parseK8sCpuToMilli(raw: string | undefined): number {
  if (!raw) return 0;
  const s = raw.trim();
  if (!s) return 0;
  if (s.endsWith('n')) {
    const n = Number(s.slice(0, -1));
    return Number.isFinite(n) ? Math.round(n / 1_000_000) : 0;
  }
  if (s.endsWith('u')) {
    const u = Number(s.slice(0, -1));
    return Number.isFinite(u) ? Math.round(u / 1_000) : 0;
  }
  if (s.endsWith('m')) {
    const m = Number(s.slice(0, -1));
    return Number.isFinite(m) ? Math.round(m) : 0;
  }
  const cores = Number(s);
  return Number.isFinite(cores) ? Math.round(cores * 1000) : 0;
}

/**
 * Parses Kubernetes memory quantities (e.g. "4009852Ki", "2Gi", "512Mi") to bytes.
 */
export function parseK8sMemoryToBytes(raw: string | undefined): number {
  if (!raw) return 0;
  const s = raw.trim();
  const match = s.match(/^([0-9]+(?:\.[0-9]+)?)\s*(Ki|Mi|Gi|Ti|K|M|G|T)?$/);
  if (!match) return 0;
  const num = Number(match[1]);
  if (!Number.isFinite(num)) return 0;
  const unit = match[2] ?? '';
  const multipliers: Record<string, number> = {
    '': 1,
    Ki: 1024,
    Mi: 1024 ** 2,
    Gi: 1024 ** 3,
    Ti: 1024 ** 4,
    K: 1000,
    M: 1000 ** 2,
    G: 1000 ** 3,
    T: 1000 ** 4,
  };
  return Math.round(num * (multipliers[unit] ?? 1));
}

export function formatBytesShort(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0Mi';
  const gi = bytes / 1024 ** 3;
  if (gi >= 1) return `${gi.toFixed(1)}Gi`;
  const mi = bytes / 1024 ** 2;
  return `${Math.round(mi)}Mi`;
}

export function formatCpuShort(milli: number): string {
  if (!Number.isFinite(milli) || milli <= 0) return '0m';
  if (milli >= 1000 && milli % 1000 === 0) return `${milli / 1000}c`;
  if (milli >= 1000) return `${(milli / 1000).toFixed(1)}c`;
  return `${Math.round(milli)}m`;
}

export function renderUsageBar(percent: number, width = 8): string {
  const clamped = Math.min(100, Math.max(0, Math.round(percent)));
  const filled = Math.round((clamped / 100) * width);
  return `${'█'.repeat(filled)}${'░'.repeat(Math.max(0, width - filled))}`;
}

export function usageColor(percent: number): 'green' | 'yellow' | 'red' {
  if (percent >= 85) return 'red';
  if (percent >= 65) return 'yellow';
  return 'green';
}
