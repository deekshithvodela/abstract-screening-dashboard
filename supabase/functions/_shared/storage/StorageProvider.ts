export interface StorageNodeRecord {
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
  is_active: boolean;
}

/**
 * Prefer valid non-placeholder DB `bucket_or_folder_id` edited in Dashboard UI over legacy env secrets,
 * using env fallback when DB still holds a `CONFIGURE_*` placeholder.
 */
export function resolveDriveNodeFolderId(
  dbFolderId: unknown,
  envFolderId: unknown,
): { folderId: string; hasEnvMismatch: boolean } {
  const cleanDb = String(dbFolderId ?? '').trim();
  const cleanEnv = String(envFolderId ?? '').trim();
  const dbValid = Boolean(cleanDb) && !cleanDb.startsWith('CONFIGURE_');
  const envValid = Boolean(cleanEnv) && !cleanEnv.startsWith('CONFIGURE_');
  return {
    folderId: dbValid ? cleanDb : envValid ? cleanEnv : '',
    hasEnvMismatch: dbValid && envValid && cleanDb !== cleanEnv,
  };
}

export interface UploadedObjectResult {
  objectPathOrFileId: string;
  bucketOrFolderId: string;
  previewUrl: string | null;
  sizeBytes: number;
}

export interface StorageProvider {
  uploadBlindDocument(params: {
    eventSlug: string;
    eventFolderName?: string;
    submissionRound: string;
    subfolderName?: string;
    blindFilename: string;
    mimeType: string;
    bytes: Uint8Array;
  }): Promise<UploadedObjectResult>;

  prepareAssetFolder?(params: {
    eventSlug: string;
    eventFolderName?: string;
    submissionRound: string;
    assetFolderName: string;
  }): Promise<string>;

  uploadSupportingAsset?(params: {
    eventSlug: string;
    eventFolderName?: string;
    submissionRound: string;
    assetFolderName: string;
    preparedFolderId?: string;
    filename: string;
    mimeType: string;
    bytes: Uint8Array;
  }): Promise<{ fileId: string; viewUrl: string }>;

  deleteObject(objectPathOrFileId: string): Promise<void>;

  initResumableBlindUpload?(params: {
    eventSlug: string;
    eventFolderName?: string;
    submissionRound: string;
    blindFilename: string;
    mimeType: string;
    originHeader?: string | null;
  }): Promise<{ sessionUrl: string; bucketOrFolderId: string }>;

  finalizeResumableBlindUpload?(fileId: string): Promise<{
    objectPathOrFileId: string;
    mimeType: string;
    sizeBytes: number;
    parents: string[];
    trashed: boolean;
    previewUrl: string;
  }>;

  /** KRITI bridge: read a Drive file and its folder's parents (null when the file is gone). Drive providers only. */
  inspectDriveSource?(fileId: string): Promise<{
    meta: { id: string; name: string; mimeType: string; size: number; parents: string[]; trashed: boolean };
    parentParents: string[];
  } | null>;

  /** Extended Drive inspection collecting parent ancestor IDs up to maxDepth hops. */
  inspectDriveSourceDeep?(
    fileId: string,
    maxDepth?: number,
  ): Promise<{
    meta: { id: string; name: string; mimeType: string; size: number; parents: string[]; trashed: boolean };
    parentParents: string[];
    ancestorIds: string[];
  } | null>;

  /** KRITI bridge: copy a file already in this node's Drive into the event folder, without downloading it. */
  copyBlindDocumentFromDrive?(params: {
    eventSlug: string;
    eventFolderName?: string;
    submissionRound: string;
    subfolderName?: string;
    blindFilename: string;
    sourceFileId: string;
  }): Promise<UploadedObjectResult & { mimeType: string; sha256: string | null }>;

  /** Move a superseded Drive file into `<Event Folder>/archive/` without altering its Drive file ID. */
  archiveFileObject?(params: {
    fileId: string;
    previousParentId?: string | null;
    eventSlug: string;
    eventFolderName?: string;
    submissionRound: string;
  }): Promise<{ archiveFolderId: string }>;

  /** Move an archived Drive file back out of `archive/` into the active event/extra folder on reinstatement. */
  restoreArchivedFileObject?(params: {
    fileId: string;
    previousParentId?: string | null;
    targetFolderId?: string | null;
    eventSlug: string;
    eventFolderName?: string;
    submissionRound: string;
    subfolderName?: string | null;
  }): Promise<{ activeFolderId: string }>;

  convertLegacyDocToDocx?(bytes: Uint8Array, tempName: string): Promise<Uint8Array>;

  downloadObjectBytes?(objectPathOrFileId: string): Promise<Uint8Array>;

  checkHealthAndUsage(): Promise<{ healthy: boolean; reportedUsedBytes?: number; error?: string }>;
}

