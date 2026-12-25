import { GoogleDriveClient } from '../drive/GoogleDriveClient.ts';
import { formatRoundMasterFolder, sanitizeStorageSegment } from '../filename.ts';
import {
  resolveDriveNodeFolderId,
  StorageNodeRecord,
  StorageProvider,
  UploadedObjectResult,
} from './StorageProvider.ts';

export class GoogleDriveStorageProvider implements StorageProvider {
  readonly node: StorageNodeRecord;
  private client: GoogleDriveClient;
  private rootFolderId: string;

  constructor(node: StorageNodeRecord) {
    const keyUpper = node.node_key.toUpperCase();
    const refreshToken = Deno.env.get(`STORAGE_${keyUpper}_DRIVE_REFRESH_TOKEN`);
    const envFolderId = Deno.env.get(`STORAGE_${keyUpper}_DRIVE_FOLDER_ID`);

    if (!refreshToken) {
      throw new Error(`Missing Drive secret STORAGE_${keyUpper}_DRIVE_REFRESH_TOKEN`);
    }

    this.node = node;
    this.client = new GoogleDriveClient(refreshToken);
    this.rootFolderId = resolveDriveNodeFolderId(node.bucket_or_folder_id, envFolderId).folderId;

    if (!this.rootFolderId) {
      throw new Error(`Storage node ${node.node_key} does not have a valid Drive folder ID configured`);
    }
  }

  private async resolveEventRoundFolder(
    submissionRound: string,
    eventFolderName: string,
  ): Promise<string> {
    const roundMaster = formatRoundMasterFolder(submissionRound);
    const roundFolderId = await this.client.ensureSubfolder(this.rootFolderId, roundMaster);
    const safeEventName = sanitizeStorageSegment(eventFolderName, 'Event');
    return await this.client.ensureSubfolder(roundFolderId, safeEventName);
  }

  async uploadBlindDocument(params: {
    eventSlug: string;
    eventFolderName?: string;
    submissionRound: string;
    subfolderName?: string;
    blindFilename: string;
    mimeType: string;
    bytes: Uint8Array;
  }): Promise<UploadedObjectResult> {
    const eventFolderId = await this.resolveEventRoundFolder(
      params.submissionRound,
      params.eventFolderName ?? params.eventSlug,
    );
    const targetFolderId = params.subfolderName?.trim()
      ? await this.client.ensureSubfolder(
          eventFolderId,
          sanitizeStorageSegment(params.subfolderName, 'Additional Files'),
        )
      : eventFolderId;

    const uploaded = await this.client.uploadFile(
      targetFolderId,
      params.blindFilename,
      params.mimeType,
      params.bytes,
    );

    await this.client.setAnyoneReaderPermission(uploaded.id);

    return {
      objectPathOrFileId: uploaded.id,
      bucketOrFolderId: targetFolderId,
      previewUrl: `https://drive.google.com/file/d/${uploaded.id}/preview`,
      sizeBytes: uploaded.size || params.bytes.length,
    };
  }

  async prepareAssetFolder(params: {
    eventSlug: string;
    eventFolderName?: string;
    submissionRound: string;
    assetFolderName: string;
  }): Promise<string> {
    const eventFolderId = await this.resolveEventRoundFolder(
      params.submissionRound,
      params.eventFolderName ?? params.eventSlug,
    );
    const mediaParentId = await this.client.ensureSubfolder(eventFolderId, 'extracted_media');
    return await this.client.ensureSubfolder(mediaParentId, params.assetFolderName);
  }

  async uploadSupportingAsset(params: {
    eventSlug: string;
    eventFolderName?: string;
    submissionRound: string;
    assetFolderName: string;
    preparedFolderId?: string;
    filename: string;
    mimeType: string;
    bytes: Uint8Array;
  }): Promise<{ fileId: string; viewUrl: string }> {
    const subFolderId =
      params.preparedFolderId ?? (await this.prepareAssetFolder(params));

    const uploaded = await this.client.uploadFile(
      subFolderId,
      params.filename,
      params.mimeType,
      params.bytes,
    );
    await this.client.setAnyoneReaderPermission(uploaded.id);

    return {
      fileId: uploaded.id,
      viewUrl: `https://drive.google.com/uc?export=view&id=${uploaded.id}`,
    };
  }

  async initResumableBlindUpload(params: {
    eventSlug: string;
    eventFolderName?: string;
    submissionRound: string;
    blindFilename: string;
    mimeType: string;
    originHeader?: string | null;
  }): Promise<{ sessionUrl: string; bucketOrFolderId: string }> {
    const eventFolderId = await this.resolveEventRoundFolder(
      params.submissionRound,
      params.eventFolderName ?? params.eventSlug,
    );
    const sessionUrl = await this.client.createResumableUploadSession(
      eventFolderId,
      params.blindFilename,
      params.mimeType,
      params.originHeader,
    );
    return {
      sessionUrl,
      bucketOrFolderId: eventFolderId,
    };
  }

  async finalizeResumableBlindUpload(fileId: string): Promise<{
    objectPathOrFileId: string;
    mimeType: string;
    sizeBytes: number;
    parents: string[];
    trashed: boolean;
    previewUrl: string;
  }> {
    const meta = await this.client.getFileMetadata(fileId);
    if (meta.trashed) {
      throw new Error('Uploaded file is marked as trashed in Google Drive.');
    }
    await this.client.setAnyoneReaderPermission(meta.id);
    return {
      objectPathOrFileId: meta.id,
      mimeType: meta.mimeType,
      sizeBytes: meta.size,
      parents: meta.parents,
      trashed: meta.trashed,
      previewUrl: `https://drive.google.com/file/d/${meta.id}/preview`,
    };
  }

  async inspectDriveSource(fileId: string): Promise<{
    meta: { id: string; name: string; mimeType: string; size: number; parents: string[]; trashed: boolean };
    parentParents: string[];
  } | null> {
    const meta = await this.client.findFileMetadata(fileId);
    if (!meta) return null;
    const folder = meta.parents[0] ? await this.client.findFileMetadata(meta.parents[0]) : null;
    return { meta, parentParents: folder?.parents ?? [] };
  }

  async inspectDriveSourceDeep(
    fileId: string,
    maxDepth = 3,
  ): Promise<{
    meta: { id: string; name: string; mimeType: string; size: number; parents: string[]; trashed: boolean };
    parentParents: string[];
    ancestorIds: string[];
  } | null> {
    const meta = await this.client.findFileMetadata(fileId);
    if (!meta) return null;
    const folder = meta.parents[0] ? await this.client.findFileMetadata(meta.parents[0]) : null;
    const ancestorIds = await this.client.getAncestorFolderIds(meta.parents, maxDepth);
    return {
      meta,
      parentParents: folder?.parents ?? [],
      ancestorIds,
    };
  }

  async copyBlindDocumentFromDrive(params: {
    eventSlug: string;
    eventFolderName?: string;
    submissionRound: string;
    subfolderName?: string;
    blindFilename: string;
    sourceFileId: string;
  }): Promise<UploadedObjectResult & { mimeType: string; sha256: string | null }> {
    const eventFolderId = await this.resolveEventRoundFolder(
      params.submissionRound,
      params.eventFolderName ?? params.eventSlug,
    );
    const targetFolderId = params.subfolderName?.trim()
      ? await this.client.ensureSubfolder(
          eventFolderId,
          sanitizeStorageSegment(params.subfolderName, 'Additional Files'),
        )
      : eventFolderId;
    const copied = await this.client.copyFile(params.sourceFileId, targetFolderId, params.blindFilename);
    // the copy gets the same view-only preview access every stored submission gets; the KRITI original is untouched
    await this.client.setAnyoneReaderPermission(copied.id);
    return {
      objectPathOrFileId: copied.id,
      bucketOrFolderId: targetFolderId,
      previewUrl: `https://drive.google.com/file/d/${copied.id}/preview`,
      sizeBytes: copied.size,
      mimeType: copied.mimeType,
      sha256: copied.sha256,
    };
  }

  async archiveFileObject(params: {
    fileId: string;
    previousParentId?: string | null;
    eventSlug: string;
    eventFolderName?: string;
    submissionRound: string;
  }): Promise<{ archiveFolderId: string }> {
    const eventFolderId = await this.resolveEventRoundFolder(
      params.submissionRound,
      params.eventFolderName ?? params.eventSlug,
    );
    const archiveFolderId = await this.client.ensureSubfolder(eventFolderId, 'archive');
    if (params.previousParentId?.trim() === archiveFolderId) {
      return { archiveFolderId };
    }
    await this.client.moveFileToFolder(
      params.fileId,
      archiveFolderId,
      params.previousParentId?.trim() ? [params.previousParentId.trim()] : undefined,
    );
    return { archiveFolderId };
  }

  async restoreArchivedFileObject(params: {
    fileId: string;
    previousParentId?: string | null;
    targetFolderId?: string | null;
    eventSlug: string;
    eventFolderName?: string;
    submissionRound: string;
    subfolderName?: string | null;
  }): Promise<{ activeFolderId: string }> {
    let activeFolderId = params.targetFolderId?.trim() || '';
    if (!activeFolderId) {
      const eventFolderId = await this.resolveEventRoundFolder(
        params.submissionRound,
        params.eventFolderName ?? params.eventSlug,
      );
      activeFolderId = params.subfolderName?.trim()
        ? await this.client.ensureSubfolder(
            eventFolderId,
            sanitizeStorageSegment(params.subfolderName, 'Additional Files'),
          )
        : eventFolderId;
    }

    if (params.previousParentId?.trim() === activeFolderId) {
      return { activeFolderId };
    }

    await this.client.moveFileToFolder(
      params.fileId,
      activeFolderId,
      params.previousParentId?.trim() ? [params.previousParentId.trim()] : undefined,
    );
    return { activeFolderId };
  }

  async ensureEventFolder(params: {
    eventFolderName: string;
    submissionRound: string;
  }): Promise<string> {
    return await this.resolveEventRoundFolder(params.submissionRound, params.eventFolderName);
  }

  async scanFolderTree(folderId: string, maxDepth = 3) {
    return await this.client.listFolderTree(folderId, maxDepth);
  }

  async downloadObjectBytes(fileId: string): Promise<Uint8Array> {
    return await this.client.downloadFileBytes(fileId);
  }

  async convertLegacyDocToDocx(bytes: Uint8Array, tempName: string): Promise<Uint8Array> {
    return await this.client.convertLegacyDocToDocxBytes(this.rootFolderId, tempName, bytes);
  }

  async deleteObject(objectPathOrFileId: string): Promise<void> {
    await this.client.deleteFile(objectPathOrFileId);
  }

  async checkHealthAndUsage(): Promise<{ healthy: boolean; reportedUsedBytes?: number; error?: string }> {
    try {
      const quota = await this.client.getAboutQuota();
      return {
        healthy: true,
        reportedUsedBytes: quota.usageInDrive || quota.usage,
      };
    } catch (err) {
      return {
        healthy: false,
        error: err instanceof Error ? err.message : 'Drive health check failed',
      };
    }
  }
}

