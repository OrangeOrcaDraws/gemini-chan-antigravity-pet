import { t } from './i18n.mjs';

export function formatPercent(fraction) {
  return Math.round((fraction + Number.EPSILON) * 100) + '%';
}

export function formatCountdown(resetTime, now = Date.now(), language = 'en') {
  const target = Date.parse(resetTime);
  if (!Number.isFinite(target)) return null;
  const remaining = target - now;
  if (remaining <= 0) return t(language, 'Reset due');
  const minutes = Math.floor(remaining / 60_000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const units = { en: ['d', 'h', 'm'], zh: [' 天', ' 小时', ' 分钟'], 'zh-TW': [' 天', ' 小時', ' 分鐘'], ja: ['日', '時間', '分'] }[language];
  const separator = language === 'ja' ? '' : ' ';
  const parts = days ? [days + units[0], hours % 24 + units[1]]
    : [...(hours ? [hours + units[1]] : []), minutes % 60 + units[2]];
  const short = { en: '<1m', zh: '不到 1 分钟', 'zh-TW': '不到 1 分鐘', ja: '1分未満' }[language];
  return t(language, 'Resets in {time}', { time: minutes ? parts.join(separator) : short });
}
