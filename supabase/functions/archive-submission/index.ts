import { archiveSupersededSubmissionFiles } from '../_shared/archiveOldVersions.ts';
import { HttpError, requireAuthorisedProfile } from '../_shared/auth.ts';
import { errorResponse, getCorsHeaders, jsonResponse } from '../_shared/cors.ts';
import { syncDriveFolderPermissions } from '../_shared/drive/DriveFolderPermissions.ts';
import { sanitizeStorageSegment } from '../_shared/filename.ts';
import { StorageNodeRecord, StorageProvider } from '../_shared/storage/StorageProvider.ts';
import { createProviderForNode } from '../_shared/storage/StorageService.ts';

interface SubmissionFileRow {
  id: string;
  storage_node_id: string | null;
  file_slot: string;
  slot_heading: string | null;
  object_path_or_file_id: string | null;
  bucket_or_folder_id: string | null;
  pre_archive_folder_id: string | null;
  is_current: boolean;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: getCorsHeaders(req) });
  }

  try {
    const { adminClient, profile } = await requireAuthorisedProfile(req);
    if (!profile.is_platform_admin) {
      throw new HttpError(
        'Forbidden: Only platform administrators can remove or reinstate screening listings.',
        403,
        'FORBIDDEN',
      );
    }

    const body = (await req.json().catch(() => null)) as {
      action?: 'archive' | 'reinstate';
      submission_id?: string;
      reason?: string;
    } | null;

    const action = body?.action;
    const submissionId = String(body?.submission_id ?? '').trim();
    const reason = String(body?.reason ?? '').trim();

    if (!submissionId) {
      throw new HttpError('submission_id is required', 400, 'INVALID_INPUT');
    }
    if (action !== 'archive' && action !== 'reinstate') {
      throw new HttpError('Invalid action (expected archive or reinstate)', 400, 'INVALID_ACTION');
    }

    const { data: sub, error: findErr } = await adminClient
      .from('submissions')
      .select('*, events!inner(id, slug, name)')
      .eq('id', submissionId)
      .maybeSingle();

    if (findErr || !sub) {
      throw new HttpError('Submission not found', 404, 'NOT_FOUND');
    }

    const ev = Array.isArray(sub.events) ? sub.events[0] : sub.events;
    const eventSlug = String(ev?.slug ?? sub.event_id);
    const eventName = String(ev?.name ?? eventSlug);
    const eventFolderName = sanitizeStorageSegment(eventName, eventSlug);

    const { data: fileRows, error: filesErr } = await adminClient
      .from('submission_files')
      .select(
        'id, storage_node_id, file_slot, slot_heading, object_path_or_file_id, bucket_or_folder_id, pre_archive_folder_id, is_current',
      )
      .eq('submission_id', submissionId);

    if (filesErr) {
      throw new HttpError(`Failed loading submission files: ${filesErr.message}`, 500, 'DB_ERROR');
    }

    const currentFiles = ((fileRows ?? []) as SubmissionFileRow[]).filter(
      (f) => f.is_current && f.object_path_or_file_id,
    );

    const nodeIds = Array.from(
      new Set(currentFiles.map((f) => f.storage_node_id).filter((id): id is string => Boolean(id))),
    );
    const providerMap = new Map<string, StorageProvider>();
    if (nodeIds.length > 0) {
      const { data: nodes } = await adminClient
        .from('storage_nodes')
        .select('*')
        .in('id', nodeIds);
      for (const node of (nodes ?? []) as StorageNodeRecord[]) {
        if (node.provider_type !== 'google_drive') continue;
        try {
          providerMap.set(node.id, createProviderForNode(node));
        } catch (err) {
          console.warn('[archive-submission] provider init warning:', err);
        }
      }
    }

    const nowIso = new Date().toISOString();
    const warnings: string[] = [];
    let movedFiles = 0;

    if (action === 'archive') {
      if (sub.status === 'archived') {
        throw new HttpError('Submission is already removed from screening.', 409, 'ALREADY_ARCHIVED');
      }
      if (sub.status === 'uploading') {
        throw new HttpError('Cannot remove an upload currently in progress.', 409, 'UPLOAD_IN_PROGRESS');
      }

      const previousStatus = String(sub.status);

      for (const row of currentFiles) {
        const provider = row.storage_node_id ? providerMap.get(row.storage_node_id) : undefined;
        if (!provider?.archiveFileObject || !row.object_path_or_file_id) continue;

        try {
          const preArchiveFolderId = row.pre_archive_folder_id || row.bucket_or_folder_id;
          const { archiveFolderId } = await provider.archiveFileObject({
            fileId: row.object_path_or_file_id,
            previousParentId: row.bucket_or_folder_id,
            eventSlug,
            eventFolderName,
            submissionRound: String(sub.submission_round ?? 'prelims'),
          });

          await adminClient
            .from('submission_files')
            .update({
              bucket_or_folder_id: archiveFolderId,
              pre_archive_folder_id: preArchiveFolderId,
            })
            .eq('id', row.id);
          movedFiles += 1;
        } catch (err) {
          warnings.push(
            `Could not move file ${row.id.slice(0, 8)} to archive folder: ${
              err instanceof Error ? err.message : 'Drive move failed'
            }`,
          );
        }
      }

      // Also sweep any leftover superseded versions for reopened/multi-version submissions
      const sweepRes = await archiveSupersededSubmissionFiles({
        adminClient,
        submissionId,
        event: { slug: eventSlug, name: eventName },
        submissionRound: String(sub.submission_round ?? 'prelims'),
      }).catch(() => null);
      if (sweepRes?.warnings?.length) {
        warnings.push(...sweepRes.warnings);
      }

      const { data: updatedSub, error: upErr } = await adminClient
        .from('submissions')
        .update({
          status: 'archived',
          is_locked: true,
          archived_previous_status: previousStatus,
          archive_reason: reason || null,
          archived_at: nowIso,
          archived_by: profile.id,
        })
        .eq('id', submissionId)
        .select('*')
        .single();

      if (upErr || !updatedSub) {
        throw new Error(upErr?.message ?? 'Failed removing submission from screening');
      }

      await adminClient.from('audit_logs').insert({
        actor_profile_id: profile.id,
        action: 'archive_submission',
        entity_type: 'submission',
        entity_id: submissionId,
        event_id: sub.event_id,
        metadata: {
          previous_status: previousStatus,
          blind_code: sub.blind_code,
          reason: reason || null,
          moved_files: movedFiles,
          warnings,
        },
      });

      return jsonResponse(
        {
          success: true,
          submission: updatedSub,
          moved_files: movedFiles,
          warnings,
        },
        200,
        req,
      );
    }

    // action === 'reinstate'
    if (sub.status !== 'archived') {
      throw new HttpError('Only removed/archived submissions can be reinstated.', 409, 'NOT_ARCHIVED');
    }

    const restoredStatus = String(sub.archived_previous_status || 'final');
    const restoredLocked = restoredStatus !== 'administratively_reopened';

    if (['final', 'under_evaluation', 'evaluation_completed'].includes(restoredStatus)) {
      const { data: conflict } = await adminClient
        .from('submissions')
        .select('id, blind_code')
        .eq('event_id', sub.event_id)
        .eq('participant_id', sub.participant_id)
        .eq('submission_round', sub.submission_round)
        .in('status', ['final', 'under_evaluation', 'evaluation_completed'])
        .neq('id', submissionId)
        .maybeSingle();

      if (conflict) {
        throw new HttpError(
          `Cannot reinstate: this delegate already has an active final submission (${conflict.blind_code ?? conflict.id.slice(0, 6)}) in this round.`,
          409,
          'ACTIVE_SUBMISSION_EXISTS',
        );
      }
    }

    const foldersToSync = new Map<string, string>();
    for (const row of currentFiles) {
      const provider = row.storage_node_id ? providerMap.get(row.storage_node_id) : undefined;
      if (!provider?.restoreArchivedFileObject || !row.object_path_or_file_id) continue;

      try {
        const { activeFolderId } = await provider.restoreArchivedFileObject({
          fileId: row.object_path_or_file_id,
          previousParentId: row.bucket_or_folder_id,
          targetFolderId: row.pre_archive_folder_id,
          eventSlug,
          eventFolderName,
          submissionRound: String(sub.submission_round ?? 'prelims'),
          subfolderName: row.file_slot === 'extra' ? row.slot_heading : null,
        });

        await adminClient
          .from('submission_files')
          .update({
            bucket_or_folder_id: activeFolderId,
            pre_archive_folder_id: null,
          })
          .eq('id', row.id);

        if (row.storage_node_id && activeFolderId) {
          foldersToSync.set(`${row.storage_node_id}::${activeFolderId}`, row.storage_node_id);
        }
        movedFiles += 1;
      } catch (err) {
        warnings.push(
          `Could not restore file ${row.id.slice(0, 8)} from archive folder: ${
            err instanceof Error ? err.message : 'Drive restore failed'
          }`,
        );
      }
    }

    for (const [key, folderNodeId] of foldersToSync.entries()) {
      const folderId = key.split('::')[1];
      await syncDriveFolderPermissions(adminClient, {
        nodeId: folderNodeId,
        eventId: sub.event_id,
        folderId,
      }).catch((syncErr) => warnings.push(`Folder ACL sync warning: ${String(syncErr)}`));
    }

    const { data: reinstatedSub, error: reinErr } = await adminClient
      .from('submissions')
      .update({
        status: restoredStatus,
        is_locked: restoredLocked,
        archived_previous_status: null,
        archive_reason: null,
        archived_at: null,
        archived_by: null,
      })
      .eq('id', submissionId)
      .select('*')
      .single();

    if (reinErr || !reinstatedSub) {
      throw new Error(reinErr?.message ?? 'Failed reinstating submission');
    }

    await adminClient.from('audit_logs').insert({
      actor_profile_id: profile.id,
      action: 'reinstate_submission',
      entity_type: 'submission',
      entity_id: submissionId,
      event_id: sub.event_id,
      metadata: {
        restored_status: restoredStatus,
        restored_locked: restoredLocked,
        blind_code: sub.blind_code,
        moved_files: movedFiles,
        warnings,
      },
    });

    return jsonResponse(
      {
        success: true,
        submission: reinstatedSub,
        restored_status: restoredStatus,
        moved_files: movedFiles,
        warnings,
      },
      200,
      req,
    );
  } catch (err) {
    if (err instanceof HttpError) {
      return errorResponse(err.message, err.status, err.code, req);
    }
    console.error('[archive-submission] internal error:', err);
    return errorResponse('Archive/Reinstate operation failed', 500, 'INTERNAL_ERROR', req);
  }
});
