import { createClient, SupabaseClient } from 'npm:@supabase/supabase-js@2.49.1';
import { isSyntheticCredentialEmail } from './usernameAuth.ts';

export interface AuthenticatedProfile {
  id: string;
  auth_user_id: string | null;
  email: string;
  username?: string | null;
  auth_type?: 'google' | 'username' | string | null;
  full_name: string;
  phone: string | null;
  college: string | null;
  department: string | null;
  is_platform_admin: boolean;
  is_chronicles_team: boolean;
  is_active: boolean;
}

export function getAdminClient(): SupabaseClient {
  const url = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !serviceRoleKey) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
  }
  return createClient(url, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

export function parseInitialAdminEmails(): Set<string> {
  const raw = Deno.env.get('INITIAL_ADMIN_EMAILS') ?? '';
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

export async function requireAuthenticatedUser(req: Request): Promise<{
  adminClient: SupabaseClient;
  authUser: { id: string; email: string; fullName: string };
}> {
  const authHeader = req.headers.get('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new HttpError('Missing authorization token', 401, 'UNAUTHORIZED');
  }

  const token = authHeader.replace('Bearer ', '').trim();
  const adminClient = getAdminClient();
  const { data, error } = await adminClient.auth.getUser(token);

  if (error || !data?.user?.email) {
    throw new HttpError('Invalid or expired session', 401, 'UNAUTHORIZED');
  }

  const email = data.user.email.trim().toLowerCase();
  const metaName =
    (data.user.user_metadata?.full_name as string | undefined) ??
    (data.user.user_metadata?.name as string | undefined) ??
    email.split('@')[0];

  return {
    adminClient,
    authUser: {
      id: data.user.id,
      email,
      fullName: metaName,
    },
  };
}

export async function requireAuthorisedProfile(req: Request): Promise<{
  adminClient: SupabaseClient;
  profile: AuthenticatedProfile;
}> {
  const { adminClient, authUser } = await requireAuthenticatedUser(req);
  const bootstrapAdmins = parseInitialAdminEmails();
  const isBootstrapAdmin =
    !isSyntheticCredentialEmail(authUser.email) && bootstrapAdmins.has(authUser.email);

  const byAuthId = await adminClient
    .from('profiles')
    .select('*')
    .eq('auth_user_id', authUser.id)
    .maybeSingle();

  if (byAuthId.error) {
    console.error('[auth] profile lookup by auth_user_id failed:', byAuthId.error.message);
    throw new HttpError('Unable to verify account profile right now', 500, 'DB_ERROR');
  }

  let existing = byAuthId.data;
  if (!existing) {
    const byEmail = await adminClient
      .from('profiles')
      .select('*')
      .eq('email', authUser.email)
      .maybeSingle();

    if (byEmail.error) {
      console.error('[auth] profile lookup failed:', byEmail.error.message);
      throw new HttpError('Unable to verify account profile right now', 500, 'DB_ERROR');
    }
    existing = byEmail.data;
  }

  let profile = existing as AuthenticatedProfile | null;

  if (!profile) {
    if (!isBootstrapAdmin) {
      throw new HttpError(
        'Access denied: your account is not whitelisted for any event or role.',
        403,
        'NOT_WHITELISTED',
      );
    }

    const { data: created, error: createError } = await adminClient
      .from('profiles')
      .insert({
        auth_user_id: authUser.id,
        email: authUser.email,
        full_name: authUser.fullName,
        is_platform_admin: true,
        is_active: true,
        last_login_at: new Date().toISOString(),
      })
      .select('*')
      .single();

    if (createError || !created) {
      console.error('[auth] bootstrap admin creation failed:', createError?.message);
      throw new HttpError('Unable to initialize administrator profile', 500, 'DB_ERROR');
    }

    profile = created as AuthenticatedProfile;
  } else {
    if (!profile.is_active) {
      throw new HttpError('Account is deactivated. Contact an administrator.', 403, 'ACCOUNT_INACTIVE');
    }

    const updates: Record<string, unknown> = {};
    if (!profile.auth_user_id) {
      updates.auth_user_id = authUser.id;
    } else if (profile.auth_user_id !== authUser.id) {
      throw new HttpError('Account identity mismatch', 403, 'IDENTITY_MISMATCH');
    }
    if (isBootstrapAdmin && !profile.is_platform_admin) {
      updates.is_platform_admin = true;
    }

    const nowMs = Date.now();
    const lastLoginMs =
      typeof (existing as { last_login_at?: string | null }).last_login_at === 'string'
        ? new Date((existing as { last_login_at: string }).last_login_at).getTime()
        : 0;
    // Avoid write amplification from 60s visibility checks; refresh login timestamp every 15m
    if (!lastLoginMs || nowMs - lastLoginMs > 15 * 60_000 || Object.keys(updates).length > 0) {
      updates.last_login_at = new Date(nowMs).toISOString();
    }

    if (Object.keys(updates).length > 0) {
      const { data: updated } = await adminClient
        .from('profiles')
        .update(updates)
        .eq('id', profile.id)
        .select('*')
        .single();

      if (updated) {
        profile = updated as AuthenticatedProfile;
      }
    }
  }

  return { adminClient, profile };
}

export class HttpError extends Error {
  status: number;
  code: string;

  constructor(message: string, status = 400, code = 'BAD_REQUEST') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

