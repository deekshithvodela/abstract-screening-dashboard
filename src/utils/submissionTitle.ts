/**
 * Detects auto-generated Kriti placeholder titles (e.g. "Mohammed Fasiuddin SUB-K0WGH8",
 * "Submission K0WGH8", or exact participant name copies) so Chronicles displays
 * clean delegate names rather than redundant synthetic filenames.
 */
/**
 * Detects auto-generated Kriti placeholder titles (e.g. "Mohammed Fasiuddin SUB-K0WGH8",
 * "Submission K0WGH8", "Delegate Name - College", or exact participant/code copies)
 * so Chronicles displays clean delegate names rather than redundant synthetic filenames.
 */
export function isPlaceholderSubmissionTitle(
  title: string | null | undefined,
  participantName?: string | null,
  blindCode?: string | null,
): boolean {
  const raw = (title ?? '').trim();
  if (!raw) return true;
  const lower = raw.toLowerCase();
  if (lower.startsWith('sub-') || /\bsub-[a-z0-9]{4,}\b/i.test(raw)) {
    return true;
  }

  const cleanCode = (blindCode ?? '').trim().toLowerCase();
  const cleanParticipant = (participantName ?? '').trim().toLowerCase();

  if (
    cleanCode &&
    (lower === cleanCode ||
      lower === `submission ${cleanCode}` ||
      lower.includes(`sub-${cleanCode}`) ||
      (cleanParticipant && lower === `${cleanParticipant} ${cleanCode}`))
  ) {
    return true;
  }

  if (
    cleanParticipant &&
    (lower === cleanParticipant ||
      lower.startsWith(`${cleanParticipant} - `) ||
      lower.startsWith(`${cleanParticipant}-`))
  ) {
    return true;
  }

  return false;
}
