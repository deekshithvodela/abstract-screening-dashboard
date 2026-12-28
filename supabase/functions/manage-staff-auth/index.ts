import { getCorsHeaders, jsonResponse, errorResponse } from '../_shared/cors.ts';
import { HttpError, requireAuthorisedProfile } from '../_shared/auth.ts';
import {
  isSimplePasswordValid,
  isSyntheticCredentialEmail,
  isValidPlainUsername,
  normalizePlainUsername,
  SIMPLE_PASSWORD_MIN_LENGTH,
  toSyntheticCredentialEmail,
} from '../_shared/usernameAuth.ts';

interface BatchAccountInput {
  fullName: string;
  username: string;
  password: string;
}

interface RoleAssignmentInput {
  eventId: string;
  role: 'team_head' | 'judge';
  allowManualScoreEntry?: boolean;
}

interface ManageStaffAuthBody {
  action: 'create_batch' | 'reset_password';
  accounts?: BatchAccountInput[];
  isPlatformAdmin?: boolean;
  isChroniclesTeam?: boolean;
  assignments?: RoleAssignmentInput[];
  profileId?: string;
  newPassword?: string;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: getCorsHeaders(req) });
  }

  try {
    const { adminClient, profile } = await requireAuthorisedProfile(req);
    if (!profile.is_platform_admin) {
      throw new HttpError(
        'Only platform administrators can create or manage username accounts.',
        403,
        'FORBIDDEN',
      );
    }

    const body = (await req.json().catch(() => null)) as ManageStaffAuthBody | null;
    if (!body || !body.action) {
      throw new HttpError('Request action is required.', 400, 'BAD_REQUEST');
    }

    if (body.action === 'create_batch') {
      const rawAccounts = Array.isArray(body.accounts) ? body.accounts : [];
      if (rawAccounts.length === 0) {
        throw new HttpError('Add at least one account row before creating credentials.', 400, 'BAD_REQUEST');
      }
      if (rawAccounts.length > 50) {
        throw new HttpError('You can create up to 50 username accounts per batch.', 400, 'BAD_REQUEST');
      }

      const isPlatformAdmin = Boolean(body.isPlatformAdmin);
      const isChroniclesTeam = Boolean(body.isChroniclesTeam);
      const assignments = Array.isArray(body.assignments) ? body.assignments : [];

      if (!isPlatformAdmin && !isChroniclesTeam && assignments.length === 0) {
        throw new HttpError(
          'Select at least one role or event assignment for these accounts.',
          400,
          'BAD_REQUEST',
        );
      }

      for (const assignment of assignments) {
        if (!assignment?.eventId || (assignment.role !== 'judge' && assignment.role !== 'team_head')) {
          throw new HttpError('Each event assignment must specify an event and valid role.', 400, 'BAD_REQUEST');
        }
      }

      const normalizedAccounts = rawAccounts.map((acc, idx) => {
        const cleanName = String(acc?.fullName ?? '').trim();
        const cleanUsername = normalizePlainUsername(acc?.username ?? '');
        const rawPassword = String(acc?.password ?? '');
        if (!cleanName) {
          throw new HttpError(`Row ${idx + 1}: Full name is required.`, 400, 'VALIDATION_ERROR');
        }
        if (!isValidPlainUsername(cleanUsername)) {
          throw new HttpError(
            `Row ${idx + 1}: Username "${cleanUsername || acc?.username || ''}" must be 3–32 characters using letters, numbers, dots, hyphens, or underscores.`,
            400,
            'VALIDATION_ERROR',
          );
        }
        if (!isSimplePasswordValid(rawPassword)) {
          throw new HttpError(
            `Row ${idx + 1}: Password must be at least ${SIMPLE_PASSWORD_MIN_LENGTH} characters long.`,
            400,
            'VALIDATION_ERROR',
          );
        }
        return {
          fullName: cleanName,
          username: cleanUsername,
          syntheticEmail: toSyntheticCredentialEmail(cleanUsername),
          password: rawPassword,
        };
      });

      const seenUsernames = new Set<string>();
      for (const acc of normalizedAccounts) {
        if (seenUsernames.has(acc.username)) {
          throw new HttpError(
            `Duplicate username in batch: "${acc.username}". Each judge/staff account must have a unique username.`,
            400,
            'DUPLICATE_USERNAME',
          );
        }
        seenUsernames.add(acc.username);
      }

      const usernamesList = normalizedAccounts.map((a) => a.username);
      const syntheticEmailsList = normalizedAccounts.map((a) => a.syntheticEmail);

      const [existingByUsername, existingByEmail] = await Promise.all([
        adminClient.from('profiles').select('username').in('username', usernamesList),
        adminClient.from('profiles').select('email').in('email', syntheticEmailsList),
      ]);

      if (existingByUsername.error) {
        throw new HttpError(existingByUsername.error.message, 500, 'DB_ERROR');
      }
      if (existingByEmail.error) {
        throw new HttpError(existingByEmail.error.message, 500, 'DB_ERROR');
      }

      const conflicting = new Set<string>();
      for (const row of existingByUsername.data ?? []) {
        if (row.username) conflicting.add(String(row.username).toLowerCase());
      }
      for (const row of existingByEmail.data ?? []) {
        if (row.email) conflicting.add(normalizePlainUsername(String(row.email).split('@')[0]));
      }

      if (conflicting.size > 0) {
        throw new HttpError(
          `These usernames already exist: ${Array.from(conflicting).join(', ')}.`,
          409,
          'USERNAME_EXISTS',
        );
      }

      const createdAuthIds: string[] = [];
      const createdProfileIds: string[] = [];
      const results: Array<{
        profileId: string;
        fullName: string;
        username: string;
        email: string;
      }> = [];

      const rollbackCreated = async () => {
        if (createdProfileIds.length > 0) {
          await adminClient.from('profiles').delete().in('id', createdProfileIds);
        }
        for (const uid of createdAuthIds) {
          await adminClient.auth.admin.deleteUser(uid).catch(() => {});
        }
      };

      try {
        for (const acc of normalizedAccounts) {
          const { data: authData, error: authErr } = await adminClient.auth.admin.createUser({
            email: acc.syntheticEmail,
            password: acc.password,
            email_confirm: true,
            user_metadata: {
              full_name: acc.fullName,
              username: acc.username,
              auth_type: 'username',
            },
          });

          if (authErr || !authData?.user?.id) {
            throw new HttpError(
              authErr?.message || `Failed to create auth account for ${acc.username}.`,
              400,
              'AUTH_CREATE_FAILED',
            );
          }

          createdAuthIds.push(authData.user.id);

          const { data: insertedProfile, error: profileErr } = await adminClient
            .from('profiles')
            .insert({
              auth_user_id: authData.user.id,
              email: acc.syntheticEmail,
              username: acc.username,
              auth_type: 'username',
              full_name: acc.fullName,
              is_platform_admin: isPlatformAdmin,
              is_chronicles_team: isChroniclesTeam,
              is_active: true,
            })
            .select('id, full_name, username, email')
            .single();

          if (profileErr || !insertedProfile) {
            throw new HttpError(
              profileErr?.message || `Failed to save profile for ${acc.username}.`,
              500,
              'PROFILE_CREATE_FAILED',
            );
          }

          createdProfileIds.push(String(insertedProfile.id));

          if (assignments.length > 0) {
            const seenPairs = new Set<string>();
            const roleRows = assignments
              .filter((a) => {
                const key = `${a.eventId}:${a.role}`;
                if (seenPairs.has(key)) return false;
                seenPairs.add(key);
                return true;
              })
              .map((a) => ({
                profile_id: insertedProfile.id,
                event_id: a.eventId,
                role: a.role,
                allow_manual_score_entry: a.role === 'judge' ? Boolean(a.allowManualScoreEntry) : false,
                is_active: true,
                assigned_by: profile.id,
              }));

            const { error: rolesErr } = await adminClient.from('event_roles').insert(roleRows);
            if (rolesErr) {
              throw new HttpError(
                `Created account "${acc.username}" but role allocation failed: ${rolesErr.message}`,
                500,
                'ROLE_ALLOCATION_FAILED',
              );
            }
          }

          results.push({
            profileId: String(insertedProfile.id),
            fullName: String(insertedProfile.full_name),
            username: String(insertedProfile.username ?? acc.username),
            email: String(insertedProfile.email),
          });
        }
      } catch (err) {
        await rollbackCreated();
        throw err;
      }

      await adminClient.from('audit_logs').insert({
        actor_profile_id: profile.id,
        action: 'create_username_staff_batch',
        entity_type: 'profiles',
        metadata: {
          count: results.length,
          usernames: results.map((r) => r.username),
          is_platform_admin: isPlatformAdmin,
          is_chronicles_team: isChroniclesTeam,
          assignment_count: assignments.length,
        },
      });

      return jsonResponse({ created: results }, 200, req);
    }

    if (body.action === 'reset_password') {
      const profileId = String(body.profileId ?? '').trim();
      const newPassword = String(body.newPassword ?? '');

      if (!profileId) {
        throw new HttpError('Profile ID is required.', 400, 'BAD_REQUEST');
      }
      if (!isSimplePasswordValid(newPassword)) {
        throw new HttpError(
          `Password must be at least ${SIMPLE_PASSWORD_MIN_LENGTH} characters long.`,
          400,
          'VALIDATION_ERROR',
        );
      }

      const { data: target, error: targetErr } = await adminClient
        .from('profiles')
        .select('id, auth_user_id, email, username, auth_type, full_name')
        .eq('id', profileId)
        .maybeSingle();

      if (targetErr) {
        throw new HttpError(targetErr.message, 500, 'DB_ERROR');
      }
      if (!target) {
        throw new HttpError('Staff account not found.', 404, 'NOT_FOUND');
      }

      const isUsernameAccount =
        target.auth_type === 'username' || isSyntheticCredentialEmail(target.email);
      if (!isUsernameAccount) {
        throw new HttpError(
          'Only username-credential accounts support password resets.',
          400,
          'UNSUPPORTED_AUTH_TYPE',
        );
      }
      if (!target.auth_user_id) {
        throw new HttpError(
          'This username account does not have an auth user record yet.',
          400,
          'MISSING_AUTH_USER',
        );
      }

      const { error: updateErr } = await adminClient.auth.admin.updateUserById(
        String(target.auth_user_id),
        { password: newPassword },
      );

      if (updateErr) {
        throw new HttpError(updateErr.message, 500, 'PASSWORD_RESET_FAILED');
      }

      await adminClient.from('audit_logs').insert({
        actor_profile_id: profile.id,
        action: 'reset_staff_password',
        entity_type: 'profiles',
        entity_id: String(target.id),
        metadata: {
          username: target.username ?? normalizePlainUsername(String(target.email).split('@')[0]),
        },
      });

      return jsonResponse(
        {
          success: true,
          profileId: String(target.id),
          username: target.username ?? normalizePlainUsername(String(target.email).split('@')[0]),
        },
        200,
        req,
      );
    }

    throw new HttpError(`Unknown action: ${String(body.action)}`, 400, 'BAD_REQUEST');
  } catch (err) {
    if (err instanceof HttpError) {
      return errorResponse(err.message, err.status, err.code, req);
    }
    const message = err instanceof Error ? err.message : 'Unexpected server error';
    console.error('[manage-staff-auth] unexpected error:', message);
    return errorResponse(message, 500, 'INTERNAL_ERROR', req);
  }
});
