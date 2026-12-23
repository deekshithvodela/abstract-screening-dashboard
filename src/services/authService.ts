import { isLocalSandboxActive, localSandbox } from '../testing/localSandbox';
import { VerifyAccessResponse } from '../types/api';
import {
  isValidPlainUsername,
  normalizePlainUsername,
  toSyntheticCredentialEmail,
} from '../utils/usernameAuth';
import { getSupabaseClient, invokeEdgeFunction } from './supabaseClient';

const LOCAL_SIGNED_OUT_KEY = 'local_test_signed_out';
export const LOCAL_USERNAME_PROFILE_KEY = 'local_test_username_profile_id';

export function isLocalTestSignedOut(): boolean {
  return sessionStorage.getItem(LOCAL_SIGNED_OUT_KEY) === 'true';
}

export function setLocalTestSignedOut(val: boolean): void {
  if (val) {
    sessionStorage.setItem(LOCAL_SIGNED_OUT_KEY, 'true');
    sessionStorage.removeItem(LOCAL_USERNAME_PROFILE_KEY);
  } else {
    sessionStorage.removeItem(LOCAL_SIGNED_OUT_KEY);
  }
}

export async function signInWithGoogleOAuth(): Promise<void> {
  if (isLocalSandboxActive()) {
    sessionStorage.removeItem(LOCAL_USERNAME_PROFILE_KEY);
    setLocalTestSignedOut(false);
    window.dispatchEvent(new Event('kriti-local-auth-changed'));
    return;
  }
  const supabase = getSupabaseClient();
  const { error } = await supabase.auth.signInWithOAuth({
    provider: 'google',
    options: {
      redirectTo: window.location.origin,
      queryParams: {
        prompt: 'select_account',
      },
    },
  });
  if (error) throw new Error(error.message);
}

export async function signInWithUsernamePassword(
  username: string,
  password: string,
): Promise<void> {
  const cleanUsername = normalizePlainUsername(username);
  if (!isValidPlainUsername(cleanUsername)) {
    throw new Error(
      'Username must be 3–32 characters using letters, numbers, dots, hyphens, or underscores (no @ required).',
    );
  }
  if (!String(password ?? '')) {
    throw new Error('Password is required.');
  }

  if (isLocalSandboxActive()) {
    const profileId = localSandbox.authenticateUsernameAccount(cleanUsername, password);
    setLocalTestSignedOut(false);
    sessionStorage.setItem(LOCAL_USERNAME_PROFILE_KEY, profileId);
    window.dispatchEvent(new Event('kriti-local-auth-changed'));
    return;
  }

  const supabase = getSupabaseClient();
  const syntheticEmail = toSyntheticCredentialEmail(cleanUsername);
  const { error } = await supabase.auth.signInWithPassword({
    email: syntheticEmail,
    password,
  });
  if (error) {
    if (/invalid login credentials/i.test(error.message)) {
      throw new Error('Invalid username or password.');
    }
    throw new Error(error.message);
  }
}

export async function signOutUser(): Promise<void> {
  if (isLocalSandboxActive()) {
    setLocalTestSignedOut(true);
    return;
  }
  const supabase = getSupabaseClient();
  await supabase.auth.signOut();
}

export async function verifyAuthorisedAccess(): Promise<VerifyAccessResponse> {
  if (isLocalSandboxActive()) {
    return localSandbox.verifyAccess();
  }
  return await invokeEdgeFunction<VerifyAccessResponse>('verify-access', {});
}

