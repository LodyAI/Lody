export function formatCompactNumber(value: number, locale: string | null | undefined): string {
  if (!Number.isFinite(value)) return '0';
  return new Intl.NumberFormat(locale ?? 'en', {
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(value);
}

export function formatUsdAmount(
  value: number,
  locale: string | null | undefined,
  options?: { maximumFractionDigits?: number; minimumFractionDigits?: number }
): string {
  const safeValue = Number.isFinite(value) ? value : 0;
  const abs = Math.abs(safeValue);
  return new Intl.NumberFormat(locale ?? 'en', {
    style: 'currency',
    currency: 'USD',
    ...(options?.minimumFractionDigits !== undefined
      ? { minimumFractionDigits: options.minimumFractionDigits }
      : {}),
    maximumFractionDigits: options?.maximumFractionDigits ?? (abs > 0 && abs < 1 ? 3 : 2),
  }).format(safeValue);
}

const USD_CENTS_BELOW = 1000;
const USD_COMPACT_FROM = 1_000_000_000;

export function formatUsdCompact(value: number, locale: string | null | undefined): string {
  const safeValue = Number.isFinite(value) ? value : 0;
  const abs = Math.abs(safeValue);
  if (abs < USD_CENTS_BELOW) return formatUsdAmount(safeValue, locale);
  return new Intl.NumberFormat(locale ?? 'en', {
    style: 'currency',
    currency: 'USD',
    ...(abs < USD_COMPACT_FROM
      ? { maximumFractionDigits: 0 }
      : { notation: 'compact' as const, maximumFractionDigits: 1 }),
  }).format(safeValue);
}

export function formatUsdTight(value: number, locale: string | null | undefined): string {
  const safeValue = Number.isFinite(value) ? value : 0;
  if (Math.abs(safeValue) < USD_CENTS_BELOW) return formatUsdAmount(safeValue, locale);
  return new Intl.NumberFormat(locale ?? 'en', {
    style: 'currency',
    currency: 'USD',
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(safeValue);
}
