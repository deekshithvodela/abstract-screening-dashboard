import {
  EventRegistration,
  EventRoleAssignment,
  ExternalDelegateSource,
  Profile,
  StorageAlert,
  StorageConfig,
  StorageNode,
} from './domain';

export interface VerifyAccessResponse {
  authorised: boolean;
  profile: Profile;
  eventRoles: EventRoleAssignment[];
  registrations: EventRegistration[];
}

export interface ImportParticipantsResponse {
  success: boolean;
  mode: 'append_update' | 'synchronise';
  profilesUpserted: number;
  registrationsActivated: number;
  registrationsRemoved: number;
  invalidRows: Array<{ rowNumber: number; email: string; reason: string }>;
}

export interface StorageOverviewResponse {
  nodes: StorageNode[];
  config: StorageConfig;
  alerts: StorageAlert[];
  logs: Array<{
    id: string;
    storage_node_id: string | null;
    submission_id: string | null;
    action: string;
    bytes_delta: number;
    utilization_pct: number | null;
    details: Record<string, unknown> | null;
    created_at: string;
  }>;
  files: Array<{
    id: string;
    storage_node_id: string;
    original_filename: string;
    file_size_bytes: number;
    uploaded_at: string;
    submission_id: string;
  }>;
  secretReadiness?: Record<
    string,
    {
      oauthClientConfigured: boolean;
      refreshTokenConfigured: boolean;
      folderEnvConfigured: boolean;
      folderEnvMismatch?: boolean;
      supabaseUrlConfigured: boolean;
      supabaseKeyConfigured: boolean;
    }
  >;
}

export interface ExternalSourcesListResponse {
  sources: ExternalDelegateSource[];
  secretReadiness: Record<string, boolean>;
}

export interface ExternalSourcePreviewResponse {
  success: boolean;
  rawCount: number;
  sampleRows: Array<{
    fullName: string;
    email: string;
    matchedEventNames: string[];
    phone?: string;
    college?: string;
    department?: string;
    teamId?: string;
    teamName?: string;
    teamRole?: string;
    teamMembersSummary?: string;
  }>;
  unknownEventNames: string[];
  invalidRows: Array<{ rowNumber: number; email: string; reason: string }>;
}

export interface ExternalSourceSyncResponse extends ImportParticipantsResponse {
  sourceName: string;
  rawCount: number;
  unknownEventNames: string[];
}

export interface DriveFolderPermissionSyncResponse {
  success: boolean;
  rootFoldersSynced: number;
  eventFoldersSynced: number;
  grantedCount: number;
  revokedCount: number;
  warnings: string[];
}

export interface ArchiveSweepResponse {
  success: boolean;
  archivedCount: number;
  skippedCount: number;
  warnings: string[];
}

export interface KritiBridgeEventCountSummary {
  id: string;
  name: string;
  slug: string;
  status: string;
  round_mode: string;
  counts: {
    total: number;
    prelims: number;
    finals: number;
    uploading: number;
    recoverableUploading: number;
    kriti: number;
  };
}

export interface KritiBridgeReadinessResponse {
  success: boolean;
  secrets: {
    kriti_ingest_secret: boolean;
    kriti_drive_folder_id: boolean;
    kriti_supabase_url: boolean;
    kriti_supabase_key: boolean;
    kriti_drive_node_key: string;
  };
  events: KritiBridgeEventCountSummary[];
  missing_delegate_registrations?: Array<{
    event_id: string;
    event_name: string;
    event_slug: string;
    profile_id: string;
    full_name: string;
    email: string;
    college: string | null;
    registration_source: string;
    team_name: string | null;
  }>;
  recent_logs: Array<{
    id: string;
    action: string;
    event_id: string | null;
    created_at: string;
    metadata: Record<string, unknown> | null;
  }>;
}

export interface RecoverStuckSubmissionsResponse {
  success: boolean;
  recovered_count: number;
  skipped_empty_count: number;
}

export interface KritiDriveInboxScanResponse {
  success: boolean;
  configured: boolean;
  node_key?: string;
  folder_id: string | null;
  total_files: number;
  tracked_count?: number;
  untracked_files: Array<{
    id: string;
    name: string;
    mimeType: string;
    size: number;
    folderPath: string;
    createdTime: string | null;
    previewUrl: string;
    source_node_id?: string;
    source_node_key?: string;
    source_node_name?: string;
  }>;
}

export interface AdminRecoverSubmissionResponse {
  success: boolean;
  submission_id: string;
  blind_code: string;
  node_key: string;
}

export interface KritiReconcileResponse {
  success: boolean;
  dry_run: boolean;
  total?: number;
  summary?: {
    synced: number;
    missing: number;
    partial_missing_extras: number;
    stuck_uploading: number;
    event_unmatched: number;
    invalid_source_row: number;
  };
  items?: Array<{
    candidate: {
      externalRef: string;
      eventKey: string;
      round: 'prelims' | 'finals';
      participant: { name: string; email: string; college?: string };
      files: Array<{ item_key: string; filename: string }>;
      storageObjectRefs: Array<{ item_key: string; filename: string; storage_path: string }>;
    };
    matchedEvent: { id: string; name: string; slug: string } | null;
    matchedSubmission: { id: string; status: string; blind_code: string | null } | null;
    status: string;
  }>;
  attempted?: number;
  succeeded?: number;
  failed?: number;
  results?: Array<{ external_ref: string; ok: boolean; error?: string; blind_code?: string }>;
}

export interface SyncAllFinalistFoldersResponse {
  success: boolean;
  foldersSynced: number;
  totalCopiedCount: number;
  totalSkippedCount: number;
  totalRemovedCount: number;
  totalFilesCount: number;
  warnings: string[];
  folders: Array<{
    eventId: string;
    eventName: string;
    round: 'prelims' | 'finals';
    folderId: string;
    folderName: string;
    folderUrl: string;
    copiedCount: number;
    skippedExistingCount: number;
    removedCount: number;
    totalShortlistedFiles: number;
  }>;
}



