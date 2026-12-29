import { isLocalSandboxActive, localSandbox } from '../testing/localSandbox';
import {
  ChroniclesSubmissionItem,
  JudgeSubmissionItem,
  SubmissionRound,
  TeamHeadDriveFolder,
  TeamHeadSubmissionItem,
} from '../types/domain';
import { CriterionDraftValue } from '../utils/scoring';
import { RenderedPosterImage } from '../utils/pdfToImages';
import {
  getSupabaseClient,
  invokeEdgeFunction,
  invokeEdgeFunctionBinary,
} from './supabaseClient';

export interface JudgeScoreRow {
  evaluation_id: string;
  submission_id: string;
  blind_code: string;
  title: string;
  department: string | null;
  is_own_evaluation: boolean;
  judge_label: string;
  version_number: number;
  is_active?: boolean;
  total_weighted_score: number;
  submitted_at: string;
  scores: Array<{
    criterion_id: string;
    score_numeric: number | null;
    score_label: string | null;
  }>;
}

export async function fetchJudgeQueue(
  eventId: string,
  round: SubmissionRound = 'prelims',
): Promise<JudgeSubmissionItem[]> {
  if (isLocalSandboxActive()) return localSandbox.fetchJudgeQueue(eventId, round);
  const supabase = getSupabaseClient();
  const { data, error } = await supabase.rpc('get_judge_submissions', {
    p_event_id: eventId,
    p_round: round,
  });
  if (error) throw new Error(error.message);
  return (data ?? []) as JudgeSubmissionItem[];
}

export async function fetchTeamHeadQueue(
  eventId: string,
  round: SubmissionRound = 'prelims',
  options?: { includeArchived?: boolean; includeScoreHistory?: boolean },
): Promise<TeamHeadSubmissionItem[]> {
  if (isLocalSandboxActive()) return localSandbox.fetchTeamHeadQueue(eventId, round, options);
  const supabase = getSupabaseClient();
  const { data, error } = await supabase.rpc('get_team_head_submissions', {
    p_event_id: eventId,
    p_round: round,
    ...(options?.includeArchived ? { p_include_archived: true } : {}),
    ...(options?.includeScoreHistory ? { p_include_score_history: true } : {}),
  });
  if (error) throw new Error(error.message);
  return (data ?? []) as TeamHeadSubmissionItem[];
}

export async function submitJudgeEvaluation(params: {
  submissionId: string;
  drafts: Record<string, CriterionDraftValue>;
  overallComment?: string;
  isReevaluation: boolean;
  manualOverride?: boolean;
}): Promise<{ evaluation_id: string; version_number: number; total_weighted_score: number }> {
  if (isLocalSandboxActive()) return localSandbox.submitJudgeEvaluation(params);
  const supabase = getSupabaseClient();
  const scoresPayload = Object.entries(params.drafts).map(([criterion_id, val]) => ({
    criterion_id,
    score_numeric: val.score_numeric ?? null,
    score_label: val.score_label ?? null,
    comment: val.comment?.trim() || null,
  }));

  const { data, error } = await supabase.rpc('submit_judge_evaluation', {
    p_submission_id: params.submissionId,
    p_scores: scoresPayload,
    p_overall_comment: params.overallComment?.trim() || null,
    p_is_reevaluation: params.isReevaluation,
    ...(params.manualOverride ? { p_manual_override: true } : {}),
  });

  if (error) throw new Error(error.message);
  return data as { evaluation_id: string; version_number: number; total_weighted_score: number };
}

export async function fetchJudgeScores(
  eventId: string,
  round: SubmissionRound = 'prelims',
  options?: { includeScoreHistory?: boolean },
): Promise<JudgeScoreRow[]> {
  if (isLocalSandboxActive()) return localSandbox.fetchJudgeScores(eventId, round, options);
  const supabase = getSupabaseClient();
  const { data, error } = await supabase.rpc('get_judge_scores', {
    p_event_id: eventId,
    p_round: round,
    ...(options?.includeScoreHistory ? { p_include_score_history: true } : {}),
  });
  if (error) throw new Error(error.message);
  return (data ?? []) as JudgeScoreRow[];
}

export async function fetchChroniclesSubmissions(
  eventId: string,
  round: SubmissionRound = 'prelims',
): Promise<ChroniclesSubmissionItem[]> {
  if (isLocalSandboxActive()) return localSandbox.fetchChroniclesSubmissions(eventId, round);
  const supabase = getSupabaseClient();
  const { data, error } = await supabase.rpc('get_chronicles_submissions', {
    p_event_id: eventId,
    p_round: round,
  });
  if (error) throw new Error(error.message);
  return (data ?? []) as ChroniclesSubmissionItem[];
}

export async function fetchChroniclesShortlistedFallback(
  eventId: string,
  round: SubmissionRound = 'prelims',
  eventName = '',
): Promise<ChroniclesSubmissionItem[]> {
  if (isLocalSandboxActive()) return localSandbox.fetchChroniclesSubmissions(eventId, round);
  const supabase = getSupabaseClient();
  const { data, error } = await supabase.rpc('get_chronicles_shortlisted_candidates', {
    p_event_id: eventId,
    p_round: round,
  });
  if (!error && Array.isArray(data)) {
    return data as ChroniclesSubmissionItem[];
  }
  // Last-resort backup for Platform Admins / Team Heads if Chronicles RPC fails
  const thItems = await fetchTeamHeadQueue(eventId, round);
  return thItems
    .filter((i) => i.is_finalist && i.status !== 'archived')
    .map((i) => ({
      submission_id: i.submission_id,
      event_id: i.event_id,
      event_name: eventName || 'Event',
      submission_round: i.submission_round,
      participant_name: i.participant_name,
      participant_email: i.participant_email,
      college: i.college,
      department: i.department,
      team_id: i.team_id ?? null,
      team_name: i.team_name ?? null,
      team_members: i.team_members ?? null,
      blind_code: i.blind_code,
      title: i.title,
      submitted_at: i.submitted_at ?? '',
      drive_file_id: i.drive_file_id,
      drive_preview_url: i.drive_preview_url,
      structured_content: i.structured_content,
      extracted_media: i.extracted_media,
      structured_status: i.structured_status,
      structured_error: null,
    }));
}

export async function triggerChroniclesExtraction(
  submissionId: string,
  force = false,
): Promise<void> {
  if (isLocalSandboxActive()) {
    localSandbox.extractChroniclesForSubmission(submissionId, force);
    return;
  }
  await invokeEdgeFunction('extract-chronicles', {
    submission_id: submissionId,
    ...(force ? { force: true } : {}),
  });
}

export async function triggerChroniclesEventBackfill(
  eventId: string,
  force = false,
): Promise<{
  processedCount: number;
  extractedCount: number;
  failedCount: number;
  remainingCount: number;
}> {
  if (isLocalSandboxActive()) {
    return localSandbox.extractChroniclesForEvent(eventId, force);
  }
  return await invokeEdgeFunction<{
    processedCount: number;
    extractedCount: number;
    failedCount: number;
    remainingCount: number;
  }>('extract-chronicles', {
    event_id: eventId,
    ...(force ? { force: true } : {}),
  });
}

export async function fetchChroniclesRenderMedia(
  submissionId: string,
): Promise<{
  bytes: Uint8Array;
  contentType: string;
  sandboxImages?: RenderedPosterImage[];
}> {
  if (isLocalSandboxActive()) {
    return {
      bytes: new Uint8Array(),
      contentType: 'image/png',
      sandboxImages: await localSandbox.renderChroniclesPosterPreview(submissionId),
    };
  }
  return await invokeEdgeFunctionBinary('extract-chronicles', {
    action: 'fetch_chronicles_media',
    submission_id: submissionId,
  });
}

export async function fetchChroniclesAssetBlob(
  submissionId: string,
  driveFileId: string,
): Promise<Blob> {
  if (isLocalSandboxActive()) {
    const pages = await localSandbox.renderChroniclesPosterPreview(submissionId);
    return pages[0]?.pngBlob ?? new Blob([], { type: 'image/png' });
  }
  const res = await invokeEdgeFunctionBinary('extract-chronicles', {
    action: 'fetch_chronicles_media',
    submission_id: submissionId,
    asset_file_id: driveFileId,
  });
  return new Blob([res.bytes.slice()], { type: res.contentType || 'image/png' });
}

export async function fetchScreeningFileMedia(
  submissionId: string,
  slotKey = 'primary',
  options?: { forceRefresh?: boolean; preferSelectableText?: boolean },
): Promise<{
  bytes: Uint8Array;
  contentType: string;
  sandboxImages?: RenderedPosterImage[];
}> {
  if (isLocalSandboxActive()) {
    if (options?.preferSelectableText) {
      return await localSandbox.renderScreeningTextPreview(submissionId, slotKey);
    }
    return {
      bytes: new Uint8Array(),
      contentType: 'image/png',
      sandboxImages: await localSandbox.renderScreeningFilePreview(submissionId, slotKey),
    };
  }
  return await invokeEdgeFunctionBinary('extract-chronicles', {
    action: 'fetch_screening_file',
    submission_id: submissionId,
    slot_key: slotKey,
    ...(options?.forceRefresh ? { force_refresh: true } : {}),
  });
}

export async function warmScreeningPreviews(
  eventId: string,
): Promise<{ processedCount: number; warmedCount: number; remainingCount?: number }> {
  if (isLocalSandboxActive()) {
    return { processedCount: 0, warmedCount: 0, remainingCount: 0 };
  }
  return await invokeEdgeFunction<{
    processedCount: number;
    warmedCount: number;
    remainingCount?: number;
  }>('extract-chronicles', {
    action: 'warm_screening_previews',
    event_id: eventId,
  });
}

export async function adminEditEvaluation(params: {
  evaluationId: string;
  drafts: Record<string, CriterionDraftValue>;
  overallComment: string;
  reason: string;
}): Promise<{ evaluation_id: string; version_number: number; total_weighted_score: number }> {
  if (isLocalSandboxActive()) return localSandbox.adminEditEvaluation(params);
  const supabase = getSupabaseClient();
  const scoresPayload = Object.entries(params.drafts).map(([criterion_id, val]) => ({
    criterion_id,
    score_numeric: val.score_numeric ?? null,
    score_label: val.score_label ?? null,
    comment: val.comment?.trim() || null,
  }));

  const { data, error } = await supabase.rpc('admin_edit_evaluation', {
    p_evaluation_id: params.evaluationId,
    p_scores: scoresPayload,
    p_overall_comment: params.overallComment.trim() || null,
    p_reason: params.reason.trim(),
  });
  if (error) throw new Error(error.message);
  return data as { evaluation_id: string; version_number: number; total_weighted_score: number };
}

export async function fetchTeamHeadDriveFolders(
  eventId: string,
  round: SubmissionRound = 'prelims',
): Promise<TeamHeadDriveFolder[]> {
  if (isLocalSandboxActive()) return localSandbox.getTeamHeadDriveFolders(eventId, round);
  const supabase = getSupabaseClient();
  const { data, error } = await supabase.rpc('get_team_head_drive_folders', {
    p_event_id: eventId,
    p_round: round,
  });
  if (error) throw new Error(error.message);
  return (data ?? []) as TeamHeadDriveFolder[];
}


