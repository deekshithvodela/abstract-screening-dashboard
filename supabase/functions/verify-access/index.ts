import { HttpError, requireAuthorisedProfile } from '../_shared/auth.ts';
import { errorResponse, getCorsHeaders, jsonResponse } from '../_shared/cors.ts';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: getCorsHeaders(req) });
  }

  try {
    const { adminClient, profile } = await requireAuthorisedProfile(req);

    const [{ data: roles }, { data: registrations }] = await Promise.all([
      adminClient
        .from('event_roles')
        .select('id, event_id, role, allow_manual_score_entry, is_active, events(*)')
        .eq('profile_id', profile.id)
        .eq('is_active', true),
      adminClient
        .from('event_registrations')
        .select(
          'id, event_id, status, is_finalist, finalist_published, finalist_published_at, team_id, team_name, team_role, team_members, events(*)',
        )
        .eq('profile_id', profile.id)
        .eq('status', 'active'),
    ]);

    const activeRoles = roles ?? [];
    const activeRegistrations = registrations ?? [];

    if (
      !profile.is_platform_admin &&
      !profile.is_chronicles_team &&
      activeRoles.length === 0 &&
      activeRegistrations.length === 0
    ) {
      throw new HttpError(
        'Access denied: no active event registrations or staff roles remain on this account.',
        403,
        'NOT_AUTHORISED',
      );
    }

    return jsonResponse(
      {
        authorised: true,
        profile,
        eventRoles: activeRoles,
        registrations: activeRegistrations,
      },
      200,
      req,
    );
  } catch (err) {
    if (err instanceof HttpError) {
      return errorResponse(err.message, err.status, err.code, req);
    }
    console.error('[verify-access] internal error:', err);
    return errorResponse('Authentication verification failed', 500, 'INTERNAL_ERROR', req);
  }
});

