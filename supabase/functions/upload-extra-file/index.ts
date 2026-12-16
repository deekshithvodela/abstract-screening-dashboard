import { collectSiblingSubmissionNames } from '../_shared/archiveOldVersions.ts';
import { HttpError, requireAuthorisedProfile } from '../_shared/auth.ts';
import { errorResponse, getCorsHeaders, jsonResponse } from '../_shared/cors.ts';
import { syncDriveFolderPermissions } from '../_shared/drive/DriveFolderPermissions.ts';
import {
  extractAndValidateExtraUploads,
  uploadValidatedExtraFiles,
} from '../_shared/extraUploadSlots.ts';
import { sanitizeStorageSegment } from '../_shared/filename.ts';
import { warmSubmissionFilePreviewCache } from '../_shared/previewCache.ts';
import {
  createProviderForNode,
  recordUploadUsageAndThresholds,
  selectRoutableStorageNode,
} from '../_shared/storage/StorageService.ts';
import { StorageNodeRecord } from '../_shared/storage/StorageProvider.ts';

declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void } | undefined;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: getCorsHeaders(req) });
  }

  let usedNode: StorageNodeRecord | null = null;
  const uploadedExtraObjectIds: string[] = [];

  try {
    const { adminClient, profile } = await requireAuthorisedProfile(req);
    const formData = await req.formData();
    const submissionId = String(formData.get('submission_id') ?? '').trim();

    if (!submissionId) {
      throw new HttpError('submission_id is required', 400, 'INVALID_INPUT');
    }

    const { data: sub, error: subErr } = await adminClient
      .from('submissions')
      .select('id, event_id, participant_id, submission_round, title, blind_code, status, submission_version')
      .eq('id', submissionId)
      .maybeSingle();

    if (subErr || !sub) {
      throw new HttpError('Submission not found', 404, 'SUBMISSION_NOT_FOUND');
    }
    if (sub.participant_id !== profile.id) {
      throw new HttpError('You can only upload additional files to your own submission', 403, 'FORBIDDEN');
    }
    if (!['final', 'under_evaluation', 'evaluation_completed'].includes(sub.status)) {
      throw new HttpError(
        `Additional uploads can only be added to submitted entries (current status: ${sub.status}).`,
        409,
        'INVALID_SUBMISSION_STATUS',
      );
    }

    const { data: event, error: evErr } = await adminClient
      .from('events')
      .select('*')
      .eq('id', sub.event_id)
      .maybeSingle();

    if (evErr || !event) {
      throw new HttpError('Event not found', 404, 'EVENT_NOT_FOUND');
    }
    if (event.status !== 'active') {
      throw new HttpError(`Event is not accepting uploads (status: ${event.status})`, 400, 'EVENT_INACTIVE');
    }

    const deadlineStr =
      sub.submission_round === 'finals' ? event.finals_deadline : event.submission_deadline;
    if (deadlineStr && Date.now() > new Date(deadlineStr).getTime()) {
      throw new HttpError('Submission deadline has passed', 403, 'DEADLINE_PASSED');
    }

    const validatedExtraItems = await extractAndValidateExtraUploads(formData, event, {
      enforceRequired: false,
      submissionRound: sub.submission_round as 'prelims' | 'finals',
    });
    if (validatedExtraItems.length === 0) {
      throw new HttpError('Please choose at least one additional file to upload.', 400, 'FILE_REQUIRED');
    }

    // Ensure none of the targeted extra upload slots have already been submitted (preserving read-only lock)
    const { data: existingFiles, error: exErr } = await adminClient
      .from('submission_files')
      .select('file_slot_key, slot_heading')
      .eq('submission_id', sub.id)
      .eq('file_slot', 'extra')
      .eq('is_current', true);

    if (exErr) {
      throw new HttpError('Failed checking existing submission files', 500, 'DB_ERROR');
    }

    const existingSlotKeys = new Set(
      (existingFiles ?? []).map((r: { file_slot_key: string }) => String(r.file_slot_key)),
    );
    for (const item of validatedExtraItems) {
      if (existingSlotKeys.has(item.slot.id)) {
        throw new HttpError(
          `"${item.slot.heading}" has already been uploaded and is permanently locked.`,
          409,
          'SLOT_ALREADY_UPLOADED',
        );
      }
    }

    const extraTotalIncomingBytes = validatedExtraItems.reduce(
      (sum, item) => sum + item.bytes.length,
      0,
    );
    const { node, provider, thresholds } = await selectRoutableStorageNode(
      adminClient,
      extraTotalIncomingBytes,
    );
    usedNode = node;

    const existingTitles = await collectSiblingSubmissionNames(
      adminClient,
      sub.event_id,
      sub.submission_round,
      sub.id,
    );
    const eventFolderName = sanitizeStorageSegment(event.name, event.slug);

    const uploadedResults = await uploadValidatedExtraFiles({
      provider,
      eventSlug: event.slug,
      eventFolderName,
      submissionRound: sub.submission_round,
      abstractTitle: sub.title,
      delegateName: profile.full_name,
      college: profile.college,
      nextVersion: Number(sub.submission_version || 1),
      blindCode: sub.blind_code || sub.id.slice(0, 5).toUpperCase(),
      existingTitles,
      items: validatedExtraItems,
      onUploadedObjectId: (objId) => uploadedExtraObjectIds.push(objId),
    });

    const insertRows = uploadedResults.map(({ item, uploaded }) => ({
      submission_id: sub.id,
      storage_node_id: node.id,
      file_slot: 'extra',
      file_slot_key: item.slot.id,
      slot_heading: item.slot.heading,
      submission_version: Number(sub.submission_version || 1),
      bucket_or_folder_id: uploaded.bucketOrFolderId,
      object_path_or_file_id: uploaded.objectPathOrFileId,
      drive_preview_url: uploaded.previewUrl,
      original_filename: item.file.name,
      mime_type: item.validated.mimeType,
      file_size_bytes: uploaded.sizeBytes,
      sha256_checksum: item.validated.sha256,
      structured_content: null,
      extracted_media: null,
      structured_status: 'not_applicable',
      structured_error: null,
      extraction_version: 1,
      is_current: true,
    }));

    const { error: insErr } = await adminClient.from('submission_files').insert(insertRows);
    if (insErr) {
      throw new Error(`Failed saving additional file metadata: ${insErr.message}`);
    }

    const totalUploadedBytes = uploadedResults.reduce((sum, res) => sum + res.uploaded.sizeBytes, 0);
    await recordUploadUsageAndThresholds(
      adminClient,
      node,
      sub.id,
      totalUploadedBytes,
      thresholds,
    );

    if (node.provider_type === 'google_drive') {
      const folderIds = Array.from(
        new Set(uploadedResults.map((r) => r.uploaded.bucketOrFolderId).filter(Boolean)),
      );
      for (const fId of folderIds) {
        await syncDriveFolderPermissions(adminClient, {
          nodeId: node.id,
          eventId: sub.event_id,
          folderId: fId,
        }).catch((syncErr) =>
          console.warn('[upload-extra-file] folder permission sync warning:', syncErr),
        );
      }
    }

    await adminClient.from('audit_logs').insert({
      actor_profile_id: profile.id,
      action: 'upload_late_extra_file',
      entity_type: 'submission',
      entity_id: sub.id,
      event_id: sub.event_id,
      metadata: {
        submission_round: sub.submission_round,
        blind_code: sub.blind_code,
        storage_node: node.node_key,
        file_size_bytes: totalUploadedBytes,
        uploaded_headings: uploadedResults.map((r) => r.item.slot.heading),
      },
    });

    const warmTask = Promise.all(
      uploadedResults.map(({ item, uploaded }) =>
        warmSubmissionFilePreviewCache({
          adminClient,
          submissionId: sub.id,
          fileSlot: 'extra',
          fileSlotKey: item.slot.id,
          submissionVersion: Number(sub.submission_version || 1),
          driveFileId: uploaded.objectPathOrFileId,
          originalFilename: item.file.name,
          storageNode: node,
          preloadedBytes: item.bytes,
        }),
      ),
    ).catch((warmErr) =>
      console.warn('[upload-extra-file] preview cache warmup warning:', warmErr),
    );
    if (typeof EdgeRuntime !== 'undefined') {
      EdgeRuntime.waitUntil(warmTask);
    }

    return jsonResponse(
      {
        success: true,
        uploaded_count: uploadedResults.length,
        uploaded_headings: uploadedResults.map((r) => r.item.slot.heading),
      },
      200,
      req,
    );
  } catch (err) {
    if (usedNode && uploadedExtraObjectIds.length > 0) {
      const provider = createProviderForNode(usedNode);
      await Promise.all(
        uploadedExtraObjectIds.map((exId) => provider.deleteObject(exId).catch(() => undefined)),
      );
    }
    if (err instanceof HttpError) {
      return errorResponse(err.message, err.status, err.code, req);
    }
    console.error('[upload-extra-file] internal error:', err);
    return errorResponse('Additional upload failed. Please retry shortly.', 500, 'UPLOAD_FAILED', req);
  }
});

