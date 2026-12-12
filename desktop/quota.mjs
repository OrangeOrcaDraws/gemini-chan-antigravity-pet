import { quotaName } from '../sidecars/gemini_chan/i18n.mjs';
import { formatPercent } from '../sidecars/gemini_chan/quota-format.mjs';
import { lowQuotaThreshold, quotaEntries, quotaPool } from '../sidecars/gemini_chan/quota.mjs';

export function formatQuotaReport(quota) {
  return quotaEntries.flatMap(({ id }) => {
    const pool = quotaPool(quota, id);
    return pool ? [{ id, ...pool, percentage: formatPercent(pool.fraction) }] : [];
  });
}

export function trackQuotaStep(previous, pool) {
  if (!pool) return { baseline: previous };
  const { name, fraction, resetTime } = pool;
  const bucket = Math.floor(fraction * 10) * 10;
  const baseline = { name, fraction, resetTime, bucket };
  if (previous?.name !== name) return { baseline };
  // Keep the lowest bucket until the deadline advances or the pool refills.
  // Without a deadline, crossing back into the 90s also signals a refill.
  const hasDeadlines = previous.resetTime && resetTime;
  const refilled = fraction > previous.fraction && (
    (hasDeadlines ? resetTime > previous.resetTime : previous.fraction < 0.9 && fraction >= 0.9) ||
    fraction === 1 ||
    (previous.fraction < lowQuotaThreshold && fraction >= 0.9)
  );
  if (refilled) return { baseline };
  if (bucket >= previous.bucket) return { baseline: { ...baseline, bucket: previous.bucket } };

  return { baseline, alert: { pool, percent: formatPercent(fraction) } };
}

export function formatQuotaAlert(language, alert) {
  return alert && `${quotaName(language, alert.pool.name)} · ${alert.percent}`;
}
