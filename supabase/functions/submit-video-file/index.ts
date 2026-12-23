import {
  archiveSupersededSubmissionFiles,
  collectSiblingSubmissionNames,
} from '../_shared/archiveOldVersions.ts';
import { HttpError, requireAuthorisedProfile } from '../_shared/auth.ts';
import { generateUniqueEventBlindCode } from '../_shared/blindCode.ts';
import { errorResponse, getCorsHeaders, jsonResponse } from '../_shared/cors.ts';
import { normalizeDepartment } from '../_shared/departments.ts';
import { syncDriveFolderPermissions } from '../_shared/drive/DriveFolderPermissions.ts';
import {
  extractAndValidateExtraUploads,
  uploadValidatedExtraFiles,
} from '../_shared/extraUploadSlots.ts';
import { resolveVideoUploadSpec } from '../_shared/fileMagic.ts';
import { buildSubmissionFilename, sanitizeStorageSegment } from '../_shared/filename.ts';
import { warmSubmissionFilePreviewCache } from '../_shared/previewCache.ts';
import {
  createProviderForNode,
  recordUploadUsageAndThresholds,
  selectRoutableStorageNode,
} from '../_shared/storage/StorageService.ts';
import { StorageNodeRecord } from '../_shared/storage/StorageProvider.ts';

const DEFAULT_VIDEO_EXTENSIONS = ['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v'];
const DEFAULT_VIDEO_MAX_BYTES = 100 * 1024 * 1024;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: getCorsHeaders(req) });
  }

  let rollbackAdminClient: Awaited<ReturnType<typeof requireAuthorisedProfile>>['adminClient'] | null = null;
  let reservedSubmissionId: string | null = null;
  let restoredReopenedId: string | null = null;
  let usedNode: StorageNodeRecord | null = null;
  const uploadedExtraObjectIds: string[] = [];

  try {
    const { adminClient, profile } = await requireAuthorisedProfile(req);
    rollbackAdminClient = adminClient;

    const contentType = req.headers.get('content-type') ?? '';
    let formData: FormData | null = null;
    let bodyJson: Record<string, unknown> = {};

    if (contentType.includes('multipart/form-data')) {
      formData = await req.formData();
    } else {
      bodyJson = (await req.json()) as Record<string, unknown>;
    }

    const action = String(
      formData ? formData.get('action') ?? '' : bodyJson.action ?? '',
    ).trim();

    if (action === 'abort') {
      const submissionId = String(bodyJson.submission_id ?? '').trim();
      const driveFileId = String(bodyJson.drive_file_id ?? '').trim();
      const nodeId = String(bodyJson.node_id ?? '').trim();

      if (driveFileId && nodeId) {
        const { data: nodeRow } = await adminClient
          .from('storage_nodes')
          .select('*')
          .eq('id', nodeId)
          .maybeSingle();
        if (nodeRow) {
          const provider = createProviderForNode(nodeRow as StorageNodeRecord);
          await provider.deleteObject(driveFileId).catch(() => undefined);
        }
      }
      if (submissionId) {
        const { data: subRow } = await adminClient
          .from('submissions')
          .select('id, participant_id, status, submission_version')
          .eq('id', submissionId)
          .maybeSingle();
        if (subRow && subRow.participant_id === profile.id && subRow.status === 'uploading') {
          if (Number(subRow.submission_version) > 1) {
            await adminClient
              .from('submissions')
              .update({ status: 'administratively_reopened', upload_started_at: null })
              .eq('id', submissionId);
          } else {
            await adminClient
              .from('submissions')
              .delete()
              .eq('id', submissionId)
              .eq('status', 'uploading');
          }
        }
      }
      return jsonResponse({ success: true }, 200, req);
    }

    if (action === 'init') {
      const eventId = String(bodyJson.event_id ?? '').trim();
      const submissionRound = String(bodyJson.submission_round ?? 'prelims').trim() as
        | 'prelims'
        | 'finals';
      const abstractTitle = String(bodyJson.abstract_title ?? '').trim();
      const rawDepartment = String(bodyJson.department ?? '').trim();
      const acknowledged = Boolean(bodyJson.acknowledged);
      const filename = String(bodyJson.filename ?? '').trim();
      const mimeType = String(bodyJson.mime_type ?? '').trim();
      const fileSizeBytes = Number(bodyJson.file_size_bytes ?? 0);
      const extraIncomingBytes = Math.max(0, Number(bodyJson.extra_total_bytes ?? 0));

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
      if (!filename || fileSizeBytes <= 0) {
        throw new HttpError('Valid video file metadata is required', 400, 'FILE_REQUIRED');
      }

      const { data: event, error: evErr } = await adminClient
        .from('events')
        .select('*')
        .eq('id', eventId)
        .maybeSingle();

      if (evErr || !event) throw new HttpError('Event not found', 404, 'EVENT_NOT_FOUND');
      if (event.status !== 'active') {
        throw new HttpError(
          `Event is not accepting submissions (status: ${event.status})`,
          400,
          'EVENT_INACTIVE',
        );
      }
      if (event.requires_abstract_title && abstractTitle.length < 3) {
        throw new HttpError('Please provide a Submission Title (at least 3 characters).', 400, 'TITLE_REQUIRED');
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
        if (event.round_mode !== 'prelims_and_finals' || !event.finals_submission_open) {
          throw new HttpError('Finals submission window is not open yet', 403, 'FINALS_CLOSED');
        }
      }

      const activeSubType =
        submissionRound === 'finals' ? event.finals_submission_type : event.submission_type;
      if (activeSubType !== 'video_file') {
        throw new HttpError(
          'This event round is not configured for direct video file uploads',
          400,
          'WRONG_SUBMISSION_TYPE',
        );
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

      if (!registration) throw new HttpError('You are not registered for this event', 403, 'NOT_REGISTERED');
      if (submissionRound === 'finals' && (!registration.is_finalist || !registration.finalist_published)) {
        throw new HttpError('Only published shortlisted finalists can submit to Finals', 403, 'NOT_FINALIST');
      }

      const acceptedExts: string[] =
        submissionRound === 'finals'
          ? event.finals_accepted_extensions?.length
            ? event.finals_accepted_extensions
            : DEFAULT_VIDEO_EXTENSIONS
          : event.accepted_extensions?.length
            ? event.accepted_extensions
            : DEFAULT_VIDEO_EXTENSIONS;
      const maxVideoBytes = Number(
        (submissionRound === 'finals'
          ? event.finals_video_max_file_size_bytes
          : event.video_max_file_size_bytes) ?? DEFAULT_VIDEO_MAX_BYTES,
      );

      if (fileSizeBytes > maxVideoBytes) {
        const limitMb = (maxVideoBytes / (1024 * 1024)).toFixed(0);
        throw new HttpError(`Video exceeds maximum allowed size of ${limitMb} MB`, 400, 'FILE_TOO_LARGE');
      }

      const spec = resolveVideoUploadSpec(filename, mimeType, acceptedExts);

      // Clean up stale abandoned 'uploading' locks older than 15 minutes
      const fifteenMinAgo = new Date(Date.now() - 15 * 60 * 1000).toISOString();
      await adminClient
        .from('submissions')
        .delete()
        .eq('event_id', eventId)
        .eq('participant_id', profile.id)
        .eq('submission_round', submissionRound)
        .eq('status', 'uploading')
        .lt('upload_started_at', fifteenMinAgo);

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

      const { node, provider } = await selectRoutableStorageNode(
        adminClient,
        fileSizeBytes + extraIncomingBytes,
      );
      usedNode = node;

      if (!provider.initResumableBlindUpload) {
        throw new HttpError(
          'Active storage node does not support direct resumable video uploads (Google Drive node required).',
          400,
          'RESUMABLE_UNSUPPORTED',
        );
      }

      const existingTitles = await collectSiblingSubmissionNames(
        adminClient,
        eventId,
        submissionRound,
        reservedSubmissionId,
      );
      const eventFolderName = sanitizeStorageSegment(event.name, event.slug);
      const blindFilename = buildSubmissionFilename({
        title: abstractTitle,
        delegateName: profile.full_name,
        college: profile.college,
        version: nextVersion,
        extension: spec.extension,
        blindCode,
        existingTitles,
      });

      const session = await provider.initResumableBlindUpload({
        eventSlug: event.slug,
        eventFolderName,
        submissionRound,
        blindFilename,
        mimeType: spec.mimeType,
        originHeader: req.headers.get('origin'),
      });

      return jsonResponse(
        {
          success: true,
          submission_id: reservedSubmissionId,
          upload_url: session.sessionUrl,
          folder_id: session.bucketOrFolderId,
          node_id: node.id,
          mime_type: spec.mimeType,
        },
        200,
        req,
      );
    }

    if (action === 'complete') {
      const submissionId = String(
        formData ? formData.get('submission_id') ?? '' : bodyJson.submission_id ?? '',
      ).trim();
      const driveFileId = String(
        formData ? formData.get('drive_file_id') ?? '' : bodyJson.drive_file_id ?? '',
      ).trim();
      const nodeId = String(
        formData ? formData.get('node_id') ?? '' : bodyJson.node_id ?? '',
      ).trim();
      const folderId = String(
        formData ? formData.get('folder_id') ?? '' : bodyJson.folder_id ?? '',
      ).trim();
      const originalFilename = String(
        formData ? formData.get('original_filename') ?? 'video.mp4' : bodyJson.original_filename ?? 'video.mp4',
      ).trim();

      if (!submissionId || !driveFileId || !nodeId || !folderId) {
        throw new HttpError('Missing completion metadata', 400, 'INVALID_INPUT');
      }

      const { data: sub } = await adminClient
        .from('submissions')
        .select('*')
        .eq('id', submissionId)
        .maybeSingle();

      if (!sub || sub.participant_id !== profile.id || sub.status !== 'uploading') {
        throw new HttpError('Reserved upload session not found or expired', 404, 'SESSION_NOT_FOUND');
      }

      const { data: event } = await adminClient
        .from('events')
        .select('*')
        .eq('id', sub.event_id)
        .maybeSingle();
      if (!event) throw new HttpError('Event not found', 404, 'EVENT_NOT_FOUND');

      const { data: nodeRow } = await adminClient
        .from('storage_nodes')
        .select('*')
        .eq('id', nodeId)
        .maybeSingle();
      if (!nodeRow) throw new HttpError('Storage node not found', 404, 'NODE_NOT_FOUND');

      const node = nodeRow as StorageNodeRecord;
      usedNode = node;
      const provider = createProviderForNode(node);
      if (!provider.finalizeResumableBlindUpload) {
        throw new HttpError('Storage provider cannot finalize resumable uploads', 500, 'PROVIDER_ERROR');
      }

      const validatedExtraItems = await extractAndValidateExtraUploads(formData, event, {
        submissionRound: sub.submission_round as 'prelims' | 'finals',
      });
      const finalizedVideo = await provider.finalizeResumableBlindUpload(driveFileId);

      if (!finalizedVideo.parents.includes(folderId)) {
        throw new HttpError('Uploaded video folder mismatch', 400, 'FOLDER_MISMATCH');
      }
      const maxVideoBytes = Number(
        (sub.submission_round === 'finals'
          ? event.finals_video_max_file_size_bytes
          : event.video_max_file_size_bytes) ?? DEFAULT_VIDEO_MAX_BYTES,
      );
      if (finalizedVideo.sizeBytes > maxVideoBytes) {
        await provider.deleteObject(finalizedVideo.objectPathOrFileId).catch(() => undefined);
        throw new HttpError('Uploaded video exceeds configured event size limit', 400, 'FILE_TOO_LARGE');
      }

      const nextVersion = Number(sub.submission_version || 1);
      const existingTitles = await collectSiblingSubmissionNames(
        adminClient,
        sub.event_id,
        sub.submission_round,
        sub.id,
      );
      const eventFolderName = sanitizeStorageSegment(event.name, event.slug);

      const extraUploadedResults = await uploadValidatedExtraFiles({
        provider,
        eventSlug: event.slug,
        eventFolderName,
        submissionRound: sub.submission_round,
        abstractTitle: sub.title,
        delegateName: profile.full_name,
        college: profile.college,
        nextVersion,
        blindCode: sub.blind_code || sub.id.slice(0, 5).toUpperCase(),
        existingTitles,
        items: validatedExtraItems,
        onUploadedObjectId: (objId) => uploadedExtraObjectIds.push(objId),
      });

      if (nextVersion > 1) {
        await adminClient
          .from('submission_files')
          .update({ is_current: false })
          .eq('submission_id', sub.id);
      }

      const fileRows: Array<Record<string, unknown>> = [
        {
          submission_id: sub.id,
          storage_node_id: node.id,
          file_slot: 'primary',
          file_slot_key: 'primary',
          slot_heading: null,
          submission_version: nextVersion,
          bucket_or_folder_id: folderId,
          object_path_or_file_id: finalizedVideo.objectPathOrFileId,
          drive_preview_url: finalizedVideo.previewUrl,
          original_filename: originalFilename,
          mime_type: finalizedVideo.mimeType || 'video/mp4',
          file_size_bytes: Math.max(1, finalizedVideo.sizeBytes),
          sha256_checksum: null,
          structured_content: null,
          extracted_media: null,
          structured_status: 'not_applicable',
          structured_error: null,
          extraction_version: 1,
          is_current: true,
        },
        ...extraUploadedResults.map(({ item, uploaded: exUp }) => ({
          submission_id: sub.id,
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
        })),
      ];

      const { error: fileRecErr } = await adminClient.from('submission_files').insert(fileRows);
      if (fileRecErr) {
        throw new Error(`Failed saving video metadata: ${fileRecErr.message}`);
      }

      const submittedAt = new Date().toISOString();
      const { data: finalSub, error: finalErr } = await adminClient
        .from('submissions')
        .update({
          status: 'final',
          submission_version: nextVersion,
          is_locked: true,
          drive_file_id: finalizedVideo.objectPathOrFileId,
          drive_url: finalizedVideo.previewUrl,
          submitted_at: submittedAt,
          upload_started_at: null,
        })
        .eq('id', sub.id)
        .select('*')
        .single();

      if (finalErr || !finalSub) {
        throw new Error(`Failed finalizing video submission: ${finalErr?.message}`);
      }

      const totalUploadedBytes =
        finalizedVideo.sizeBytes +
        extraUploadedResults.reduce((sum, res) => sum + res.uploaded.sizeBytes, 0);
      const { data: cfgData } = await adminClient.from('storage_config').select('*').eq('id', 1).maybeSingle();
      await recordUploadUsageAndThresholds(
        adminClient,
        node,
        sub.id,
        totalUploadedBytes,
        {
          info_threshold_pct: Number(cfgData?.info_threshold_pct ?? 70),
          warning_threshold_pct: Number(cfgData?.warning_threshold_pct ?? 75),
          recommend_threshold_pct: Number(cfgData?.recommend_threshold_pct ?? 85),
          stop_threshold_pct: Number(cfgData?.stop_threshold_pct ?? 90),
        },
      );

      if (nextVersion > 1) {
        await archiveSupersededSubmissionFiles({
          adminClient,
          submissionId: sub.id,
          event: { slug: event.slug, name: event.name },
          submissionRound: sub.submission_round,
          keepFileIds: [
            finalizedVideo.objectPathOrFileId,
            ...extraUploadedResults.map((r) => r.uploaded.objectPathOrFileId),
          ],
        }).catch((archErr) =>
          console.warn('[submit-video-file] archive move warning:', archErr),
        );
      }

      if (node.provider_type === 'google_drive') {
        const folderIds = Array.from(
          new Set(
            [folderId, ...extraUploadedResults.map((r) => r.uploaded.bucketOrFolderId)].filter(Boolean),
          ),
        );
        for (const fId of folderIds) {
          await syncDriveFolderPermissions(adminClient, {
            nodeId: node.id,
            eventId: sub.event_id,
            folderId: fId,
          }).catch((syncErr) =>
            console.warn('[submit-video-file] folder permission sync warning:', syncErr),
          );
        }
      }

      await adminClient.from('audit_logs').insert({
        actor_profile_id: profile.id,
        action: 'submit_video_file',
        entity_type: 'submission',
        entity_id: sub.id,
        event_id: sub.event_id,
        metadata: {
          submission_round: sub.submission_round,
          blind_code: sub.blind_code,
          department: sub.department,
          drive_file_id: finalizedVideo.objectPathOrFileId,
          file_size_bytes: totalUploadedBytes,
          extra_files_count: extraUploadedResults.length,
        },
      });

      if (extraUploadedResults.length > 0) {
        const warmTask = Promise.all(
          extraUploadedResults.map((res) =>
            warmSubmissionFilePreviewCache({
              adminClient,
              submissionId: sub.id,
              fileSlot: 'extra',
              fileSlotKey: res.item.slot.id,
              submissionVersion: nextVersion,
              driveFileId: res.uploaded.objectPathOrFileId,
              originalFilename: res.item.file.name,
              storageNode: node,
              preloadedBytes: res.item.bytes,
            }),
          ),
        ).catch((warmErr) =>
          console.warn('[submit-video-file] preview cache warmup warning:', warmErr),
        );
        if (typeof EdgeRuntime !== 'undefined') {
          EdgeRuntime.waitUntil(warmTask);
        }
      }

      const { blind_code: _omittedBlindCode, ...participantSubmission } = finalSub;

      return jsonResponse(
        {
          success: true,
          submission: participantSubmission,
          drive_preview_url: finalizedVideo.previewUrl,
        },
        200,
        req,
      );
    }

    throw new HttpError('Invalid action (expected init, complete, or abort)', 400, 'INVALID_ACTION');
  } catch (err) {
    try {
      if (usedNode && uploadedExtraObjectIds.length > 0) {
        const provider = createProviderForNode(usedNode);
        await Promise.all(
          uploadedExtraObjectIds.map((exId) => provider.deleteObject(exId).catch(() => undefined)),
        );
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
    console.error('[submit-video-file] internal error:', err);
    return errorResponse('Video upload failed. Please retry shortly.', 500, 'VIDEO_UPLOAD_FAILED', req);
  }
});

