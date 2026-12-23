export const SYNTHETIC_CREDENTIAL_DOMAIN = 'judge.kriti.internal';
export const PLAIN_USERNAME_REGEX = /^[a-z0-9._-]{3,32}$/;
export const SIMPLE_PASSWORD_MIN_LENGTH = 6;

/**
 * Normalizes a plain-text username without requiring or preserving any leading '@'.
 */
export function normalizePlainUsername(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase();
}

export function isValidPlainUsername(raw: string): boolean {
  const normalized = normalizePlainUsername(raw);
  return PLAIN_USERNAME_REGEX.test(normalized);
}

export function isSyntheticCredentialEmail(email: string | null | undefined): boolean {
  const clean = String(email ?? '').trim().toLowerCase();
  return clean.endsWith(`@${SYNTHETIC_CREDENTIAL_DOMAIN}`) || clean.endsWith('.kriti.internal');
}

export function toSyntheticCredentialEmail(usernameOrEmail: string): string {
  const clean = normalizePlainUsername(usernameOrEmail);
  if (clean.includes('@')) {
    return clean;
  }
  return `${clean}@${SYNTHETIC_CREDENTIAL_DOMAIN}`;
}

export function extractPlainUsernameFromEmail(email: string | null | undefined): string | null {
  const clean = String(email ?? '').trim().toLowerCase();
  if (!isSyntheticCredentialEmail(clean)) return null;
  const atIndex = clean.indexOf('@');
  return atIndex > 0 ? clean.slice(0, atIndex) : null;
}

export function isSimplePasswordValid(password: string): boolean {
  return String(password ?? '').length >= SIMPLE_PASSWORD_MIN_LENGTH;
}

export interface AccountIdentifierLike {
  email?: string | null;
  username?: string | null;
  auth_type?: string | null;
}

/**
 * Formats an account identifier for human display so synthetic internal addresses never leak into UI.
 */
export function formatAccountIdentifier(account: AccountIdentifierLike | null | undefined): string {
  if (!account) return '';
  if (account.username && account.username.trim()) {
    return normalizePlainUsername(account.username);
  }
  const email = String(account.email ?? '').trim().toLowerCase();
  const extracted = extractPlainUsernameFromEmail(email);
  if (extracted) return extracted;
  return email;
}
