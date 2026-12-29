import { SupabaseClient } from 'npm:@supabase/supabase-js@2.49.1';
import { GoogleDriveClient } from './drive/GoogleDriveClient.ts';
import { StorageNodeRecord } from './storage/StorageProvider.ts';

export const PREVIEW_CACHE_BUCKET = 'submission-previews';

const DRIVE_OBJECT_ID_REGEX = /^[a-zA-Z0-9_-]{5,128}$/;
const MAX_CACHEABLE_BYTES = 25 * 1024 * 1024;

export const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

export const OFFICE_MIME_BY_EXT: Record<string, string> = {
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.rtf': 'application/rtf',
};

export const GOOGLE_WORKSPACE_DOC_MIMES = new Set([
  'application/vnd.google-apps.document',
  'application/vnd.google-apps.presentation',
  'application/vnd.google-apps.spreadsheet',
]);

export function isDriveCacheStale(
  cachedModifiedAt: string | null | undefined,
  liveModifiedAt: string | null | undefined,
): boolean {
  if (!liveModifiedAt) return false;
  if (!cachedModifiedAt) return true;
  return cachedModifiedAt !== liveModifiedAt;
}

export function getExtensionLower(filename: string): string {
  const lower = String(filename ?? '').toLowerCase().trim();
  const dot = lower.lastIndexOf('.');
  return dot >= 0 ? lower.slice(dot) : '';
}

export function resolvePreviewCachePlan(filename: string):
  | { kind: 'direct'; targetMime: string; targetExt: string }
  | { kind: 'office'; targetMime: 'application/pdf'; targetExt: '.pdf'; sourceMime: string }
  | { kind: 'unsupported' } {
  const ext = getExtensionLower(filename);
  if (ext === '.pdf') {
    return { kind: 'direct', targetMime: 'application/pdf', targetExt: '.pdf' };
  }
  if (IMAGE_MIME_BY_EXT[ext]) {
    return { kind: 'direct', targetMime: IMAGE_MIME_BY_EXT[ext], targetExt: ext };
  }
  if (ext === '.txt') {
    return { kind: 'direct', targetMime: 'text/plain; charset=utf-8', targetExt: '.txt' };
  }
  if (OFFICE_MIME_BY_EXT[ext]) {
    return {
      kind: 'office',
      targetMime: 'application/pdf',
      targetExt: '.pdf',
      sourceMime: OFFICE_MIME_BY_EXT[ext],
    };
  }
  return { kind: 'unsupported' };
}

export function buildPreviewCacheObjectPath(params: {
  submissionId: string;
  fileSlot: string;
  fileSlotKey?: string | null;
  submissionVersion: number;
  targetExt: string;
}): string {
  const slotClean = String(
    params.fileSlot === 'primary' ? 'primary' : params.fileSlotKey || 'extra',
  )
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .slice(0, 48) || 'file';
  const ver = Math.max(1, Math.floor(params.submissionVersion || 1));
  return `${params.submissionId}/${slotClean}_v${ver}${params.targetExt}`;
}

export async function warmSubmissionFilePreviewCache(params: {
  adminClient: SupabaseClient;
  submissionId: string;
  submissionFileId?: string | null;
  fileSlot: 'primary' | 'extra';
  fileSlotKey?: string | null;
  submissionVersion: number;
  driveFileId: string;
  originalFilename: string;
  storageNode: Pick<StorageNodeRecord, 'node_key' | 'bucket_or_folder_id' | 'provider_type'>;
  preloadedBytes?: Uint8Array | null;
  knownModifiedTime?: string | null;
  knownDriveMimeType?: string | null;
}): Promise<{
  status: 'ready' | 'not_applicable' | 'failed';
  cachePath: string | null;
  cacheMime: string | null;
  modifiedTime?: string | null;
  bytes?: Uint8Array;
}> {
  const {
    adminClient,
    submissionId,
    submissionFileId,
    fileSlot,
    fileSlotKey,
    submissionVersion,
    driveFileId,
    originalFilename,
    storageNode,
    preloadedBytes,
    knownModifiedTime,
    knownDriveMimeType,
  } = params;

  const plan = resolvePreviewCachePlan(originalFilename);
  const updateRow = async (fields: {
    preview_cache_path: string | null;
    preview_cache_mime: string | null;
    preview_cache_status: 'ready' | 'not_applicable' | 'failed';
    preview_drive_modified_at?: string | null;
  }) => {
    let q = adminClient.from('submission_files').update(fields);
    if (submissionFileId) {
      q = q.eq('id', submissionFileId);
    } else {
      q = q
        .eq('submission_id', submissionId)
        .eq('file_slot', fileSlot)
        .eq('is_current', true);
      if (fileSlot === 'extra' && fileSlotKey) {
        q = q.eq('file_slot_key', fileSlotKey);
      }
    }
    await q;
  };

  if (plan.kind === 'unsupported') {
    await updateRow({
      preview_cache_path: null,
      preview_cache_mime: null,
      preview_cache_status: 'not_applicable',
    }).catch(() => undefined);
    return { status: 'not_applicable', cachePath: null, cacheMime: null };
  }

  try {
    if (storageNode.provider_type !== 'google_drive' || !DRIVE_OBJECT_ID_REGEX.test(driveFileId.trim())) {
      return { status: 'failed', cachePath: null, cacheMime: null };
    }

    const keyUpper = storageNode.node_key.toUpperCase();
    const refreshToken = Deno.env.get(`STORAGE_${keyUpper}_DRIVE_REFRESH_TOKEN`);
    if (!refreshToken) {
      return { status: 'failed', cachePath: null, cacheMime: null };
    }

    const driveClient = new GoogleDriveClient(refreshToken);
    const trimmedId = driveFileId.trim();
    const liveMeta =
      knownModifiedTime !== undefined && knownDriveMimeType !== undefined
        ? { modifiedTime: knownModifiedTime, mimeType: knownDriveMimeType ?? '' }
        : await driveClient.findFileMetadata(trimmedId).catch(() => null);
    const resolvedModifiedTime = liveMeta?.modifiedTime ?? knownModifiedTime ?? null;
    const driveMime = String(liveMeta?.mimeType ?? knownDriveMimeType ?? '').toLowerCase();

    let cacheBytes: Uint8Array;
    let targetMime = plan.targetMime;
    let targetExt = plan.targetExt;

    if (GOOGLE_WORKSPACE_DOC_MIMES.has(driveMime)) {
      cacheBytes = await driveClient.exportFileBytes(trimmedId, 'application/pdf');
      targetMime = 'application/pdf';
      targetExt = '.pdf';
    } else {
      const sourceBytes = preloadedBytes ?? (await driveClient.downloadFileBytes(trimmedId));
      if (plan.kind === 'office') {
        const envFolderId = Deno.env.get(`STORAGE_${keyUpper}_DRIVE_FOLDER_ID`);
        const rootFolderId =
          envFolderId && envFolderId.trim().length > 0
            ? envFolderId.trim()
            : storageNode.bucket_or_folder_id;
        cacheBytes = await driveClient.exportOfficeFileToPdfBytes(
          rootFolderId,
          `Preview_${submissionId.slice(0, 8)}_${Date.now()}`,
          plan.sourceMime,
          sourceBytes,
        );
      } else {
        cacheBytes = sourceBytes;
      }
    }

    if (cacheBytes.byteLength === 0 || cacheBytes.byteLength > MAX_CACHEABLE_BYTES) {
      await updateRow({
        preview_cache_path: null,
        preview_cache_mime: null,
        preview_cache_status: 'failed',
      }).catch(() => undefined);
      return { status: 'failed', cachePath: null, cacheMime: null };
    }

    const cachePath = buildPreviewCacheObjectPath({
      submissionId,
      fileSlot,
      fileSlotKey,
      submissionVersion,
      targetExt,
    });

    const { error: uploadErr } = await adminClient.storage
      .from(PREVIEW_CACHE_BUCKET)
      .upload(cachePath, cacheBytes, {
        contentType: targetMime,
        upsert: true,
        cacheControl: '3600',
      });

    if (uploadErr) {
      console.warn('[previewCache] storage upload failed:', uploadErr.message);
      await updateRow({
        preview_cache_path: null,
        preview_cache_mime: null,
        preview_cache_status: 'failed',
      }).catch(() => undefined);
      return { status: 'failed', cachePath: null, cacheMime: targetMime, bytes: cacheBytes };
    }

    await updateRow({
      preview_cache_path: cachePath,
      preview_cache_mime: targetMime,
      preview_cache_status: 'ready',
      preview_drive_modified_at: resolvedModifiedTime,
    });

    return {
      status: 'ready',
      cachePath,
      cacheMime: targetMime,
      modifiedTime: resolvedModifiedTime,
      bytes: cacheBytes,
    };
  } catch (err) {
    console.warn(
      '[previewCache] warm error:',
      err instanceof Error ? err.message : String(err),
    );
    await updateRow({
      preview_cache_path: null,
      preview_cache_mime: null,
      preview_cache_status: 'failed',
    }).catch(() => undefined);
    return { status: 'failed', cachePath: null, cacheMime: null };
  }
}
