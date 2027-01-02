import { isLocalSandboxActive, localSandbox } from '../testing/localSandbox';
import {
  AdminRecoverSubmissionResponse,
  ArchiveSweepResponse,
  DriveFolderPermissionSyncResponse,
  KritiBridgeReadinessResponse,
  KritiDriveInboxScanResponse,
  KritiReconcileResponse,
  RecoverStuckSubmissionsResponse,
  StorageOverviewResponse,
  SyncAllFinalistFoldersResponse,
} from '../types/api';
import { invokeEdgeFunction } from './supabaseClient';

export async function fetchStorageOverview(): Promise<StorageOverviewResponse> {
  if (isLocalSandboxActive()) return localSandbox.getStorageOverview();
  return await invokeEdgeFunction<StorageOverviewResponse>('storage-admin', {
    action: 'list_overview',
  });
}

export async function activateStorageNode(nodeId: string): Promise<void> {
  if (isLocalSandboxActive()) {
    localSandbox.activateStorageNode(nodeId);
    return;
  }
  await invokeEdgeFunction('storage-admin', { action: 'activate_node', node_id: nodeId });
}

export async function deactivateStorageNode(nodeId: string): Promise<void> {
  if (isLocalSandboxActive()) {
    localSandbox.deactivateStorageNode(nodeId);
    return;
  }
  await invokeEdgeFunction('storage-admin', { action: 'deactivate_node', node_id: nodeId });
}

export async function updateStorageNodePriority(nodeId: string, priority: number): Promise<void> {
  if (isLocalSandboxActive()) {
    localSandbox.updateStorageNodePriority(nodeId, priority);
    return;
  }
  await invokeEdgeFunction('storage-admin', {
    action: 'update_priority',
    node_id: nodeId,
    priority,
  });
}

export async function updateStorageNode(params: {
  node_id: string;
  provider_type: 'google_drive' | 'supabase';
  node_name: string;
  project_identifier: string;
  bucket_or_folder_id: string;
  capacity_limit_bytes: number;
  priority: number;
}): Promise<void> {
  if (isLocalSandboxActive()) {
    localSandbox.updateStorageNode(params);
    return;
  }
  await invokeEdgeFunction('storage-admin', {
    action: 'update_node',
    ...params,
  });
}

export async function refreshStorageUsage(nodeId?: string): Promise<void> {
  if (isLocalSandboxActive()) {
    localSandbox.refreshStorageUsage();
    return;
  }
  await invokeEdgeFunction('storage-admin', { action: 'refresh_usage', node_id: nodeId });
}

export async function updateStorageThresholds(thresholds: {
  info_threshold_pct: number;
  warning_threshold_pct: number;
  recommend_threshold_pct: number;
  stop_threshold_pct: number;
}): Promise<void> {
  if (isLocalSandboxActive()) {
    localSandbox.updateStorageThresholds(thresholds);
    return;
  }
  await invokeEdgeFunction('storage-admin', {
    action: 'update_thresholds',
    ...thresholds,
  });
}

export async function registerStorageNode(node: {
  node_key: string;
  provider_type: 'google_drive' | 'supabase';
  node_name: string;
  project_identifier: string;
  bucket_or_folder_id: string;
  capacity_limit_bytes: number;
  priority: number;
}): Promise<void> {
  if (isLocalSandboxActive()) {
    localSandbox.registerStorageNode(node);
    return;
  }
  await invokeEdgeFunction('storage-admin', {
    action: 'register_node',
    ...node,
  });
}

export async function deleteStorageNode(nodeId: string): Promise<void> {
  if (isLocalSandboxActive()) {
    localSandbox.deleteStorageNode(nodeId);
    return;
  }
  await invokeEdgeFunction('storage-admin', { action: 'delete_node', node_id: nodeId });
}

export async function acknowledgeStorageAlert(alertId: string): Promise<void> {
  if (isLocalSandboxActive()) {
    localSandbox.acknowledgeStorageAlert(alertId);
    return;
  }
  await invokeEdgeFunction('storage-admin', { action: 'acknowledge_alert', alert_id: alertId });
}

export async function syncDriveFolderPermissions(
  nodeId?: string,
): Promise<DriveFolderPermissionSyncResponse> {
  if (isLocalSandboxActive()) {
    return localSandbox.syncDriveFolderPermissions();
  }
  return await invokeEdgeFunction<DriveFolderPermissionSyncResponse>('storage-admin', {
    action: 'sync_folder_permissions',
    node_id: nodeId,
  });
}

export async function syncAllFinalistDriveFolders(): Promise<SyncAllFinalistFoldersResponse> {
  if (isLocalSandboxActive()) {
    return localSandbox.syncAllFinalistDriveFolders();
  }
  return await invokeEdgeFunction<SyncAllFinalistFoldersResponse>('storage-admin', {
    action: 'sync_all_finalist_folders',
  });
}

export async function archiveOldSubmissionVersions(eventId?: string): Promise<ArchiveSweepResponse> {
  if (isLocalSandboxActive()) {
    return localSandbox.archiveOldSubmissionVersions();
  }
  return await invokeEdgeFunction<ArchiveSweepResponse>('storage-admin', {
    action: 'archive_old_submission_versions',
    event_id: eventId,
  });
}

export async function fetchKritiBridgeReadiness(): Promise<KritiBridgeReadinessResponse> {
  if (isLocalSandboxActive()) {
    return localSandbox.getKritiBridgeReadiness();
  }
  return await invokeEdgeFunction<KritiBridgeReadinessResponse>('storage-admin', {
    action: 'kriti_bridge_readiness',
  });
}

export async function recoverStuckSubmissions(
  eventId?: string,
): Promise<RecoverStuckSubmissionsResponse> {
  if (isLocalSandboxActive()) {
    return localSandbox.recoverStuckSubmissions(eventId);
  }
  return await invokeEdgeFunction<RecoverStuckSubmissionsResponse>('storage-admin', {
    action: 'recover_stuck_submissions',
    event_id: eventId,
  });
}

export async function scanKritiDriveInbox(): Promise<KritiDriveInboxScanResponse> {
  if (isLocalSandboxActive()) {
    return localSandbox.scanKritiDriveInbox();
  }
  return await invokeEdgeFunction<KritiDriveInboxScanResponse>('storage-admin', {
    action: 'scan_kriti_drive_inbox',
  });
}

export async function reconcileKritiRecords(params: {
  dry_run?: boolean;
  rows?: Array<Record<string, unknown>>;
  table?: string;
  bucket?: string;
  event_override?: string;
  round_override?: 'prelims' | 'finals';
  include_partial?: boolean;
}): Promise<KritiReconcileResponse> {
  if (isLocalSandboxActive()) {
    return localSandbox.reconcileKritiRecords(params);
  }
  return await invokeEdgeFunction<KritiReconcileResponse>('storage-admin', {
    action: 'reconcile_kriti_records',
    ...params,
  });
}

export async function attachDriveInboxFile(params: {
  event_id: string;
  round?: 'prelims' | 'finals';
  participant_email: string;
  participant_name: string;
  college?: string;
  title?: string;
  drive_file_id: string;
  source_node_id?: string;
  filename?: string;
  mime_type?: string;
}): Promise<AdminRecoverSubmissionResponse> {
  if (isLocalSandboxActive()) {
    return localSandbox.recoverMissingSubmission(params);
  }
  return await invokeEdgeFunction<AdminRecoverSubmissionResponse>('storage-admin', {
    action: 'attach_drive_inbox_file',
    ...params,
  });
}

export async function adminUploadMissingSubmission(
  formData: FormData,
): Promise<AdminRecoverSubmissionResponse> {
  if (isLocalSandboxActive()) {
    return localSandbox.recoverMissingSubmission({
      event_id: String(formData.get('event_id') ?? ''),
      participant_email: String(formData.get('participant_email') ?? ''),
    });
  }
  if (!formData.has('action')) {
    formData.set('action', 'admin_upload_missing_submission');
  }
  return await invokeEdgeFunction<AdminRecoverSubmissionResponse>('storage-admin', formData);
}

