import {
  archiveSupersededSubmissionFiles,
  collectSiblingSubmissionNames,
} from '../_shared/archiveOldVersions.ts';
import { HttpError, requireAuthorisedProfile } from '../_shared/auth.ts';
import { generateUniqueEventBlindCode } from '../_shared/blindCode.ts';
import { errorResponse, getCorsHeaders, jsonResponse } from '../_shared/cors.ts';
import { normalizeDepartment } from '../_shared/departments.ts';
import { syncDriveFolderPermissions } from '../_shared/drive/DriveFolderPermissions.ts';
import { extractDocxStructuredContent } from '../_shared/docxExtractor.ts';
import {
  extractAndValidateExtraUploads,
  uploadValidatedExtraFiles,
} from '../_shared/extraUploadSlots.ts';
import { validateDocumentBytes } from '../_shared/fileMagic.ts';
import { buildSubmissionFilename, sanitizeStorageSegment } from '../_shared/filename.ts';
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

  let rollbackAdminClient: Awaited<ReturnType<typeof requireAuthorisedProfile>>['adminClient'] | null = null;
  let reservedSubmissionId: string | null = null;
  let restoredReopenedId: string | null = null;
  let uploadedObjectId: string | null = null;
  const uploadedExtraObjectIds: string[] = [];
  let usedNode: StorageNodeRecord | null = null;
  const uploadedSupportingIds: string[] = [];

  try {
    const { adminClient, profile } = await requireAuthorisedProfile(req);
    rollbackAdminClient = adminClient;

    const formData = await req.formData();
    const eventId = String(formData.get('event_id') ?? '').trim();
    const submissionRound = String(formData.get('submission_round') ?? 'prelims').trim() as
      | 'prelims'
      | 'finals';
    const abstractTitle = String(formData.get('abstract_title') ?? '').trim();
    const rawDepartment = String(formData.get('department') ?? '').trim();
    const acknowledged = String(formData.get('acknowledged') ?? '') === 'true';
    const file = formData.get('file');

    if (!eventId || !['prelims', 'finals'].includes(submissionRound)) {
      throw new HttpError('Invalid event or submission round', 400, 'INVALID_INPUT');
    }
    if (!acknowledged) {
      throw new HttpError(
        'Final submission acknowledgement checkbox must be confirmed',
        400,
        'ACKNOWLEDGEMENT_REQUIRED',
      );
    }
    if (!(file instanceof File)) {
      throw new HttpError('Document file is required', 400, 'FILE_REQUIRED');
    }

    const { data: event, error: evErr } = await adminClient
      .from('events')
      .select('*')
      .eq('id', eventId)
      .maybeSingle();

    if (evErr || !event) {
      throw new HttpError('Event not found', 404, 'EVENT_NOT_FOUND');
    }
    if (event.status !== 'active') {
      throw new HttpError(`Event is not accepting submissions (status: ${event.status})`, 400, 'EVENT_INACTIVE');
    }
    if (event.requires_abstract_title && abstractTitle.length < 3) {
      throw new HttpError('Please provide an Abstract Title (at least 3 characters).', 400, 'TITLE_REQUIRED');
    }
    const canonicalDepartment = normalizeDepartment(rawDepartment);
    if (event.requires_department !== false && !canonicalDepartment) {
      throw new HttpError(
        'Please select a valid canonical medical department from the dropdown.',
        400,
        'DEPARTMENT_REQUIRED',
      );
    }
    if (rawDepartment && !canonicalDepartment) {
      throw new HttpError(
        'Unrecognized department name. Please choose a canonical medical department.',
        400,
        'INVALID_DEPARTMENT',
      );
    }
    if (submissionRound === 'finals') {
      if (event.round_mode !== 'prelims_and_finals') {
        throw new HttpError('This event does not have a Finals round', 400, 'FINALS_NOT_ENABLED');
      }
      if (!event.finals_submission_open) {
        throw new HttpError('Finals submission window is not open yet', 403, 'FINALS_CLOSED');
      }
    }

    const activeSubType =
      submissionRound === 'finals' ? event.finals_submission_type : event.submission_type;
    if (activeSubType !== 'document') {
      throw new HttpError('This event round accepts video links, not document uploads', 400, 'WRONG_SUBMISSION_TYPE');
    }

    const deadlineStr =
      submissionRound === 'finals' ? event.finals_deadline : event.submission_deadline;
    if (deadlineStr && Date.now() > new Date(deadlineStr).getTime()) {
      throw new HttpError('Submission deadline has passed', 403, 'DEADLINE_PASSED');
    }

    const { data: registration } = await adminClient
      .from('event_registrations')
      .select('id, status, is_finalist, finalist_published')
      .eq('event_id', eventId)
      .eq('profile_id', profile.id)
      .eq('status', 'active')
      .maybeSingle();

    if (!registration) {
      throw new HttpError('You are not registered for this event', 403, 'NOT_REGISTERED');
    }
    if (submissionRound === 'finals' && (!registration.is_finalist || !registration.finalist_published)) {
      throw new HttpError('Only published shortlisted finalists can submit to the Finals round', 403, 'NOT_FINALIST');
    }

    const acceptedExts: string[] =
      submissionRound === 'finals'
        ? event.finals_accepted_extensions
        : event.accepted_extensions;
    const maxBytes: number =
      submissionRound === 'finals'
        ? Number(event.finals_max_file_size_bytes)
        : Number(event.max_file_size_bytes);

    const fileBytes = new Uint8Array(await file.arrayBuffer());
    const validated = await validateDocumentBytes(
      fileBytes,
      file.name,
      file.type,
      acceptedExts,
      maxBytes,
    );

    const validatedExtraItems = await extractAndValidateExtraUploads(formData, event, {
      submissionRound,
    });
    const extraTotalIncomingBytes = validatedExtraItems.reduce(
      (sum, item) => sum + item.bytes.length,
      0,
    );

    // Clean up stale abandoned 'uploading' locks older than 5 minutes
    const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    await adminClient
      .from('submissions')
      .delete()
      .eq('event_id', eventId)
      .eq('participant_id', profile.id)
      .eq('submission_round', submissionRound)
      .eq('status', 'uploading')
      .lt('upload_started_at', fiveMinAgo);

    // Check existing final or reopened submission
    const { data: existingSub } = await adminClient
      .from('submissions')
      .select('id, status, blind_code, submission_version')
      .eq('event_id', eventId)
      .eq('participant_id', profile.id)
      .eq('submission_round', submissionRound)
      .in('status', ['final', 'under_evaluation', 'evaluation_completed', 'administratively_reopened'])
      .maybeSingle();

    if (existingSub && existingSub.status !== 'administratively_reopened') {
      throw new HttpError(
        'Your final submission has already been received and locked for this event round.',
        409,
        'ALREADY_SUBMITTED',
      );
    }

    const nowIso = new Date().toISOString();
    let blindCode: string;
    let nextVersion = 1;

    if (existingSub && existingSub.status === 'administratively_reopened') {
      // Transition existing reopened row into uploading atomically
      const { data: lockedRow, error: lockErr } = await adminClient
        .from('submissions')
        .update({
          status: 'uploading',
          upload_started_at: nowIso,
          title: abstractTitle || existingSub.id,
          department: canonicalDepartment,
        })
        .eq('id', existingSub.id)
        .eq('status', 'administratively_reopened')
        .select('id, blind_code, submission_version')
        .single();

      if (lockErr || !lockedRow) {
        throw new HttpError('Concurrent upload in progress. Please wait.', 409, 'CONCURRENT_UPLOAD');
      }
      restoredReopenedId = lockedRow.id;
      reservedSubmissionId = lockedRow.id;
      blindCode =
        lockedRow.blind_code ?? (await generateUniqueEventBlindCode(adminClient, eventId));
      nextVersion = Number(lockedRow.submission_version) + 1;
    } else {
      blindCode = await generateUniqueEventBlindCode(adminClient, eventId);
      const { data: insertedRow, error: insErr } = await adminClient
        .from('submissions')
        .insert({
          event_id: eventId,
          participant_id: profile.id,
          submission_round: submissionRound,
          title: abstractTitle || `Submission ${blindCode}`,
          department: canonicalDepartment,
          blind_code: blindCode,
          status: 'uploading',
          submission_version: 1,
          is_locked: false,
          upload_started_at: nowIso,
        })
        .select('id')
        .single();

      if (insErr || !insertedRow) {
        throw new HttpError(
          'A submission is already uploaded or currently uploading for this event.',
          409,
          'CONCURRENT_OR_DUPLICATE',
        );
      }
      reservedSubmissionId = insertedRow.id;
    }

    // Route & upload to active storage node
    const { node, provider, thresholds } = await selectRoutableStorageNode(
      adminClient,
      fileBytes.length + extraTotalIncomingBytes,
    );
    usedNode = node;

    // Check existing names in this event round so duplicate filenames stay distinguishable
    const existingTitles = await collectSiblingSubmissionNames(
      adminClient,
      eventId,
      submissionRound,
      reservedSubmissionId,
    );
    const eventFolderName = sanitizeStorageSegment(event.name, event.slug);
    const titleFilename = buildSubmissionFilename({
      title: abstractTitle,
      delegateName: profile.full_name,
      college: profile.college,
      version: nextVersion,
      extension: validated.extension,
      blindCode,
      existingTitles,
    });

    const uploaded = await provider.uploadBlindDocument({
      eventSlug: event.slug,
      eventFolderName,
      submissionRound,
      blindFilename: titleFilename,
      mimeType: validated.mimeType,
      bytes: fileBytes,
    });
    uploadedObjectId = uploaded.objectPathOrFileId;

    const extraUploadedResults = await uploadValidatedExtraFiles({
      provider,
      eventSlug: event.slug,
      eventFolderName,
      submissionRound,
      abstractTitle,
      delegateName: profile.full_name,
      college: profile.college,
      nextVersion,
      blindCode,
      existingTitles,
      items: validatedExtraItems,
      onUploadedObjectId: (objId) => uploadedExtraObjectIds.push(objId),
    });

    // Kakatiya Chronicles: extract structured plain-text paragraphs + images (Word files only)
    let structuredContent: unknown = null;
    let extractedMedia: unknown = null;
    let structuredStatus: 'not_applicable' | 'ready' | 'failed' = 'not_applicable';
    let structuredError: string | null = null;

    if (
      (event.expose_in_chronicles || event.preview_mode === 'structured_copy') &&
      (validated.extension === '.doc' || validated.extension === '.docx')
    ) {
      try {
        let docxBytes = fileBytes;
        if (validated.extension === '.doc') {
          if (!provider.convertLegacyDocToDocx) {
            throw new Error('Storage provider does not support .doc normalization');
          }
          docxBytes = await provider.convertLegacyDocToDocx(
            fileBytes,
            `${blindCode}_${reservedSubmissionId}`,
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

        const mediaMapByFilename = new Map<string, { fileId: string; viewUrl: string }>();
        if (extracted.images.length > 0 && provider.uploadSupportingAsset) {
          const assetFolderName = `${sanitizeStorageSegment(abstractTitle, blindCode)} (${blindCode})_v${nextVersion}`;
          const preparedFolderId = provider.prepareAssetFolder
            ? await provider.prepareAssetFolder({
                eventSlug: event.slug,
                eventFolderName,
                submissionRound,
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
                  submissionRound,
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
              uploadedSupportingIds.push(res.fileId);
              mediaMapByFilename.set(img.filename, res);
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

        structuredContent = extracted.blocks.map((blk) => {
          if (blk.type === 'image') {
            const uploadedAsset = mediaMapByFilename.get(blk.filename);
            return {
              ...blk,
              driveFileId: uploadedAsset?.fileId ?? null,
              viewUrl: uploadedAsset?.viewUrl ?? null,
            };
          }
          return blk;
        });
        extractedMedia = mediaAssets;
        structuredStatus = 'ready';
      } catch (extractErr) {
        structuredStatus = 'failed';
        structuredError =
          extractErr instanceof Error ? extractErr.message : 'Structured extraction failed';
      }
    }

    // Preserve previous file versions if reopened
    if (restoredReopenedId) {
      await adminClient
        .from('submission_files')
        .update({ is_current: false })
        .eq('submission_id', reservedSubmissionId);
    }

    const { error: fileRecErr } = await adminClient.from('submission_files').insert({
      submission_id: reservedSubmissionId,
      storage_node_id: node.id,
      file_slot: 'primary',
      file_slot_key: 'primary',
      slot_heading: null,
      submission_version: nextVersion,
      bucket_or_folder_id: uploaded.bucketOrFolderId,
      object_path_or_file_id: uploaded.objectPathOrFileId,
      drive_preview_url: uploaded.previewUrl,
      original_filename: file.name,
      mime_type: validated.mimeType,
      file_size_bytes: uploaded.sizeBytes,
      sha256_checksum: validated.sha256,
      structured_content: structuredContent,
      extracted_media: extractedMedia,
      structured_status: structuredStatus,
      structured_error: structuredError,
      extraction_version: structuredStatus === 'ready' ? 2 : 1,
      is_current: true,
    });

    if (fileRecErr) {
      throw new Error(`Failed saving file metadata: ${fileRecErr.message}`);
    }

    if (extraUploadedResults.length > 0) {
      const extraRows = extraUploadedResults.map(({ item, uploaded: exUp }) => ({
        submission_id: reservedSubmissionId,
        storage_node_id: node.id,
        file_slot: 'extra',
        file_slot_key: item.slot.id,
        slot_heading: item.slot.heading,
        submission_version: nextVersion,
        bucket_or_folder_id: exUp.bucketOrFolderId,
        object_path_or_file_id: exUp.objectPathOrFileId,
        drive_preview_url: exUp.previewUrl,
        original_filename: item.file.name,
        mime_type: item.validated.mimeType,
        file_size_bytes: exUp.sizeBytes,
        sha256_checksum: item.validated.sha256,
        structured_content: null,
        extracted_media: null,
        structured_status: 'not_applicable',
        structured_error: null,
        extraction_version: 1,
        is_current: true,
      }));
      const { error: extraFileErr } = await adminClient.from('submission_files').insert(extraRows);
      if (extraFileErr) {
        throw new Error(`Failed saving additional file metadata: ${extraFileErr.message}`);
      }
    }

    const submittedAt = new Date().toISOString();
    const { data: finalSub, error: finalErr } = await adminClient
      .from('submissions')
      .update({
        title: abstractTitle || `Submission ${blindCode}`,
        department: canonicalDepartment,
        blind_code: blindCode,
        status: 'final',
        submission_version: nextVersion,
        is_locked: true,
        drive_file_id: uploaded.objectPathOrFileId,
        drive_url: uploaded.previewUrl,
        submitted_at: submittedAt,
        upload_started_at: null,
      })
      .eq('id', reservedSubmissionId)
      .select('*')
      .single();

    if (finalErr || !finalSub) {
      throw new Error(`Failed finalizing submission: ${finalErr?.message}`);
    }

    const totalUploadedBytes =
      uploaded.sizeBytes +
      extraUploadedResults.reduce((sum, res) => sum + res.uploaded.sizeBytes, 0);
    await recordUploadUsageAndThresholds(
      adminClient,
      node,
      reservedSubmissionId,
      totalUploadedBytes,
      thresholds,
    );

    if (nextVersion > 1) {
      await archiveSupersededSubmissionFiles({
        adminClient,
        submissionId: reservedSubmissionId,
        event: { slug: event.slug, name: event.name },
        submissionRound,
        keepFileIds: [
          uploaded.objectPathOrFileId,
          ...extraUploadedResults.map((r) => r.uploaded.objectPathOrFileId),
        ],
      }).catch((archErr) =>
        console.warn('[submit-abstract] archive move warning:', archErr),
      );
    }

    if (node.provider_type === 'google_drive') {
      const folderIdsToSync = Array.from(
        new Set(
          [
            uploaded.bucketOrFolderId,
            ...extraUploadedResults.map((res) => res.uploaded.bucketOrFolderId),
          ].filter((id): id is string => Boolean(id)),
        ),
      );
      for (const fId of folderIdsToSync) {
        await syncDriveFolderPermissions(adminClient, {
          nodeId: node.id,
          eventId,
          folderId: fId,
        }).catch((syncErr) =>
          console.warn('[submit-abstract] folder permission sync warning:', syncErr),
        );
      }
    }

    await adminClient.from('audit_logs').insert({
      actor_profile_id: profile.id,
      action: 'submit_final_abstract',
      entity_type: 'submission',
      entity_id: reservedSubmissionId,
      event_id: eventId,
      metadata: {
        submission_round: submissionRound,
        blind_code: blindCode,
        department: canonicalDepartment,
        version: nextVersion,
        storage_node: node.node_key,
        file_size_bytes: totalUploadedBytes,
        extra_files_count: extraUploadedResults.length,
        extra_file_headings: extraUploadedResults.map((r) => r.item.slot.heading),
      },
    });

    const warmTask = (async () => {
      await warmSubmissionFilePreviewCache({
        adminClient,
        submissionId: reservedSubmissionId,
        fileSlot: 'primary',
        fileSlotKey: 'primary',
        submissionVersion: nextVersion,
        driveFileId: uploaded.objectPathOrFileId,
        originalFilename: file.name,
        storageNode: node,
        preloadedBytes: fileBytes,
      });
      for (const res of extraUploadedResults) {
        await warmSubmissionFilePreviewCache({
          adminClient,
          submissionId: reservedSubmissionId,
          fileSlot: 'extra',
          fileSlotKey: res.item.slot.id,
          submissionVersion: nextVersion,
          driveFileId: res.uploaded.objectPathOrFileId,
          originalFilename: res.item.file.name,
          storageNode: node,
          preloadedBytes: res.item.bytes,
        });
      }
    })().catch((warmErr) =>
      console.warn('[submit-abstract] preview cache warmup warning:', warmErr),
    );
    if (typeof EdgeRuntime !== 'undefined') {
      EdgeRuntime.waitUntil(warmTask);
    }

    const { blind_code: _omittedBlindCode, ...participantSubmission } = finalSub;

    return jsonResponse(
      {
        success: true,
        submission: participantSubmission,
        drive_preview_url: uploaded.previewUrl,
      },
      200,
      req,
    );
  } catch (err) {
    // Rollback reserved slot and orphaned files using hoisted client (never re-auth on error)
    try {
      if (usedNode) {
        const provider = createProviderForNode(usedNode);
        if (uploadedObjectId) {
          await provider.deleteObject(uploadedObjectId).catch(() => undefined);
        }
        await Promise.all([
          ...uploadedExtraObjectIds.map((exId) => provider.deleteObject(exId).catch(() => undefined)),
          ...uploadedSupportingIds.map((supId) => provider.deleteObject(supId).catch(() => undefined)),
        ]);
      }
      if (reservedSubmissionId && rollbackAdminClient) {
        if (restoredReopenedId) {
          await rollbackAdminClient
            .from('submissions')
            .update({ status: 'administratively_reopened', upload_started_at: null })
            .eq('id', restoredReopenedId);
        } else {
          await rollbackAdminClient
            .from('submissions')
            .delete()
            .eq('id', reservedSubmissionId)
            .eq('status', 'uploading');
        }
      }
    } catch {
      // Best-effort cleanup
    }

    if (err instanceof HttpError) {
      return errorResponse(err.message, err.status, err.code, req);
    }
    console.error('[submit-abstract] internal error:', err);
    return errorResponse('Submission upload failed. Please retry shortly.', 500, 'SUBMISSION_FAILED', req);
  }
});

