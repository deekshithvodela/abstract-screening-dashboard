import { HttpError, requireAuthorisedProfile } from '../_shared/auth.ts';
import { errorResponse, getCorsHeaders, jsonResponse } from '../_shared/cors.ts';
import { syncFinalistDriveFolder } from '../_shared/drive/FinalistFolderSync.ts';

interface UpdateFinalistsBody {
  event_id: string;
  mode:
    | 'add_range'
    | 'replace_with_range'
    | 'toggle_individual'
    | 'publish_shortlist'
    | 'revoke_individual'
    | 'revoke_all_published'
    | 'sync_finalist_drive_folder';
  round?: 'prelims' | 'finals';
  rank_from?: number;
  rank_to?: number;
  include_ties?: boolean;
  participant_id?: string;
  is_finalist?: boolean;
  include_partial_judges?: boolean;
  note?: string;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: getCorsHeaders(req) });
  }

  try {
    const { adminClient, profile } = await requireAuthorisedProfile(req);
    if (!profile.is_platform_admin) {
      throw new HttpError('Forbidden: Administrator permission required to manage finalists', 403, 'FORBIDDEN');
    }

    const body = (await req.json()) as UpdateFinalistsBody;
    const eventId = (body.event_id ?? '').trim();
    if (!eventId) throw new HttpError('Missing event_id', 400, 'INVALID_INPUT');

    const nowIso = new Date().toISOString();

    if (body.mode === 'sync_finalist_drive_folder') {
      const round = body.round === 'finals' ? 'finals' : 'prelims';
      const summary = await syncFinalistDriveFolder(adminClient, {
        eventId,
        round,
        actorProfileId: profile.id,
      });
      return jsonResponse({ success: true, ...summary });
    }

    if (body.mode === 'publish_shortlist') {
      const { data: updated, error } = await adminClient
        .from('event_registrations')
        .update({
          finalist_published: true,
          finalist_published_at: nowIso,
          finalist_published_by: profile.id,
        })
        .eq('event_id', eventId)
        .eq('status', 'active')
        .eq('is_finalist', true)
        .select('id, profile_id');

      if (error) throw new Error(error.message);

      const publishedProfileIds = (updated ?? [])
        .map((r: { profile_id: string }) => r.profile_id)
        .filter(Boolean);

      let evalStatusUpdatedCount = 0;
      if (publishedProfileIds.length > 0) {
        const { data: updatedSubs, error: subErr } = await adminClient
          .from('submissions')
          .update({ status: 'evaluation_completed' })
          .eq('event_id', eventId)
          .eq('submission_round', 'prelims')
          .in('participant_id', publishedProfileIds)
          .in('status', ['final', 'under_evaluation'])
          .select('id');

        if (subErr) throw new Error(subErr.message);
        evalStatusUpdatedCount = (updatedSubs ?? []).length;
      }

      await adminClient.from('audit_logs').insert({
        actor_profile_id: profile.id,
        action: 'publish_shortlist_notifications',
        entity_type: 'event_registrations',
        event_id: eventId,
        metadata: {
          published_count: (updated ?? []).length,
          evaluation_status_updated_count: evalStatusUpdatedCount,
        },
      });

      const finalistFolder = await syncFinalistDriveFolder(adminClient, {
        eventId,
        round: body.round === 'finals' ? 'finals' : 'prelims',
        actorProfileId: profile.id,
      }).catch((syncErr) => {
        console.warn('[update-finalists] finalist folder auto-sync warning:', syncErr);
        return null;
      });

      return jsonResponse({
        success: true,
        publishedCount: (updated ?? []).length,
        finalistFolder,
      });
    }

    if (body.mode === 'revoke_all_published') {
      const { data: updated, error } = await adminClient
        .from('event_registrations')
        .update({
          finalist_published: false,
          finalist_published_at: null,
          finalist_published_by: null,
        })
        .eq('event_id', eventId)
        .eq('status', 'active')
        .eq('finalist_published', true)
        .select('id, profile_id');

      if (error) throw new Error(error.message);

      const revokedProfileIds = (updated ?? [])
        .map((r: { profile_id: string }) => r.profile_id)
        .filter(Boolean);

      if (revokedProfileIds.length > 0) {
        const { error: subRevErr } = await adminClient
          .from('submissions')
          .update({ status: 'final' })
          .eq('event_id', eventId)
          .eq('submission_round', 'prelims')
          .in('participant_id', revokedProfileIds)
          .eq('status', 'evaluation_completed');

        if (subRevErr) throw new Error(subRevErr.message);
      }

      await adminClient.from('audit_logs').insert({
        actor_profile_id: profile.id,
        action: 'revoke_all_published_shortlists',
        entity_type: 'event_registrations',
        event_id: eventId,
        metadata: { revoked_count: (updated ?? []).length },
      });

      const finalistFolder = await syncFinalistDriveFolder(adminClient, {
        eventId,
        round: body.round === 'finals' ? 'finals' : 'prelims',
        actorProfileId: profile.id,
      }).catch((syncErr) => {
        console.warn('[update-finalists] finalist folder revoke sync warning:', syncErr);
        return null;
      });

      return jsonResponse({
        success: true,
        revokedCount: (updated ?? []).length,
        finalistFolder,
      });
    }

    if (body.mode === 'revoke_individual') {
      if (!body.participant_id) {
        throw new HttpError('participant_id required', 400, 'INVALID_INPUT');
      }
      const { error } = await adminClient
        .from('event_registrations')
        .update({
          is_finalist: false,
          finalist_published: false,
          finalist_published_at: null,
          finalist_published_by: null,
          finalist_selected_at: null,
          finalist_selected_by: null,
          finalist_selection_method: null,
          finalist_note: body.note?.trim() || 'Shortlist revoked by administrator',
        })
        .eq('event_id', eventId)
        .eq('profile_id', body.participant_id)
        .eq('status', 'active');

      if (error) throw new Error(error.message);

      const { error: subRevErr } = await adminClient
        .from('submissions')
        .update({ status: 'final' })
        .eq('event_id', eventId)
        .eq('submission_round', 'prelims')
        .eq('participant_id', body.participant_id)
        .eq('status', 'evaluation_completed');

      if (subRevErr) throw new Error(subRevErr.message);

      await adminClient.from('audit_logs').insert({
        actor_profile_id: profile.id,
        action: 'revoke_finalist_individual',
        entity_type: 'event_registration',
        event_id: eventId,
        metadata: { participant_id: body.participant_id, note: body.note ?? null },
      });

      const finalistFolder = await syncFinalistDriveFolder(adminClient, {
        eventId,
        round: body.round === 'finals' ? 'finals' : 'prelims',
        actorProfileId: profile.id,
      }).catch((syncErr) => {
        console.warn('[update-finalists] finalist folder individual revoke sync warning:', syncErr);
        return null;
      });

      return jsonResponse({ success: true, updatedCount: 1, finalistFolder });
    }

    if (body.mode === 'toggle_individual') {
      if (!body.participant_id || typeof body.is_finalist !== 'boolean') {
        throw new HttpError('participant_id and is_finalist required', 400, 'INVALID_INPUT');
      }
      const { error } = await adminClient
        .from('event_registrations')
        .update({
          is_finalist: body.is_finalist,
          ...(body.is_finalist
            ? {}
            : {
                finalist_published: false,
                finalist_published_at: null,
                finalist_published_by: null,
              }),
          finalist_selected_at: body.is_finalist ? nowIso : null,
          finalist_selected_by: body.is_finalist ? profile.id : null,
          finalist_selection_method: body.is_finalist ? 'individual' : null,
          finalist_note: body.note?.trim() || null,
        })
        .eq('event_id', eventId)
        .eq('profile_id', body.participant_id)
        .eq('status', 'active');

      if (error) throw new Error(error.message);

      if (!body.is_finalist) {
        const { error: subRevErr } = await adminClient
          .from('submissions')
          .update({ status: 'final' })
          .eq('event_id', eventId)
          .eq('submission_round', 'prelims')
          .eq('participant_id', body.participant_id)
          .eq('status', 'evaluation_completed');

        if (subRevErr) throw new Error(subRevErr.message);
      }

      await adminClient.from('audit_logs').insert({
        actor_profile_id: profile.id,
        action: body.is_finalist ? 'shortlist_finalist_individual' : 'remove_finalist_individual',
        entity_type: 'event_registration',
        event_id: eventId,
        metadata: { participant_id: body.participant_id, note: body.note ?? null },
      });

      return jsonResponse({ success: true, updatedCount: 1 });
    }

    // Group range shortlisting based on live Prelims ranking (draft shortlist until admin clicks Publish)
    const rankFrom = Number(body.rank_from ?? 1);
    const rankTo = Number(body.rank_to ?? 25);
    if (!Number.isInteger(rankFrom) || !Number.isInteger(rankTo) || rankFrom < 1 || rankTo < rankFrom) {
      throw new HttpError('Invalid rank range', 400, 'INVALID_RANGE');
    }

    const { data: excludedRows } = await adminClient
      .from('ranking_judge_exclusions')
      .select('judge_profile_id')
      .eq('event_id', eventId)
      .eq('submission_round', 'prelims');

    const excludedJudgeIds = new Set(
      (excludedRows ?? []).map((row: { judge_profile_id: string }) => row.judge_profile_id),
    );

    const includePartialJudges = Boolean(body.include_partial_judges);

    const { data: subs } = await adminClient
      .from('submissions')
      .select('id, participant_id, submitted_at, evaluations(judge_profile_id, total_weighted_score, is_active)')
      .eq('event_id', eventId)
      .eq('submission_round', 'prelims')
      .in('status', ['final', 'under_evaluation', 'evaluation_completed']);

    const totalSubmissions = (subs ?? []).length;
    const evaluatedSubsByJudge = new Map<string, Set<string>>();
    for (const s of subs ?? []) {
      for (const e of s.evaluations ?? []) {
        if (!e.is_active || excludedJudgeIds.has(e.judge_profile_id)) continue;
        const set = evaluatedSubsByJudge.get(e.judge_profile_id) ?? new Set<string>();
        set.add(s.id as string);
        evaluatedSubsByJudge.set(e.judge_profile_id, set);
      }
    }
    const eligibleJudgeIds = new Set<string>();
    if (totalSubmissions > 0) {
      for (const [jpId, set] of evaluatedSubsByJudge.entries()) {
        if (includePartialJudges || set.size >= totalSubmissions) {
          eligibleJudgeIds.add(jpId);
        }
      }
    }

    const scored = (subs ?? [])
      .map((s) => {
        const activeEvals = (s.evaluations ?? []).filter(
          (e: { judge_profile_id: string; is_active: boolean }) =>
            e.is_active && eligibleJudgeIds.has(e.judge_profile_id),
        );
        const avg =
          activeEvals.length > 0
            ? activeEvals.reduce(
                (acc: number, e: { total_weighted_score: number }) =>
                  acc + Number(e.total_weighted_score),
                0,
              ) / activeEvals.length
            : null;
        return {
          participant_id: s.participant_id as string,
          avg_score: avg !== null ? Number(avg.toFixed(2)) : null,
          submitted_at: s.submitted_at as string,
        };
      })
      .sort((a, b) => {
        if (a.avg_score === null && b.avg_score === null) {
          return a.submitted_at.localeCompare(b.submitted_at);
        }
        if (a.avg_score === null) return 1;
        if (b.avg_score === null) return -1;
        if (b.avg_score !== a.avg_score) return b.avg_score - a.avg_score;
        return a.submitted_at.localeCompare(b.submitted_at);
      });

    let currentRank = 0;
    let prevScore: number | null | undefined = undefined;
    const rankedList = scored.map((item, idx) => {
      if (item.avg_score !== prevScore || idx === 0) {
        currentRank = idx + 1;
        prevScore = item.avg_score;
      }
      return { ...item, rank: currentRank, rowPosition: idx + 1 };
    });

    const includeTies = body.include_ties !== false;
    const selectedParticipantIds = rankedList
      .filter((r) => {
        if (r.avg_score === null) return false;
        return includeTies
          ? r.rank >= rankFrom && r.rank <= rankTo
          : r.rowPosition >= rankFrom && r.rowPosition <= rankTo;
      })
      .map((r) => r.participant_id);

    if (body.mode === 'replace_with_range') {
      await adminClient
        .from('event_registrations')
        .update({
          is_finalist: false,
          finalist_published: false,
          finalist_published_at: null,
          finalist_published_by: null,
          finalist_selected_at: null,
          finalist_selected_by: null,
          finalist_selection_method: null,
        })
        .eq('event_id', eventId)
        .eq('status', 'active');

      const { error: subResetErr } = await adminClient
        .from('submissions')
        .update({ status: 'final' })
        .eq('event_id', eventId)
        .eq('submission_round', 'prelims')
        .eq('status', 'evaluation_completed');

      if (subResetErr) throw new Error(subResetErr.message);
    }

    if (selectedParticipantIds.length > 0) {
      const { error: upErr } = await adminClient
        .from('event_registrations')
        .update({
          is_finalist: true,
          finalist_selected_at: nowIso,
          finalist_selected_by: profile.id,
          finalist_selection_method: 'group_range',
          finalist_note: `Shortlisted ranks ${rankFrom}-${rankTo} (${includeTies ? 'including ties' : 'strict count'}, ${includePartialJudges ? 'partial judges included' : 'complete judges only'})`,
        })
        .eq('event_id', eventId)
        .in('profile_id', selectedParticipantIds);

      if (upErr) throw new Error(upErr.message);
    }

    await adminClient.from('audit_logs').insert({
      actor_profile_id: profile.id,
      action: `shortlist_finalists_${body.mode}`,
      entity_type: 'event_registrations',
      event_id: eventId,
      metadata: {
        rank_from: rankFrom,
        rank_to: rankTo,
        include_ties: includeTies,
        include_partial_judges: includePartialJudges,
        selected_count: selectedParticipantIds.length,
      },
    });

    return jsonResponse({
      success: true,
      selectedCount: selectedParticipantIds.length,
      selectedParticipantIds,
    });
  } catch (err) {
    if (err instanceof HttpError) {
      return errorResponse(err.message, err.status, err.code, req);
    }
    console.error('[update-finalists] internal error:', err);
    return errorResponse('Shortlist update failed', 500, 'INTERNAL_ERROR', req);
  }
});
