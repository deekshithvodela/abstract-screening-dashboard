import { isLocalSandboxActive, localSandbox } from '../testing/localSandbox';
import {
  EventAnalytics,
  FinalistDriveSyncResult,
  RankingJudgeStat,
  RankingRow,
  SubmissionRound,
} from '../types/domain';
import { getSupabaseClient, invokeEdgeFunction } from './supabaseClient';

export async function fetchEventRankings(
  eventId: string,
  round: SubmissionRound = 'prelims',
  options?: { includePartialJudges?: boolean },
): Promise<RankingRow[]> {
  const includePartial = Boolean(options?.includePartialJudges);
  if (isLocalSandboxActive()) {
    return localSandbox.fetchEventRankings(eventId, round, includePartial);
  }
  const supabase = getSupabaseClient();
  const { data, error } = await supabase.rpc('get_event_rankings', {
    p_event_id: eventId,
    p_round: round,
    p_include_partial: includePartial,
  });
  if (error) throw new Error(error.message);
  return (data ?? []) as RankingRow[];
}

export async function fetchRankingJudgeStats(
  eventId: string,
  round: SubmissionRound = 'prelims',
): Promise<RankingJudgeStat[]> {
  if (isLocalSandboxActive()) return localSandbox.fetchRankingJudgeStats(eventId, round);
  const supabase = getSupabaseClient();
  const { data, error } = await supabase.rpc('get_ranking_judge_stats', {
    p_event_id: eventId,
    p_round: round,
  });
  if (error) throw new Error(error.message);
  return (data ?? []) as RankingJudgeStat[];
}

export async function setRankingJudgeExclusion(params: {
  eventId: string;
  round: SubmissionRound;
  judgeProfileId: string;
  excluded: boolean;
}): Promise<void> {
  if (isLocalSandboxActive()) {
    localSandbox.setRankingJudgeExclusion(params);
    return;
  }
  const supabase = getSupabaseClient();
  const { error } = await supabase.rpc('set_ranking_judge_exclusion', {
    p_event_id: params.eventId,
    p_round: params.round,
    p_judge_profile_id: params.judgeProfileId,
    p_excluded: params.excluded,
  });
  if (error) throw new Error(error.message);
}

export async function bulkExcludeIncompleteJudges(params: {
  eventId: string;
  round: SubmissionRound;
  excludeIncomplete: boolean;
}): Promise<number> {
  if (isLocalSandboxActive()) {
    return localSandbox.bulkExcludeIncompleteJudges(params);
  }
  const supabase = getSupabaseClient();
  const { data, error } = await supabase.rpc('bulk_set_incomplete_judges_exclusion', {
    p_event_id: params.eventId,
    p_round: params.round,
    p_exclude_incomplete: params.excludeIncomplete,
  });
  if (error) throw new Error(error.message);
  return Number(data ?? 0);
}

export async function updateFinalistsBatchRange(params: {
  eventId: string;
  mode: 'add_range' | 'replace_with_range';
  rankFrom: number;
  rankTo: number;
  includeTies: boolean;
  includePartialJudges?: boolean;
}): Promise<{ selectedCount: number; selectedParticipantIds: string[] }> {
  if (isLocalSandboxActive()) return localSandbox.updateFinalistsBatchRange(params);
  return await invokeEdgeFunction('update-finalists', {
    event_id: params.eventId,
    mode: params.mode,
    rank_from: params.rankFrom,
    rank_to: params.rankTo,
    include_ties: params.includeTies,
    include_partial_judges: Boolean(params.includePartialJudges),
  });
}

export async function toggleIndividualFinalist(params: {
  eventId: string;
  participantId: string;
  isFinalist: boolean;
  note?: string;
}): Promise<void> {
  if (isLocalSandboxActive()) {
    localSandbox.toggleIndividualFinalist(params);
    return;
  }
  await invokeEdgeFunction('update-finalists', {
    event_id: params.eventId,
    mode: 'toggle_individual',
    participant_id: params.participantId,
    is_finalist: params.isFinalist,
    note: params.note,
  });
}

export async function publishShortlistNotifications(
  eventId: string,
): Promise<{ publishedCount: number }> {
  if (isLocalSandboxActive()) return localSandbox.publishShortlistNotifications(eventId);
  return await invokeEdgeFunction('update-finalists', {
    event_id: eventId,
    mode: 'publish_shortlist',
  });
}

export async function revokeIndividualFinalist(
  eventId: string,
  participantId: string,
  note?: string,
): Promise<void> {
  if (isLocalSandboxActive()) {
    localSandbox.revokeIndividualFinalist(eventId, participantId);
    return;
  }
  await invokeEdgeFunction('update-finalists', {
    event_id: eventId,
    mode: 'revoke_individual',
    participant_id: participantId,
    note,
  });
}

export async function revokeAllPublishedFinalists(
  eventId: string,
): Promise<{ revokedCount: number }> {
  if (isLocalSandboxActive()) return localSandbox.revokeAllPublishedFinalists(eventId);
  return await invokeEdgeFunction('update-finalists', {
    event_id: eventId,
    mode: 'revoke_all_published',
  });
}

export async function syncFinalistDriveFolder(
  eventId: string,
  round: SubmissionRound = 'prelims',
): Promise<FinalistDriveSyncResult> {
  if (isLocalSandboxActive()) {
    return localSandbox.syncFinalistDriveFolder(eventId, round);
  }
  return await invokeEdgeFunction<FinalistDriveSyncResult>('update-finalists', {
    event_id: eventId,
    mode: 'sync_finalist_drive_folder',
    round,
  });
}

export async function fetchEventAnalytics(
  eventId?: string,
  round: SubmissionRound = 'prelims',
): Promise<EventAnalytics> {
  if (isLocalSandboxActive()) return localSandbox.fetchEventAnalytics(eventId, round);
  const supabase = getSupabaseClient();
  const { data, error } = await supabase.rpc('get_event_analytics', {
    p_event_id: eventId ?? null,
    p_round: round,
  });
  if (error) throw new Error(error.message);
  return data as EventAnalytics;
}

