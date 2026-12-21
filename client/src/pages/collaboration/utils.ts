import type { LedgerSeverity } from '@/db/types';

export function severityBadgeClasses(severity: LedgerSeverity | null | undefined): string {
  switch (severity) {
    case 'critical':
      return 'notice-error';
    case 'high':
      return 'notice-warn';
    case 'medium':
      return 'notice-info';
    default:
      return 'glass-inset ui-text-secondary';
  }
}
