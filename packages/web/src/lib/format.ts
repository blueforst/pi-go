export function formatBytes(bytes?: number): string {
  if (bytes === undefined) return '';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.max(0, bytes)} B`;
}

export function formatCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1000).toFixed(1)}K`;
  return n.toLocaleString();
}

export function formatTokenLimit(n?: number, fallback = ''): string {
  if (!n) return fallback;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}

/** An unqualified value is already a token count, e.g. 128000 and 128K are equivalent. */
export function parseTokenInput(raw: string): number | undefined {
  const match = raw.trim().match(/^(\d+(?:\.\d+)?)\s*([KM])?$/i);
  if (!match) return undefined;
  const unit = match[2]?.toUpperCase();
  const places = unit === 'M' ? 6 : unit === 'K' ? 3 : 0;
  // Shift the decimal point in base ten, including for values like 1.005K.
  const [whole, fraction = ''] = match[1]!.split('.');
  if (/[1-9]/.test(fraction.slice(places))) return undefined;
  const tokens = Number(whole + fraction.slice(0, places).padEnd(places, '0'));
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
}
