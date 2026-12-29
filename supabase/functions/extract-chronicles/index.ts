import { SupabaseClient } from 'npm:@supabase/supabase-js@2.49.1';
import { HttpError, requireAuthorisedProfile } from '../_shared/auth.ts';
import { errorResponse, getCorsHeaders, jsonResponse } from '../_shared/cors.ts';
import { extractDocxStructuredContent } from '../_shared/docxExtractor.ts';
import { GoogleDriveClient } from '../_shared/drive/GoogleDriveClient.ts';
import { isSensitiveComplianceSlot, resolveServerExtraUploadSlots } from '../_shared/extraSlotConfig.ts';
import {
  GOOGLE_WORKSPACE_DOC_MIMES,
  IMAGE_MIME_BY_EXT,
  isDriveCacheStale,
  OFFICE_MIME_BY_EXT,
  PREVIEW_CACHE_BUCKET,
  warmSubmissionFilePreviewCache,
} from '../_shared/previewCache.ts';
import { sanitizeStorageSegment } from '../_shared/filename.ts';

declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void } | undefined;
import { createProviderForNode } from '../_shared/storage/StorageService.ts';
import { StorageNodeRecord } from '../_shared/storage/StorageProvider.ts';

const DRIVE_OBJECT_ID_REGEX = /^[a-zA-Z0-9_-]{5,128}$/;
const MAX_BACKFILL_BATCH = 20;
const CURRENT_EXTRACTION_VERSION = 2;

function getFileExtensionLower(name: string): string {
  const lower = name.toLowerCase().trim();
  const dot = lower.lastIndexOf('.');
  return dot >= 0 ? lower.slice(dot) : '';
}

interface SubmissionFileWithContext {
  id: string;
  submission_id: string;
  submission_version: number;
  object_path_or_file_id: string;
  original_filename: string;
  structured_status: string;
  structured_content: unknown;
  extraction_version?: number;
  preview_drive_modified_at?: string | null;
  submissions: {
    id: string;
    event_id: string;
    submission_round: string;
    title: string | null;
    blind_code: string;
    status: string;
    events: {
      id: string;
      name: string;
      slug: string;
    };
  };
  storage_nodes: StorageNodeRecord;
}

async function extractSingleFileRecord(
  adminClient: SupabaseClient,
  fileRow: SubmissionFileWithContext,
  force: boolean,
): Promise<{ alreadyReady?: boolean; structured_content?: unknown }> {
  const event = fileRow.submissions.events;
  const node = fileRow.storage_nodes;
  const provider = createProviderForNode(node);

  const keyUpper = node.node_key.toUpperCase();
  const refreshToken = Deno.env.get(`STORAGE_${keyUpper}_DRIVE_REFRESH_TOKEN`);
  if (!refreshToken) throw new Error(`Missing Drive refresh token for ${node.node_key}`);

  const trimmedFileId = String(fileRow.object_path_or_file_id ?? '').trim();
  if (!DRIVE_OBJECT_ID_REGEX.test(trimmedFileId)) {
    throw new HttpError('Invalid stored Drive file identifier', 400, 'INVALID_FILE_ID');
  }

  const driveClient = new GoogleDriveClient(refreshToken);
  const liveMeta = await driveClient.findFileMetadata(trimmedFileId).catch(() => null);
  const driveModifiedChanged = isDriveCacheStale(
    fileRow.preview_drive_modified_at,
    liveMeta?.modifiedTime,
  );
  const currentVersion = Number(fileRow.extraction_version ?? 1);
  if (
    !force &&
    !driveModifiedChanged &&
    fileRow.structured_status === 'ready' &&
    fileRow.structured_content &&
    currentVersion >= CURRENT_EXTRACTION_VERSION
  ) {
    return { alreadyReady: true, structured_content: fileRow.structured_content };
  }

  const lowerName = fileRow.original_filename.toLowerCase().trim();
  const driveMime = String(liveMeta?.mimeType ?? '').toLowerCase();
  const isGoogleDoc = driveMime === 'application/vnd.google-apps.document';
  if (!lowerName.endsWith('.doc') && !lowerName.endsWith('.docx') && !isGoogleDoc) {
    await adminClient
      .from('submission_files')
      .update({
        structured_status: 'not_applicable',
        structured_error: null,
      })
      .eq('id', fileRow.id);
    return { alreadyReady: true, structured_content: [] };
  }

  let docxBytes: Uint8Array;
  if (isGoogleDoc) {
    docxBytes = await driveClient.exportFileBytes(
      trimmedFileId,
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
  } else {
    const accessToken = await driveClient.getAccessToken();
    const dlResp = await fetch(
      `https://www.googleapis.com/drive/v3/files/${trimmedFileId}?alt=media`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (!dlResp.ok) {
      throw new Error(`Failed downloading original document (${dlResp.status})`);
    }
    docxBytes = new Uint8Array(await dlResp.arrayBuffer());
  }

  if (lowerName.endsWith('.doc') && !isGoogleDoc) {
    if (!provider.convertLegacyDocToDocx) {
      throw new Error('Legacy .doc conversion unsupported on this storage provider');
    }
    docxBytes = await provider.convertLegacyDocToDocx(
      docxBytes,
      `${fileRow.submissions.blind_code}_${fileRow.submission_id}`,
    );
  }

  const extracted = await extractDocxStructuredContent(docxBytes);
  const mediaAssets: Array<{
    index: number;
    driveFileId: string;
    viewUrl: string;
    filename: string;
    mimeType: string;
    width: number | null;
    height: number | null;
  }> = [];
  const mediaMap = new Map<string, { fileId: string; viewUrl: string }>();

  if (extracted.images.length > 0 && provider.uploadSupportingAsset) {
    const eventFolderName = sanitizeStorageSegment(event.name, event.slug);
    const assetFolderName = `${sanitizeStorageSegment(fileRow.submissions.title ?? '', fileRow.submissions.blind_code)} (${fileRow.submissions.blind_code})_v${fileRow.submission_version}`;
    const preparedFolderId = provider.prepareAssetFolder
      ? await provider.prepareAssetFolder({
          eventSlug: event.slug,
          eventFolderName,
          submissionRound: fileRow.submissions.submission_round,
          assetFolderName,
        })
      : undefined;

    for (let i = 0; i < extracted.images.length; i += 3) {
      const batch = extracted.images.slice(i, i + 3);
      const batchResults = await Promise.all(
        batch.map(async (img) => {
          const res = await provider.uploadSupportingAsset!({
            eventSlug: event.slug,
            eventFolderName,
            submissionRound: fileRow.submissions.submission_round,
            assetFolderName,
            preparedFolderId,
            filename: `${String(img.index + 1).padStart(2, '0')}_${img.filename}`,
            mimeType: img.mimeType,
            bytes: img.bytes,
          });
          return { img, res };
        }),
      );
      for (const { img, res } of batchResults) {
        mediaMap.set(img.filename, res);
        mediaAssets.push({
          index: img.index,
          driveFileId: res.fileId,
          viewUrl: res.viewUrl,
          filename: img.filename,
          mimeType: img.mimeType,
          width: img.width,
          height: img.height,
        });
      }
    }
  }

  const structuredContent = extracted.blocks.map((blk) => {
    if (blk.type === 'image') {
      const asset = mediaMap.get(blk.filename);
      return { ...blk, driveFileId: asset?.fileId ?? null, viewUrl: asset?.viewUrl ?? null };
    }
    return blk;
  });

  await adminClient
    .from('submission_files')
    .update({
      structured_content: structuredContent,
      extracted_media: mediaAssets,
      structured_status: 'ready',
      structured_error: null,
      extraction_version: CURRENT_EXTRACTION_VERSION,
      ...(liveMeta?.modifiedTime ? { preview_drive_modified_at: liveMeta.modifiedTime } : {}),
    })
    .eq('id', fileRow.id);

  return { structured_content: structuredContent };
}

async function streamSubmissionFileBinary(params: {
  req: Request;
  driveClient: GoogleDriveClient;
  node: StorageNodeRecord;
  driveFileId: string;
  originalFilename: string;
  tempBaseName: string;
  knownDriveMimeType?: string | null;
}): Promise<Response> {
  const { req, driveClient, node, driveFileId, originalFilename, tempBaseName, knownDriveMimeType } =
    params;
  const trimmedId = String(driveFileId ?? '').trim();
  if (!DRIVE_OBJECT_ID_REGEX.test(trimmedId)) {
    throw new HttpError('Invalid stored Drive file identifier', 400, 'INVALID_FILE_ID');
  }

  const baseHeaders = {
    ...getCorsHeaders(req),
    'Cache-Control': 'private, no-cache, must-revalidate',
  };

  const resolvedDriveMime = String(
    knownDriveMimeType ?? (await driveClient.findFileMetadata(trimmedId).catch(() => null))?.mimeType ?? '',
  ).toLowerCase();

  if (GOOGLE_WORKSPACE_DOC_MIMES.has(resolvedDriveMime)) {
    const pdfBytes = await driveClient.exportFileBytes(trimmedId, 'application/pdf');
    return new Response(new Uint8Array(pdfBytes), {
      status: 200,
      headers: {
        ...baseHeaders,
        'Content-Type': 'application/pdf',
      },
    });
  }

  const rawBytes = await driveClient.downloadFileBytes(trimmedId);
  const ext = getFileExtensionLower(originalFilename);

  if (ext === '.pdf' || resolvedDriveMime === 'application/pdf') {
    return new Response(new Uint8Array(rawBytes), {
      status: 200,
      headers: {
        ...baseHeaders,
        'Content-Type': 'application/pdf',
      },
    });
  }

  const imgMime = IMAGE_MIME_BY_EXT[ext];
  if (imgMime) {
    return new Response(new Uint8Array(rawBytes), {
      status: 200,
      headers: {
        ...baseHeaders,
        'Content-Type': imgMime,
      },
    });
  }

  if (ext === '.txt') {
    return new Response(new Uint8Array(rawBytes), {
      status: 200,
      headers: {
        ...baseHeaders,
        'Content-Type': 'text/plain; charset=utf-8',
      },
    });
  }

  const officeMime = OFFICE_MIME_BY_EXT[ext];
  if (officeMime) {
    const keyUpper = node.node_key.toUpperCase();
    const envFolderId = Deno.env.get(`STORAGE_${keyUpper}_DRIVE_FOLDER_ID`);
    const rootFolderId =
      envFolderId && envFolderId.trim().length > 0 ? envFolderId.trim() : node.bucket_or_folder_id;
    const pdfBytes = await driveClient.exportOfficeFileToPdfBytes(
      rootFolderId,
      tempBaseName,
      officeMime,
      rawBytes,
    );
    return new Response(new Uint8Array(pdfBytes), {
      status: 200,
      headers: {
        ...baseHeaders,
        'Content-Type': 'application/pdf',
      },
    });
  }

  throw new HttpError(
    `Unsupported file format (${ext || 'unknown'}) for native rendering`,
    400,
    'UNSUPPORTED_FORMAT',
  );
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: getCorsHeaders(req) });
  }

  try {
    const { adminClient, profile } = await requireAuthorisedProfile(req);

    const body = (await req.json()) as {
      action?: 'extract' | 'fetch_chronicles_media' | 'fetch_screening_file' | 'warm_screening_previews';
      submission_id?: string;
      event_id?: string;
      asset_file_id?: string;
      slot_key?: string;
      force?: boolean;
      force_refresh?: boolean;
    };
    const action = body.action ?? 'extract';
    const submissionId = (body.submission_id ?? '').trim();
    const eventId = (body.event_id ?? '').trim();
    const assetFileId = (body.asset_file_id ?? '').trim();
    const slotKey = (body.slot_key ?? 'primary').trim() || 'primary';
    const force = Boolean(body.force);
    const forceRefresh = Boolean(body.force_refresh);

    if (
      action !== 'fetch_screening_file' &&
      action !== 'warm_screening_previews' &&
      !profile.is_platform_admin &&
      !profile.is_chronicles_team
    ) {
      throw new HttpError(
        'Forbidden: Administrator or Kakatiya Chronicles Team access required',
        403,
        'FORBIDDEN',
      );
    }

    if (action === 'warm_screening_previews') {
      if (!eventId) {
        throw new HttpError('event_id is required', 400, 'INVALID_INPUT');
      }
      if (!profile.is_platform_admin && !profile.is_chronicles_team) {
        const { data: roleRows } = await adminClient
          .from('event_roles')
          .select('id, role')
          .eq('event_id', eventId)
          .eq('profile_id', profile.id)
          .in('role', ['team_head', 'judge'])
          .eq('is_active', true);
        if (!roleRows || roleRows.length === 0) {
          throw new HttpError('Forbidden: Admin, Team Head, Judge, or Chronicles access required', 403, 'FORBIDDEN');
        }
      }

      const batchLimit = 12;
      const { data: pendingRows, error: pendErr } = await adminClient
        .from('submission_files')
        .select('id, submission_id, file_slot, file_slot_key, submission_version, object_path_or_file_id, original_filename, preview_cache_status, submissions!inner(event_id, status), storage_nodes!inner(node_key, bucket_or_folder_id, provider_type)')
        .eq('is_current', true)
        .eq('submissions.event_id', eventId)
        .neq('submissions.status', 'uploading')
        .neq('preview_cache_status', 'ready')
        .neq('preview_cache_status', 'not_applicable')
        .limit(batchLimit + 1);

      if (pendErr) {
        throw new HttpError(`Failed querying uncached submission files: ${pendErr.message}`, 500, 'DB_ERROR');
      }

      const allPending = (pendingRows ?? []) as Array<{
        id: string;
        submission_id: string;
        file_slot: 'primary' | 'extra';
        file_slot_key: string | null;
        submission_version: number;
        object_path_or_file_id: string;
        original_filename: string;
        storage_nodes: StorageNodeRecord;
      }>;

      const hasMore = allPending.length > batchLimit;
      const batch = allPending.slice(0, batchLimit);

      let warmedCount = 0;
      for (let i = 0; i < batch.length; i += 3) {
        const chunk = batch.slice(i, i + 3);
        const results = await Promise.all(
          chunk.map((row) =>
            warmSubmissionFilePreviewCache({
              adminClient,
              submissionId: row.submission_id,
              submissionFileId: row.id,
              fileSlot: row.file_slot,
              fileSlotKey: row.file_slot_key,
              submissionVersion: row.submission_version,
              driveFileId: row.object_path_or_file_id,
              originalFilename: row.original_filename,
              storageNode: row.storage_nodes,
            }).catch(() => ({ status: 'failed' as const })),
          ),
        );
        for (const res of results) {
          if (res.status === 'ready') warmedCount += 1;
        }
      }

      return jsonResponse(
        {
          success: true,
          processedCount: batch.length,
          warmedCount,
          remainingCount: hasMore ? 1 : 0,
        },
        200,
        req,
      );
    }

    if (action === 'fetch_screening_file') {
      if (!submissionId) {
        throw new HttpError('submission_id is required', 400, 'INVALID_INPUT');
      }
      if (forceRefresh && !profile.is_platform_admin) {
        throw new HttpError(
          'Forbidden: Only administrators can force refresh files from Drive.',
          403,
          'FORBIDDEN',
        );
      }

      const buildFileQuery = () =>
        adminClient
          .from('submission_files')
          .select('*, submissions!inner(*, events!inner(*)), storage_nodes!inner(*)')
          .eq('submission_id', submissionId)
          .eq('is_current', true);

      let matchedRows: unknown[] | null = null;
      let fileErr: { message: string } | null = null;

      if (slotKey === 'primary') {
        const res = await buildFileQuery().eq('file_slot', 'primary').limit(1);
        matchedRows = res.data;
        fileErr = res.error;
      } else {
        const exactRes = await buildFileQuery()
          .eq('file_slot', 'extra')
          .eq('file_slot_key', slotKey)
          .limit(1);
        matchedRows = exactRes.data;
        fileErr = exactRes.error;

        if (!fileErr && (!matchedRows || matchedRows.length === 0) && slotKey === 'slot-1') {
          const fallbackRes = await buildFileQuery().eq('file_slot', 'extra').limit(1);
          matchedRows = fallbackRes.data;
          fileErr = fallbackRes.error;
        }
      }

      const fileRow = Array.isArray(matchedRows) ? matchedRows[0] : null;
      if (fileErr || !fileRow) {
        throw new HttpError('Submission file not found', 404, 'NOT_FOUND');
      }

      const rec = fileRow as unknown as SubmissionFileWithContext & {
        file_slot: 'primary' | 'extra';
        file_slot_key?: string | null;
        slot_heading?: string | null;
        preview_cache_path?: string | null;
        preview_cache_mime?: string | null;
        preview_drive_modified_at?: string | null;
        submissions: SubmissionFileWithContext['submissions'] & {
          participant_id: string;
          external_source?: string | null;
          events: Record<string, unknown> &
            SubmissionFileWithContext['submissions']['events'] & {
              expose_in_chronicles?: boolean;
            };
        };
      };

      let hasTeamHead = Boolean(profile.is_platform_admin);
      let hasJudge = false;
      let hasChroniclesAccess = false;

      if (!profile.is_platform_admin) {
        const { data: rolesData, error: rolesErr } = await adminClient
          .from('event_roles')
          .select('role')
          .eq('event_id', rec.submissions.event_id)
          .eq('profile_id', profile.id)
          .eq('is_active', true);

        if (rolesErr) {
          throw new HttpError('Unable to verify event role access', 500, 'DB_ERROR');
        }

        const roles = new Set((rolesData ?? []).map((r: { role: string }) => r.role));
        hasTeamHead = roles.has('team_head');
        hasJudge = roles.has('judge');

        if (!hasTeamHead && !hasJudge && profile.is_chronicles_team && rec.file_slot === 'primary') {
          if (rec.submissions.events.expose_in_chronicles) {
            const { data: finalistReg } = await adminClient
              .from('event_registrations')
              .select('is_finalist')
              .eq('event_id', rec.submissions.event_id)
              .eq('profile_id', rec.submissions.participant_id)
              .eq('status', 'active')
              .maybeSingle();
            hasChroniclesAccess = Boolean(finalistReg?.is_finalist);
          }
        }

        if (!hasTeamHead && !hasJudge && !hasChroniclesAccess) {
          throw new HttpError('Forbidden: Judge, Team Head, or Chronicles access required', 403, 'FORBIDDEN');
        }
      }

      if (!hasTeamHead && hasJudge) {
        if (!['final', 'under_evaluation', 'evaluation_completed'].includes(rec.submissions.status)) {
          throw new HttpError('Submission is not open for judging', 403, 'FORBIDDEN');
        }

        const { data: anyAssignments } = await adminClient
          .from('judge_assignments')
          .select('id, judge_profile_id, submission_id')
          .eq('event_id', rec.submissions.event_id);

        if (anyAssignments && anyAssignments.length > 0) {
          const assigned = anyAssignments.some(
            (ja: { judge_profile_id: string; submission_id: string | null }) =>
              ja.judge_profile_id === profile.id &&
              (ja.submission_id === null || ja.submission_id === rec.submission_id),
          );
          if (!assigned) {
            throw new HttpError('Submission is not assigned to this judge', 403, 'FORBIDDEN');
          }
        }

        if (rec.file_slot === 'extra') {
          const evObj = rec.submissions.events;
          const configuredSlots = resolveServerExtraUploadSlots({
            ...evObj,
            extra_upload_enabled: false,
          });
          let allowedExtra = false;
          if (configuredSlots.length > 0) {
            const matchedCfg =
              configuredSlots.find((s) => s.id === rec.file_slot_key) ??
              (rec.slot_heading
                ? configuredSlots.find(
                    (s) => s.heading.trim().toLowerCase() === rec.slot_heading!.trim().toLowerCase(),
                  )
                : undefined);
            allowedExtra = matchedCfg
              ? matchedCfg.judges_can_view
              : Boolean(rec.submissions.external_source) &&
                !isSensitiveComplianceSlot(`${rec.file_slot_key ?? ''} ${rec.slot_heading ?? ''}`);
          } else {
            allowedExtra =
              Boolean(evObj.extra_upload_enabled) ||
              (Boolean(rec.submissions.external_source) &&
                !isSensitiveComplianceSlot(`${rec.file_slot_key ?? ''} ${rec.slot_heading ?? ''}`));
          }
          if (!allowedExtra) {
            throw new HttpError('Additional file is restricted from Judge view', 403, 'FORBIDDEN');
          }
        }
      }

      // Fast-path: serve ready preview cache directly from Supabase Storage without waiting on
      // Google Drive OAuth or metadata checks unless an Admin explicitly requested Refresh.
      if (!forceRefresh && rec.preview_cache_status === 'ready' && rec.preview_cache_path) {
        const { data: cachedBlob, error: cacheDlErr } = await adminClient.storage
          .from(PREVIEW_CACHE_BUCKET)
          .download(rec.preview_cache_path);
        if (!cacheDlErr && cachedBlob) {
          const buf = new Uint8Array(await cachedBlob.arrayBuffer());
          return new Response(buf, {
            status: 200,
            headers: {
              ...getCorsHeaders(req),
              'Content-Type': rec.preview_cache_mime || 'application/pdf',
              'Cache-Control': 'private, no-cache, must-revalidate',
            },
          });
        }
      }

      const node = rec.storage_nodes;
      const keyUpper = node.node_key.toUpperCase();
      const refreshToken = Deno.env.get(`STORAGE_${keyUpper}_DRIVE_REFRESH_TOKEN`);
      if (!refreshToken) {
        throw new Error(`Missing Drive refresh token for ${node.node_key}`);
      }
      const driveClient = new GoogleDriveClient(refreshToken);
      const liveMeta = await driveClient
        .findFileMetadata(rec.object_path_or_file_id.trim())
        .catch(() => null);
      const cacheStale =
        forceRefresh || isDriveCacheStale(rec.preview_drive_modified_at, liveMeta?.modifiedTime);

      // Re-check cached preview when Drive modifiedTime still matches (e.g. pending/stale flag recovery)
      if (!cacheStale && rec.preview_cache_path) {
        const { data: cachedBlob, error: cacheDlErr } = await adminClient.storage
          .from(PREVIEW_CACHE_BUCKET)
          .download(rec.preview_cache_path);
        if (!cacheDlErr && cachedBlob) {
          const buf = new Uint8Array(await cachedBlob.arrayBuffer());
          return new Response(buf, {
            status: 200,
            headers: {
              ...getCorsHeaders(req),
              'Content-Type': rec.preview_cache_mime || 'application/pdf',
              'Cache-Control': 'private, no-cache, must-revalidate',
            },
          });
        }
      }

      const warmRes = await warmSubmissionFilePreviewCache({
        adminClient,
        submissionId: rec.submission_id,
        submissionFileId: rec.id,
        fileSlot: rec.file_slot,
        fileSlotKey: rec.file_slot_key,
        submissionVersion: rec.submission_version,
        driveFileId: rec.object_path_or_file_id,
        originalFilename: rec.original_filename,
        storageNode: node,
        knownModifiedTime: liveMeta?.modifiedTime ?? null,
        knownDriveMimeType: liveMeta?.mimeType ?? null,
      });

      if (cacheStale && rec.file_slot === 'primary' && rec.structured_status === 'ready') {
        await adminClient
          .from('submission_files')
          .update({ structured_status: 'pending' })
          .eq('id', rec.id)
          .catch(() => undefined);
      }

      if (warmRes.bytes && warmRes.cacheMime) {
        return new Response(new Uint8Array(warmRes.bytes), {
          status: 200,
          headers: {
            ...getCorsHeaders(req),
            'Content-Type': warmRes.cacheMime,
            'Cache-Control': 'private, no-cache, must-revalidate',
          },
        });
      }

      return await streamSubmissionFileBinary({
        req,
        driveClient,
        node,
        driveFileId: rec.object_path_or_file_id,
        originalFilename: rec.original_filename,
        tempBaseName: `Submission_${rec.submissions.blind_code}_${rec.submission_id.slice(0, 8)}`,
        knownDriveMimeType: liveMeta?.mimeType ?? null,
      });
    }

    if (action === 'fetch_chronicles_media') {
      if (!submissionId) {
        throw new HttpError('submission_id is required', 400, 'INVALID_INPUT');
      }
      const { data: fileRow, error: fileErr } = await adminClient
        .from('submission_files')
        .select('*, submissions!inner(*, events!inner(*)), storage_nodes!inner(*)')
        .eq('submission_id', submissionId)
        .eq('file_slot', 'primary')
        .eq('is_current', true)
        .maybeSingle();

      if (fileErr || !fileRow) {
        throw new HttpError('Submission file not found', 404, 'NOT_FOUND');
      }

      const rec = fileRow as unknown as SubmissionFileWithContext & {
        extracted_media?: Array<{ driveFileId?: string; mimeType?: string }> | null;
        structured_content?: Array<{ type?: string; driveFileId?: string; mimeType?: string }> | null;
        submissions: SubmissionFileWithContext['submissions'] & {
          participant_id: string;
          events: SubmissionFileWithContext['submissions']['events'] & {
            expose_in_chronicles?: boolean;
          };
        };
      };

      if (!rec.submissions.events.expose_in_chronicles) {
        throw new HttpError(
          'Kakatiya Chronicles access is not enabled for this event',
          403,
          'CHRONICLES_DISABLED',
        );
      }

      const { data: reg } = await adminClient
        .from('event_registrations')
        .select('is_finalist')
        .eq('event_id', rec.submissions.event_id)
        .eq('profile_id', rec.submissions.participant_id)
        .eq('status', 'active')
        .maybeSingle();

      if (!reg?.is_finalist) {
        throw new HttpError(
          'Only shortlisted finalist submissions are accessible in Kakatiya Chronicles',
          403,
          'NOT_FINALIST',
        );
      }

      const node = rec.storage_nodes;
      const keyUpper = node.node_key.toUpperCase();
      const refreshToken = Deno.env.get(`STORAGE_${keyUpper}_DRIVE_REFRESH_TOKEN`);
      if (!refreshToken) {
        throw new Error(`Missing Drive refresh token for ${node.node_key}`);
      }
      const driveClient = new GoogleDriveClient(refreshToken);

      if (assetFileId) {
        if (!DRIVE_OBJECT_ID_REGEX.test(assetFileId)) {
          throw new HttpError('Invalid Drive asset identifier', 400, 'INVALID_FILE_ID');
        }
        const mediaList = Array.isArray(rec.extracted_media) ? rec.extracted_media : [];
        const contentBlocks = Array.isArray(rec.structured_content) ? rec.structured_content : [];
        const matchedAsset =
          mediaList.find((m) => m?.driveFileId === assetFileId) ??
          contentBlocks.find((b) => b?.type === 'image' && b?.driveFileId === assetFileId);
        if (!matchedAsset && assetFileId !== rec.object_path_or_file_id.trim()) {
          throw new HttpError('Asset does not belong to this submission', 403, 'FORBIDDEN');
        }
        const assetBytes = await driveClient.downloadFileBytes(assetFileId);
        return new Response(new Uint8Array(assetBytes), {
          status: 200,
          headers: {
            ...getCorsHeaders(req),
            'Content-Type': matchedAsset?.mimeType || 'image/png',
            'Cache-Control': 'private, no-cache, must-revalidate',
          },
        });
      }

      return await streamSubmissionFileBinary({
        req,
        driveClient,
        node,
        driveFileId: rec.object_path_or_file_id,
        originalFilename: rec.original_filename,
        tempBaseName: `${rec.submissions.blind_code}_${rec.submission_id}`,
      });
    }

    if (!submissionId && !eventId) {
      throw new HttpError('submission_id or event_id is required', 400, 'INVALID_INPUT');
    }

    if (submissionId) {
      const { data: fileRow, error: fileErr } = await adminClient
        .from('submission_files')
        .select('*, submissions!inner(*, events!inner(*)), storage_nodes!inner(*)')
        .eq('submission_id', submissionId)
        .eq('file_slot', 'primary')
        .eq('is_current', true)
        .maybeSingle();

      if (fileErr || !fileRow) {
        throw new HttpError('Submission file not found', 404, 'NOT_FOUND');
      }

      const res = await extractSingleFileRecord(
        adminClient,
        fileRow as unknown as SubmissionFileWithContext,
        force,
      );
      return jsonResponse({ success: true, ...res }, 200, req);
    }

    // Event-level batch backfill (when Chronicles or structured_copy is turned on for an event)
    const { data: candidateRows, error: listErr } = await adminClient
      .from('submission_files')
      .select('*, submissions!inner(*, events!inner(*)), storage_nodes!inner(*)')
      .eq('file_slot', 'primary')
      .eq('is_current', true)
      .eq('submissions.event_id', eventId)
      .neq('submissions.status', 'uploading')
      .order('uploaded_at', { ascending: false });

    if (listErr) {
      throw new HttpError(`Failed querying submissions for extraction: ${listErr.message}`, 500, 'DB_ERROR');
    }

    const allCandidates = ((candidateRows ?? []) as unknown as SubmissionFileWithContext[]).filter(
      (row) => {
        if (force) return true;
        if (row.structured_status !== 'ready' || !row.structured_content) return true;
        return Number(row.extraction_version ?? 1) < CURRENT_EXTRACTION_VERSION;
      },
    );
    const batch = allCandidates.slice(0, MAX_BACKFILL_BATCH);
    let extractedCount = 0;
    let failedCount = 0;
    const errors: string[] = [];

    for (const row of batch) {
      try {
        const res = await extractSingleFileRecord(adminClient, row, force);
        if (!res.alreadyReady) extractedCount++;
      } catch (err) {
        failedCount++;
        const msg = err instanceof Error ? err.message : 'Extraction failed';
        errors.push(`${row.submissions.blind_code}: ${msg}`);
        await adminClient
          .from('submission_files')
          .update({ structured_status: 'failed', structured_error: msg })
          .eq('id', row.id);
      }
    }

    return jsonResponse(
      {
        success: true,
        processedCount: batch.length,
        extractedCount,
        failedCount,
        remainingCount: Math.max(allCandidates.length - batch.length, 0),
        errors,
      },
      200,
      req,
    );
  } catch (err) {
    if (err instanceof HttpError) {
      return errorResponse(err.message, err.status, err.code, req);
    }
    return errorResponse(
      err instanceof Error ? err.message : 'Chronicles extraction failed',
      500,
      'EXTRACTION_FAILED',
      req,
    );
  }
});
