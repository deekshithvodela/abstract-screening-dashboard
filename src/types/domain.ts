export type EventRoundMode = 'single_round' | 'prelims_and_finals';
export type SubmissionType = 'document' | 'video_link' | 'video_file';
export type PreviewMode = 'drive_preview' | 'structured_copy';
export type ChroniclesDisplayMode = 'structured_text' | 'image';
export type EventStatus = 'draft' | 'active' | 'closed' | 'archived';
export type SubmissionRound = 'prelims' | 'finals';
export type SubmissionStatus =
  | 'draft'
  | 'uploading'
  | 'final'
  | 'under_evaluation'
  | 'evaluation_completed'
  | 'administratively_reopened'
  | 'archived';

export type EventRoleType = 'team_head' | 'judge';
export type CriterionType = 'numeric_scale' | 'binary_decision';

export interface Profile {
  id: string;
  auth_user_id: string | null;
  email: string;
  username?: string | null;
  auth_type?: 'google' | 'username';
  full_name: string;
  phone: string | null;
  college: string | null;
  department: string | null;
  is_platform_admin: boolean;
  is_chronicles_team?: boolean;
  is_active: boolean;
  last_login_at: string | null;
  created_at: string;
}

export interface ExtraUploadSlotConfig {
  id: string;
  heading: string;
  description: string | null;
  required: boolean;
  judges_can_view: boolean;
  include_in_prelims?: boolean;
  include_in_finals?: boolean;
  accepted_extensions: string[];
  max_file_size_bytes: number;
}

export interface SubmissionExtraFileItem {
  slot_key: string;
  heading: string;
  drive_file_id: string | null;
  drive_preview_url: string | null;
  original_filename: string;
  drive_folder_id?: string | null;
}

export interface EventRecord {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  round_mode: EventRoundMode;
  submission_type: SubmissionType;
  preview_mode: PreviewMode;
  expose_in_chronicles: boolean;
  chronicles_display_mode?: ChroniclesDisplayMode;
  chronicles_round?: SubmissionRound;
  requires_abstract_title: boolean;
  requires_department: boolean;
  accepted_extensions: string[];
  max_file_size_bytes: number;
  submission_deadline: string;
  finals_submission_open: boolean;
  finals_submission_type: SubmissionType;
  finals_accepted_extensions: string[];
  finals_max_file_size_bytes: number;
  finals_deadline: string | null;
  video_max_file_size_bytes?: number;
  finals_video_max_file_size_bytes?: number;
  extra_upload_enabled?: boolean;
  extra_upload_required?: boolean;
  extra_upload_heading?: string | null;
  extra_upload_description?: string | null;
  extra_upload_accepted_extensions?: string[];
  extra_upload_max_file_size_bytes?: number;
  extra_upload_slots?: ExtraUploadSlotConfig[];
  status: EventStatus;
  allow_reevaluation: boolean;
  allow_cross_judge_scores: boolean;
  created_at: string;
}

export interface EventRoleAssignment {
  id: string;
  event_id: string;
  profile_id: string;
  role: EventRoleType;
  allow_manual_score_entry?: boolean;
  is_active: boolean;
  events?: Pick<EventRecord, 'id' | 'name' | 'slug' | 'status'>;
}

export interface TeamMemberSummary {
  full_name: string;
  email: string;
  college?: string | null;
  department?: string | null;
  role?: string | null;
}

export interface EventRegistration {
  id: string;
  event_id: string;
  profile_id: string;
  registration_source: 'import' | 'manual';
  status: 'active' | 'removed';
  is_finalist: boolean;
  finalist_published: boolean;
  finalist_published_at?: string | null;
  finalist_selected_at: string | null;
  finalist_selection_method: 'group_range' | 'individual' | null;
  finalist_note: string | null;
  team_id?: string | null;
  team_name?: string | null;
  team_role?: string | null;
  team_members?: TeamMemberSummary[] | null;
  events?: EventRecord;
}

export interface JudgingCriterion {
  id: string;
  rubric_version_id: string;
  name: string;
  description: string | null;
  criterion_type: CriterionType;
  min_score: number;
  max_score: number;
  weight: number;
  is_mandatory: boolean;
  comment_required: boolean;
  sort_order: number;
}

export interface RubricVersion {
  id: string;
  event_id: string;
  submission_round: SubmissionRound;
  version_number: number;
  title: string;
  is_active: boolean;
  created_at: string;
  judging_criteria?: JudgingCriterion[];
}

export interface StructuredParagraphBlock {
  type: 'paragraph';
  index: number;
  text: string;
  style?: string;
}

export interface StructuredListItem {
  text: string;
  level?: number;
}

export interface StructuredListBlock {
  type: 'list';
  index: number;
  listType: 'bullet' | 'ordered';
  items: StructuredListItem[];
}

export interface StructuredImageBlock {
  type: 'image';
  index: number;
  filename: string;
  mimeType: string;
  width: number | null;
  height: number | null;
  driveFileId: string | null;
  viewUrl: string | null;
}

export type StructuredContentBlock =
  | StructuredParagraphBlock
  | StructuredListBlock
  | StructuredImageBlock;

export interface JudgeSubmissionItem {
  submission_id: string;
  event_id: string;
  submission_round: SubmissionRound;
  blind_code: string;
  title: string;
  department: string | null;
  status: SubmissionStatus;
  submission_type: SubmissionType;
  preview_mode: PreviewMode;
  drive_file_id: string | null;
  drive_preview_url: string | null;
  drive_url: string | null;
  submitted_at: string | null;
  structured_content: StructuredContentBlock[] | null;
  extracted_media: Array<Record<string, unknown>> | null;
  structured_status: 'not_applicable' | 'pending' | 'processing' | 'ready' | 'failed';
  extra_file_heading?: string | null;
  extra_drive_file_id?: string | null;
  extra_drive_preview_url?: string | null;
  extra_original_filename?: string | null;
  extra_files?: SubmissionExtraFileItem[];
  my_evaluation_id: string | null;
  my_total_weighted_score: number | null;
  my_overall_comment: string | null;
  my_evaluated_at: string | null;
  my_scores: Array<{
    criterion_id: string;
    score_numeric: number | null;
    score_label: string | null;
    comment: string | null;
  }>;
}

export interface TeamHeadSubmissionItem extends Omit<
  JudgeSubmissionItem,
  'my_evaluation_id' | 'my_total_weighted_score' | 'my_overall_comment' | 'my_evaluated_at' | 'my_scores'
> {
  participant_id: string;
  participant_name: string;
  participant_email: string;
  phone: string | null;
  college: string | null;
  department: string | null;
  team_id?: string | null;
  team_name?: string | null;
  team_role?: string | null;
  team_members?: TeamMemberSummary[] | null;
  is_locked: boolean;
  is_finalist: boolean;
  submission_version: number;
  reopen_reason: string | null;
  archived_previous_status?: SubmissionStatus | null;
  archive_reason?: string | null;
  drive_folder_id?: string | null;
  extra_drive_folder_id?: string | null;
  evaluations: Array<{
    evaluation_id: string;
    judge_profile_id: string;
    judge_name: string;
    judge_email: string;
    version_number: number;
    is_active?: boolean;
    is_manual_override?: boolean;
    total_weighted_score: number;
    overall_comment: string | null;
    submitted_at: string;
    scores: Array<{
      criterion_id: string;
      score_numeric: number | null;
      score_label: string | null;
      comment: string | null;
    }>;
  }>;
}

export interface RankingRow {
  rank_position: number;
  is_tied: boolean;
  submission_id: string;
  registration_id: string | null;
  participant_id: string;
  participant_name: string;
  participant_email: string;
  college: string | null;
  department: string | null;
  team_id?: string | null;
  team_name?: string | null;
  team_members?: TeamMemberSummary[] | null;
  blind_code: string;
  title: string;
  submission_status: SubmissionStatus;
  submitted_at: string;
  evaluations_count: number;
  avg_weighted_score: number | null;
  total_score_sum: number;
  min_score: number | null;
  max_score: number | null;
  is_finalist: boolean;
  finalist_published: boolean;
  finalist_published_at?: string | null;
  finalist_selection_method: 'group_range' | 'individual' | null;
  finalist_selected_at: string | null;
  criterion_averages: Array<{
    criterion_id: string;
    criterion_name: string;
    avg_score: number | null;
  }>;
}

export interface ChroniclesSubmissionItem {
  submission_id: string;
  event_id: string;
  event_name: string;
  submission_round: SubmissionRound;
  participant_name: string;
  participant_email: string;
  college: string | null;
  department: string | null;
  team_id?: string | null;
  team_name?: string | null;
  team_members?: TeamMemberSummary[] | null;
  blind_code: string;
  title: string;
  submitted_at: string;
  drive_file_id: string | null;
  drive_preview_url: string | null;
  structured_content: StructuredContentBlock[] | null;
  extracted_media: Array<Record<string, unknown>> | null;
  structured_status: 'not_applicable' | 'pending' | 'processing' | 'ready' | 'failed';
  structured_error: string | null;
  extraction_version?: number;
  chronicles_display_mode?: ChroniclesDisplayMode;
  chronicles_round?: SubmissionRound;
  original_filename?: string | null;
}

export interface StorageNode {
  id: string;
  node_key: string;
  provider_type: 'google_drive' | 'supabase';
  node_name: string;
  project_identifier: string;
  bucket_or_folder_id: string;
  status: 'active' | 'standby' | 'full' | 'unavailable' | 'retired';
  priority: number;
  capacity_limit_bytes: number;
  used_storage_bytes: number;
  last_usage_check: string | null;
  is_active: boolean;
}

export interface StorageConfig {
  info_threshold_pct: number;
  warning_threshold_pct: number;
  recommend_threshold_pct: number;
  stop_threshold_pct: number;
}

export interface StorageAlert {
  id: string;
  storage_node_id: string | null;
  severity: 'info' | 'warning' | 'critical';
  threshold_pct: number | null;
  message: string;
  acknowledged: boolean;
  created_at: string;
}

export interface EventAnalytics {
  total_registered: number;
  total_submissions: number;
  pending_submissions: number;
  completed_submissions: number;
  pending_evaluations: number;
  completed_evaluations: number;
  evaluation_completion_pct: number;
  average_score: number;
  score_distribution: Array<{ range: string; count: number }>;
  judge_progress: Array<{
    judge_id: string;
    judge_name: string;
    judge_email: string;
    completed_count: number;
    total_submissions: number;
  }>;
}

export interface RankingJudgeStat {
  judge_profile_id: string;
  judge_name: string;
  judge_email: string;
  evaluated_count: number;
  total_submissions: number;
  completion_pct: number;
  avg_score_given: number | null;
  min_score_given: number | null;
  max_score_given: number | null;
  is_complete: boolean;
  is_excluded: boolean;
}

export interface TeamHeadDriveFolder {
  folder_id: string;
  label: string;
  scope: 'event_round' | 'finalists' | 'extra' | 'archive' | string;
  node_name: string;
}

export interface FinalistDriveSyncResult {
  folderId: string;
  folderName: string;
  folderUrl: string;
  nodeName: string;
  copiedCount: number;
  skippedExistingCount: number;
  removedCount: number;
  totalShortlistedFiles: number;
  anyoneShared: boolean;
}

export interface ExternalDelegateSource {
  id: string;
  source_name: string;
  connection_mode: 'same_db_table' | 'external_supabase';
  external_supabase_url: string | null;
  secret_env_key: string | null;
  source_table: string;
  col_full_name: string;
  col_email: string;
  col_events: string | null;
  col_phone: string | null;
  col_college: string | null;
  col_department: string | null;
  col_team_id?: string | null;
  col_team_name?: string | null;
  col_team_role?: string | null;
  col_team_members?: string | null;
  team_table?: string | null;
  team_table_id_col?: string | null;
  team_table_name_col?: string | null;
  team_members_table?: string | null;
  team_member_team_id_col?: string | null;
  team_member_email_col?: string | null;
  team_member_name_col?: string | null;
  team_member_role_col?: string | null;
  filter_column: string | null;
  filter_value: string | null;
  default_event_id: string | null;
  sync_mode: 'append_update' | 'synchronise';
  is_active: boolean;
  last_synced_at: string | null;
  last_sync_summary: Record<string, unknown> | null;
  created_at?: string;
}


