export const riskBadges = {
  incompatible: { label: 'Browser-incompatible', classes: 'bg-red-500/15 text-red-700 dark:text-red-300 border border-red-500/40' },
  high: { label: 'High web risk', classes: 'bg-orange-500/15 text-orange-700 dark:text-orange-300 border border-orange-500/40' },
  moderate: { label: 'Moderate web risk', classes: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/40' },
  low: { label: 'Low static risk', classes: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/40' },
};

export function riskBadge(level) {
  return riskBadges[level] || { label: 'Not scanned', classes: 'bg-gray-500/15 text-gray-700 dark:text-gray-300 border border-gray-500/40' };
}

export function findingColorClass(level) {
  if (level === 'incompatible') return 'text-red-600 dark:text-red-300';
  if (level === 'high') return 'text-orange-600 dark:text-orange-300';
  if (level === 'moderate') return 'text-amber-600 dark:text-amber-300';
  return 'text-emerald-600 dark:text-emerald-300';
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const gb = bytes / (1024 ** 3);
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  return `${(bytes / (1024 ** 2)).toFixed(0)} MB`;
}

export function lintStatusLabel(lint) {
  if (!lint) return { label: 'Not run', colorClass: 'text-gray-500 dark:text-gray-400' };
  if (lint.status === 'completed') {
    return lint.issueCount === 0
      ? { label: 'Lint clean (0 notes)', colorClass: 'text-emerald-600 dark:text-emerald-300' }
      : { label: `${Number(lint.issueCount || 0).toLocaleString()} lint notes`, colorClass: 'text-amber-600 dark:text-amber-300' };
  }
  if (lint.status === 'timeout') return { label: 'Lint timed out', colorClass: 'text-amber-600 dark:text-amber-300' };
  return { label: 'Lint failed to complete', colorClass: 'text-red-600 dark:text-red-300' };
}

export function preflightSummaryLine(report) {
  if (!report?.counts) return '';
  const c = report.counts;
  const externalized = report.checks?.progressive?.externalizedImageCount;
  const ext = Number.isFinite(externalized) ? ` · ${externalized.toLocaleString()} externalized` : '';
  return `${c.scripts.toLocaleString()} scripts · ${c.images.toLocaleString()} images · ${c.videos} videos${ext}`;
}
