import { SUBMISSION_STATUS_LABELS } from '../../config/constants';

export function StatusBadge({ status }: { status: string }) {
  const normalized = status.toLowerCase();
  let tone = 'neutral';
  if (
    normalized === 'completed' ||
    normalized === 'final' ||
    normalized === 'evaluation_completed' ||
    normalized === 'active' ||
    normalized === 'ready' ||
    normalized === 'rendered'
  ) {
    tone = 'completed';
  } else if (
    normalized === 'pending' ||
    normalized === 'under_evaluation' ||
    normalized === 'uploading' ||
    normalized === 'standby'
  ) {
    tone = 'pending';
  } else if (normalized === 'administratively_reopened' || normalized === 'not_submitted') {
    tone = 'info';
  } else if (normalized === 'failed' || normalized === 'unavailable' || normalized === 'full') {
    tone = 'error';
  }

  const label = SUBMISSION_STATUS_LABELS[normalized] ?? status.replace(/_/g, ' ');
  return <span className={`status-badge ${tone}`}>{label}</span>;
}

