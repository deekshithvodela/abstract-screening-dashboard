export const FINAL_SUBMISSION_WARNING =
  'IMPORTANT: This is your final blinded submission. Once submitted, your abstract cannot be edited, replaced, or re-uploaded for this event, and it must not contain any personally identifying information (no author names, emails, phone numbers, or institution names).';

export const FINAL_SUBMISSION_ACK_TEXT =
  'I confirm that this is my final abstract, it contains no personally identifying information about any delegate (such as name, email, phone, or institution), and I understand that it cannot be replaced or edited after submission.';

export const FINALS_ROUND_SUBMISSION_WARNING =
  'IMPORTANT: This is your final submission for the Finals round. Once submitted, your entry is permanently locked and cannot be edited, replaced, or re-uploaded.';

export const FINALS_ROUND_SUBMISSION_ACK_TEXT =
  'I confirm that this is my final submission and I understand that it cannot be edited, replaced, or changed after submission.';

export const FINAL_SUBMISSION_CONFIRMATION_MSG =
  'Your final submission has been received successfully. This document is now locked and cannot be modified or replaced. You can view your submitted document from your dashboard.';

export const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB

export const SUBMISSION_STATUS_LABELS: Record<string, string> = {
  not_submitted: 'Not submitted',
  uploading: 'Upload in progress',
  final: 'Final submission received',
  under_evaluation: 'Under evaluation',
  evaluation_completed: 'Evaluation completed',
  administratively_reopened: 'Reopened by administrator',
  archived: 'Removed from Screening',
  rendered: 'Rendered',
  unrendered: 'Unrendered',
};

/**
 * Participants must never see internal evaluation states until their shortlist is explicitly
 * published. Non-shortlisted and unpublished delegates remain at 'final' ('Final submission received').
 */
export function toParticipantFacingStatus(
  status: string,
  isPublishedShortlist = false,
): string {
  const normalized = status.toLowerCase();
  if (normalized === 'under_evaluation') {
    return 'final';
  }
  if (normalized === 'evaluation_completed' && !isPublishedShortlist) {
    return 'final';
  }
  return status;
}

