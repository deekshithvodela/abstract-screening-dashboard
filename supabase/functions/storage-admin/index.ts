import { createClient } from 'npm:@supabase/supabase-js@2.49.1';
import {
  archiveSupersededSubmissionFiles,
  collectSiblingSubmissionNames,
  sweepAllSupersededDriveFiles,
} from '../_shared/archiveOldVersions.ts';
import { HttpError, requireAuthorisedProfile } from '../_shared/auth.ts';
import { generateUniqueEventBlindCode } from '../_shared/blindCode.ts';
import { errorResponse, getCorsHeaders, jsonResponse } from '../_shared/cors.ts';
import { syncDriveFolderPermissions } from '../_shared/drive/DriveFolderPermissions.ts';
import { syncFinalistDriveFolder } from '../_shared/drive/FinalistFolderSync.ts';
import {
  humanizeExtraSlotHeading,
  mergeKritiExtraSlotsIntoEventConfig,
  normalizeExtraSlotId,
} from '../_shared/extraSlotConfig.ts';
import { DEFAULT_VIDEO_EXTENSIONS, validateDocumentBytes } from '../_shared/fileMagic.ts';
import { buildSubmissionFilename, sanitizeStorageSegment } from '../_shared/filename.ts';
import { signHmac } from '../_shared/hmac.ts';
import { warmSubmissionFilePreviewCache } from '../_shared/previewCache.ts';
import {
  diffKritiSubmissionsAgainstCentral,
  filterUntrackedDriveFiles,
  normalizeKritiCandidateRow,
} from '../_shared/kritiReconcileCore.mjs';
import { GoogleDriveStorageProvider } from '../_shared/storage/GoogleDriveStorageProvider.ts';
import {
  createProviderForNode,
  recordUploadUsageAndThresholds,
  selectRoutableStorageNode,
} from '../_shared/storage/StorageService.ts';
import { resolveDriveNodeFolderId, StorageNodeRecord } from '../_shared/storage/StorageProvider.ts';

type StorageAdminAction =
  | { action: 'list_overview' }
  | { action: 'activate_node'; node_id: string }
  | { action: 'deactivate_node'; node_id: string }
  | { action: 'update_priority'; node_id: string; priority: number }
  | {
      action: 'update_node';
      node_id: string;
      provider_type: 'google_drive' | 'supabase';
      node_name: string;
      project_identifier: string;
      bucket_or_folder_id: string;
      capacity_limit_bytes: number;
      priority: number;
    }
  | { action: 'refresh_usage'; node_id?: string }
  | {
      action: 'update_thresholds';
      info_threshold_pct: number;
      warning_threshold_pct: number;
      recommend_threshold_pct: number;
      stop_threshold_pct: number;
    }
  | {
      action: 'register_node';
      node_key: string;
      provider_type: 'google_drive' | 'supabase';
      node_name: string;
      project_identifier: string;
      bucket_or_folder_id: string;
      capacity_limit_bytes: number;
      priority: number;
    }
  | { action: 'acknowledge_alert'; alert_id: string }
  | { action: 'sync_folder_permissions'; node_id?: string }
  | { action: 'delete_node'; node_id: string }
  | { action: 'archive_old_submission_versions'; event_id?: string }
  | { action: 'kriti_bridge_readiness' }
  | { action: 'recover_stuck_submissions'; event_id?: string }
  | { action: 'scan_kriti_drive_inbox' }
  | {
      action: 'reconcile_kriti_records';
      dry_run?: boolean;
      rows?: Array<Record<string, unknown>>;
      table?: string;
      bucket?: string;
      event_override?: string;
      round_override?: 'prelims' | 'finals';
      include_partial?: boolean;
    }
  | {
      action: 'attach_drive_inbox_file';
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
    }
  | { action: 'admin_upload_missing_submission' };

const EXTRA_RECOVERY_EXTENSIONS = [
  '.pdf',
  '.doc',
  '.docx',
  '.ppt',
  '.pptx',
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  ...DEFAULT_VIDEO_EXTENSIONS,
];

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: getCorsHeaders(req) });
  }

  try {
    const { adminClient, profile } = await requireAuthorisedProfile(req);
    if (!profile.is_platform_admin) {
      throw new HttpError('Forbidden: Administrator required', 403, 'FORBIDDEN');
    }

    const reqContentType = req.headers.get('content-type') ?? '';
    let formData: FormData | null = null;
    let body: StorageAdminAction;
    if (reqContentType.includes('multipart/form-data')) {
      formData = await req.formData();
      body = {
        action: String(formData.get('action') ?? 'admin_upload_missing_submission'),
      } as StorageAdminAction;
    } else {
      body = (await req.json()) as StorageAdminAction;
    }

    switch (body.action) {
      case 'list_overview': {
        const [{ data: nodes }, { data: config }, { data: alerts }, { data: logs }, { data: files }] =
          await Promise.all([
            adminClient.from('storage_nodes').select('*').order('priority', { ascending: true }),
            adminClient.from('storage_config').select('*').eq('id', 1).maybeSingle(),
            adminClient
              .from('storage_alerts')
              .select('*')
              .order('created_at', { ascending: false })
              .limit(30),
            adminClient
              .from('storage_routing_logs')
              .select('*')
              .order('created_at', { ascending: false })
              .limit(40),
            adminClient
              .from('submission_files')
              .select('id, storage_node_id, original_filename, file_size_bytes, uploaded_at, submission_id')
              .order('uploaded_at', { ascending: false })
              .limit(100),
          ]);

        const secretReadiness: Record<
          string,
          {
            oauthClientConfigured: boolean;
            refreshTokenConfigured: boolean;
            folderEnvConfigured: boolean;
            folderEnvMismatch: boolean;
            supabaseUrlConfigured: boolean;
            supabaseKeyConfigured: boolean;
          }
        > = {};

        for (const n of (nodes ?? []) as StorageNodeRecord[]) {
          const keyUpper = n.node_key.toUpperCase();
          const folderResolution = resolveDriveNodeFolderId(
            n.bucket_or_folder_id,
            Deno.env.get(`STORAGE_${keyUpper}_DRIVE_FOLDER_ID`),
          );
          secretReadiness[n.id] = {
            oauthClientConfigured: Boolean(
              Deno.env.get('GOOGLE_OAUTH_CLIENT_ID') && Deno.env.get('GOOGLE_OAUTH_CLIENT_SECRET'),
            ),
            refreshTokenConfigured: Boolean(Deno.env.get(`STORAGE_${keyUpper}_DRIVE_REFRESH_TOKEN`)),
            folderEnvConfigured: Boolean(folderResolution.folderId),
            folderEnvMismatch: folderResolution.hasEnvMismatch,
            supabaseUrlConfigured: Boolean(Deno.env.get(`STORAGE_${keyUpper}_URL`)),
            supabaseKeyConfigured: Boolean(Deno.env.get(`STORAGE_${keyUpper}_SERVICE_ROLE_KEY`)),
          };
        }

        return jsonResponse({
          nodes: nodes ?? [],
          config,
          alerts: alerts ?? [],
          logs: logs ?? [],
          files: files ?? [],
          secretReadiness,
        });
      }

      case 'activate_node': {
        const { data: node } = await adminClient
          .from('storage_nodes')
          .select('*')
          .eq('id', body.node_id)
          .single();
        if (!node) throw new HttpError('Storage node not found', 404, 'NOT_FOUND');

        const provider = createProviderForNode(node as StorageNodeRecord);
        const health = await provider.checkHealthAndUsage();
        if (!health.healthy) {
          throw new HttpError(
            `Cannot activate node "${node.node_name}": ${health.error ?? 'credentials/health check failed'}`,
            400,
            'NODE_UNHEALTHY',
          );
        }

        await adminClient
          .from('storage_nodes')
          .update({
            is_active: true,
            status: 'active',
            last_usage_check: new Date().toISOString(),
            ...(health.reportedUsedBytes !== undefined
              ? { used_storage_bytes: health.reportedUsedBytes }
              : {}),
          })
          .eq('id', body.node_id);

        await adminClient.from('storage_routing_logs').insert({
          storage_node_id: body.node_id,
          action: 'node_activated',
          details: { actor_id: profile.id },
        });
        await syncDriveFolderPermissions(adminClient, { nodeId: body.node_id }).catch((syncErr) =>
          console.warn('[storage-admin] activate_node folder sync warning:', syncErr),
        );
        return jsonResponse({ success: true }, 200, req);
      }

      case 'deactivate_node': {
        await adminClient
          .from('storage_nodes')
          .update({ is_active: false, status: 'standby' })
          .eq('id', body.node_id);
        await adminClient.from('storage_routing_logs').insert({
          storage_node_id: body.node_id,
          action: 'node_deactivated',
          details: { actor_id: profile.id },
        });
        return jsonResponse({ success: true });
      }

      case 'update_priority': {
        const { data: existing } = await adminClient
          .from('storage_nodes')
          .select('is_active')
          .eq('id', body.node_id)
          .maybeSingle();
        if (existing?.is_active) {
          throw new HttpError('Deactivate the storage node before editing priority.', 409, 'NODE_ACTIVE');
        }
        await adminClient
          .from('storage_nodes')
          .update({ priority: body.priority })
          .eq('id', body.node_id);
        return jsonResponse({ success: true });
      }

      case 'update_node': {
        const { data: existing } = await adminClient
          .from('storage_nodes')
          .select('*')
          .eq('id', body.node_id)
          .maybeSingle();
        if (!existing) throw new HttpError('Storage node not found', 404, 'NOT_FOUND');
        if (existing.is_active) {
          throw new HttpError(
            'Cannot edit an active storage node. Deactivate it first before changing settings.',
            409,
            'NODE_ACTIVE',
          );
        }

        const { error: upErr } = await adminClient
          .from('storage_nodes')
          .update({
            provider_type: body.provider_type,
            node_name: body.node_name.trim(),
            project_identifier: body.project_identifier.trim(),
            bucket_or_folder_id: body.bucket_or_folder_id.trim(),
            capacity_limit_bytes: body.capacity_limit_bytes,
            priority: body.priority,
          })
          .eq('id', body.node_id);
        if (upErr) throw new Error(upErr.message);

        await adminClient.from('storage_routing_logs').insert({
          storage_node_id: body.node_id,
          action: 'node_updated',
          details: { actor_id: profile.id, bucket_or_folder_id: body.bucket_or_folder_id.trim() },
        });
        return jsonResponse({ success: true });
      }

      case 'refresh_usage': {
        const query = adminClient.from('storage_nodes').select('*');
        const [{ data: targetNodes }, { data: totalsData }] = await Promise.all([
          body.node_id ? query.eq('id', body.node_id) : query,
          adminClient.rpc('get_storage_node_byte_totals'),
        ]);

        const trackedByNode = new Map<string, number>();
        if (Array.isArray(totalsData)) {
          for (const row of totalsData as Array<{ storage_node_id: string; total_bytes: number }>) {
            trackedByNode.set(row.storage_node_id, Number(row.total_bytes ?? 0));
          }
        }

        const results = [];
        for (const node of (targetNodes ?? []) as StorageNodeRecord[]) {
          let trackedSum = trackedByNode.get(node.id);
          if (trackedSum === undefined) {
            const { data: trackedFiles } = await adminClient
              .from('submission_files')
              .select('file_size_bytes')
              .eq('storage_node_id', node.id);
            trackedSum = (trackedFiles ?? []).reduce(
              (sum, f) => sum + Number(f.file_size_bytes ?? 0),
              0,
            );
          }

          let health: { healthy: boolean; reportedUsedBytes?: number; error?: string } = {
            healthy: false,
          };
          try {
            const provider = createProviderForNode(node);
            health = await provider.checkHealthAndUsage();
          } catch (err) {
            health = { healthy: false, error: err instanceof Error ? err.message : 'Init failed' };
          }

          const finalUsed = health.reportedUsedBytes ?? trackedSum;
          await adminClient
            .from('storage_nodes')
            .update({
              used_storage_bytes: finalUsed,
              last_usage_check: new Date().toISOString(),
              status: health.healthy ? (node.is_active ? 'active' : 'standby') : 'unavailable',
            })
            .eq('id', node.id);

          results.push({
            node_id: node.id,
            healthy: health.healthy,
            trackedBytes: trackedSum,
            reportedBytes: health.reportedUsedBytes ?? null,
            error: health.error ?? null,
          });
        }
        return jsonResponse({ success: true, results });
      }

      case 'update_thresholds': {
        const { info_threshold_pct, warning_threshold_pct, recommend_threshold_pct, stop_threshold_pct } =
          body;
        if (
          info_threshold_pct >= warning_threshold_pct ||
          warning_threshold_pct >= recommend_threshold_pct ||
          recommend_threshold_pct >= stop_threshold_pct ||
          stop_threshold_pct > 100
        ) {
          throw new HttpError('Thresholds must be strictly increasing and <= 100%', 400, 'INVALID_THRESHOLDS');
        }
        await adminClient
          .from('storage_config')
          .update({
            info_threshold_pct,
            warning_threshold_pct,
            recommend_threshold_pct,
            stop_threshold_pct,
            updated_by: profile.id,
            updated_at: new Date().toISOString(),
          })
          .eq('id', 1);
        return jsonResponse({ success: true });
      }

      case 'register_node': {
        const cleanKey = body.node_key.trim().toLowerCase().replace(/[^a-z0-9_]/g, '_');
        const { data: created, error } = await adminClient
          .from('storage_nodes')
          .insert({
            node_key: cleanKey,
            provider_type: body.provider_type,
            node_name: body.node_name.trim(),
            project_identifier: body.project_identifier.trim(),
            bucket_or_folder_id: body.bucket_or_folder_id.trim(),
            capacity_limit_bytes: body.capacity_limit_bytes,
            priority: body.priority,
            status: 'standby',
            is_active: false,
          })
          .select('*')
          .single();

        if (error) throw new Error(error.message);
        await adminClient.from('storage_routing_logs').insert({
          storage_node_id: created.id,
          action: 'node_registered',
          details: { node_key: cleanKey, actor_id: profile.id },
        });
        return jsonResponse({ success: true, node: created });
      }

      case 'acknowledge_alert': {
        await adminClient
          .from('storage_alerts')
          .update({
            acknowledged: true,
            acknowledged_by: profile.id,
            acknowledged_at: new Date().toISOString(),
          })
          .eq('id', body.alert_id);
        return jsonResponse({ success: true });
      }

      case 'sync_folder_permissions': {
        const summary = await syncDriveFolderPermissions(adminClient, {
          nodeId: body.node_id,
        });
        return jsonResponse(summary, 200, req);
      }

      case 'sync_all_finalist_folders': {
        const [regsRes, subsRes, trackedRes, eventsRes] = await Promise.all([
          adminClient
            .from('event_registrations')
            .select('event_id, profile_id')
            .eq('status', 'active')
            .eq('is_finalist', true),
          adminClient
            .from('submissions')
            .select('event_id, participant_id, submission_round, status')
            .in('status', ['final', 'under_evaluation', 'evaluation_completed']),
          adminClient.from('finalist_drive_folders').select('event_id, submission_round'),
          adminClient.from('events').select('id, name, slug'),
        ]);

        if (regsRes.error) throw new Error(regsRes.error.message);
        if (subsRes.error) throw new Error(subsRes.error.message);

        const finalistKeys = new Set<string>(
          ((regsRes.data ?? []) as Array<{ event_id: string; profile_id: string }>).map(
            (r) => `${r.event_id}:${r.profile_id}`,
          ),
        );
        const targetPairs = new Map<string, { eventId: string; round: 'prelims' | 'finals' }>();

        for (const s of (subsRes.data ?? []) as Array<{
          event_id: string;
          participant_id: string;
          submission_round: string;
        }>) {
          if (!finalistKeys.has(`${s.event_id}:${s.participant_id}`)) continue;
          const round = s.submission_round === 'finals' ? 'finals' : 'prelims';
          targetPairs.set(`${s.event_id}:${round}`, { eventId: String(s.event_id), round });
        }

        for (const tf of (trackedRes.data ?? []) as Array<{
          event_id: string;
          submission_round: string;
        }>) {
          const round = tf.submission_round === 'finals' ? 'finals' : 'prelims';
          targetPairs.set(`${tf.event_id}:${round}`, { eventId: String(tf.event_id), round });
        }

        const eventNameById = new Map<string, string>(
          ((eventsRes.data ?? []) as Array<{ id: string; name: string; slug: string }>).map(
            (ev) => [String(ev.id), ev.name || ev.slug],
          ),
        );

        const warnings: string[] = [];
        const folders: Array<{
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
        }> = [];
        let totalCopiedCount = 0;
        let totalSkippedCount = 0;
        let totalRemovedCount = 0;
        let totalFilesCount = 0;

        for (const target of targetPairs.values()) {
          try {
            const res = await syncFinalistDriveFolder(adminClient, {
              eventId: target.eventId,
              round: target.round,
              actorProfileId: profile.id,
            });
            totalCopiedCount += res.copiedCount;
            totalSkippedCount += res.skippedExistingCount;
            totalRemovedCount += res.removedCount;
            totalFilesCount += res.totalShortlistedFiles;
            folders.push({
              eventId: target.eventId,
              eventName: eventNameById.get(target.eventId) ?? target.eventId,
              round: target.round,
              folderId: res.folderId,
              folderName: res.folderName,
              folderUrl: res.folderUrl,
              copiedCount: res.copiedCount,
              skippedExistingCount: res.skippedExistingCount,
              removedCount: res.removedCount,
              totalShortlistedFiles: res.totalShortlistedFiles,
            });
          } catch (err) {
            const label = eventNameById.get(target.eventId) ?? target.eventId;
            warnings.push(`${label} (${target.round}): ${err instanceof Error ? err.message : 'Sync failed'}`);
          }
        }

        return jsonResponse(
          {
            success: warnings.length === 0,
            foldersSynced: folders.length,
            totalCopiedCount,
            totalSkippedCount,
            totalRemovedCount,
            totalFilesCount,
            warnings,
            folders,
          },
          200,
          req,
        );
      }

      case 'delete_node': {
        if (!body.node_id) {
          throw new HttpError('Missing node_id', 400, 'BAD_REQUEST');
        }
        const { data: node, error: fetchErr } = await adminClient
          .from('storage_nodes')
          .select('*')
          .eq('id', body.node_id)
          .maybeSingle();
        if (fetchErr) throw new Error(fetchErr.message);
        if (!node) {
          throw new HttpError('Storage node not found', 404, 'NOT_FOUND');
        }
        if (node.is_active) {
          throw new HttpError(
            'Deactivate this storage node before removing it.',
            400,
            'NODE_ACTIVE',
          );
        }

        const { count: fileCount, error: countErr } = await adminClient
          .from('submission_files')
          .select('id', { count: 'exact', head: true })
          .eq('storage_node_id', body.node_id);
        if (countErr) throw new Error(countErr.message);
        if ((fileCount ?? 0) > 0) {
          throw new HttpError(
            `Cannot remove "${node.node_name}" because ${fileCount} stored submission file(s) still reference it.`,
            409,
            'NODE_HAS_FILES',
          );
        }

        const { error: delErr } = await adminClient
          .from('storage_nodes')
          .delete()
          .eq('id', body.node_id);
        if (delErr) throw new Error(delErr.message);

        await adminClient.from('storage_routing_logs').insert({
          storage_node_id: null,
          action: 'node_deleted',
          details: {
            deleted_node_id: body.node_id,
            node_key: node.node_key,
            node_name: node.node_name,
            actor_id: profile.id,
          },
        });
        return jsonResponse({ success: true }, 200, req);
      }

      case 'archive_old_submission_versions': {
        const summary = await sweepAllSupersededDriveFiles(adminClient, {
          eventId: body.event_id,
        });
        await adminClient.from('audit_logs').insert({
          actor_profile_id: profile.id,
          action: 'archive_old_submission_versions',
          entity_type: 'storage',
          event_id: body.event_id ?? null,
          metadata: summary,
        });
        return jsonResponse({ success: true, ...summary }, 200, req);
      }

      case 'kriti_bridge_readiness': {
        const [eventsRes, subsRes, filesRes, auditRes, regsRes] = await Promise.all([
          adminClient
            .from('events')
            .select('id, name, slug, status, round_mode, submission_type, accepted_extensions, max_file_size_bytes, video_max_file_size_bytes, finals_accepted_extensions, finals_max_file_size_bytes, finals_video_max_file_size_bytes'),
          adminClient
            .from('submissions')
            .select('id, event_id, participant_id, submission_round, status, external_ref, external_source, submitted_at, created_at'),
          adminClient
            .from('submission_files')
            .select('submission_id, is_current, file_slot'),
          adminClient
            .from('audit_logs')
            .select('id, action, event_id, created_at, metadata')
            .in('action', ['kriti_ingest', 'kriti_ingest_error', 'kriti_ingest_withdraw', 'admin_recover_submission'])
            .order('created_at', { ascending: false })
            .limit(40),
          adminClient
            .from('event_registrations')
            .select('event_id, profile_id, status, registration_source, team_name, participant:profiles!event_registrations_profile_id_fkey(id, full_name, email, college)')
            .eq('status', 'active'),
        ]);

        if (eventsRes.error) throw new Error(eventsRes.error.message);
        if (subsRes.error) throw new Error(subsRes.error.message);

        const activeFilesBySub = new Map<string, number>();
        for (const f of filesRes.data ?? []) {
          if (f.is_current) {
            const k = String(f.submission_id);
            activeFilesBySub.set(k, (activeFilesBySub.get(k) ?? 0) + 1);
          }
        }

        const submittedParticipantKeys = new Set<string>();
        const countByEvent = new Map<
          string,
          { total: number; prelims: number; finals: number; uploading: number; recoverableUploading: number; kriti: number }
        >();
        for (const s of subsRes.data ?? []) {
          const evId = String(s.event_id);
          if (s.status !== 'archived' && s.status !== 'uploading' && s.participant_id) {
            submittedParticipantKeys.add(`${evId}::${String(s.participant_id)}`);
          }
          const entry = countByEvent.get(evId) ?? {
            total: 0,
            prelims: 0,
            finals: 0,
            uploading: 0,
            recoverableUploading: 0,
            kriti: 0,
          };
          if (s.status !== 'archived' && s.status !== 'uploading') entry.total += 1;
          if (s.submission_round === 'finals' && s.status !== 'archived' && s.status !== 'uploading') entry.finals += 1;
          if (s.submission_round !== 'finals' && s.status !== 'archived' && s.status !== 'uploading') entry.prelims += 1;
          if (s.status === 'uploading') {
            entry.uploading += 1;
            if ((activeFilesBySub.get(String(s.id)) ?? 0) > 0) entry.recoverableUploading += 1;
          }
          if (s.external_source === 'kriti') entry.kriti += 1;
          countByEvent.set(evId, entry);
        }

        const eventById = new Map((eventsRes.data ?? []).map((e) => [String(e.id), e]));
        const missingDelegateRegistrations: Array<{
          event_id: string;
          event_name: string;
          event_slug: string;
          profile_id: string;
          full_name: string;
          email: string;
          college: string | null;
          registration_source: string;
          team_name: string | null;
        }> = [];
        for (const reg of (regsRes.data ?? []) as Array<Record<string, unknown>>) {
          const evId = String(reg.event_id ?? '');
          const pid = String(reg.profile_id ?? '');
          const ev = eventById.get(evId);
          if (!ev || !pid || submittedParticipantKeys.has(`${evId}::${pid}`)) continue;
          const pRaw = Array.isArray(reg.participant) ? reg.participant[0] : reg.participant;
          const p = (pRaw ?? {}) as Record<string, unknown>;
          missingDelegateRegistrations.push({
            event_id: evId,
            event_name: String(ev.name ?? ''),
            event_slug: String(ev.slug ?? ''),
            profile_id: pid,
            full_name: String(p.full_name ?? ''),
            email: String(p.email ?? ''),
            college: p.college ? String(p.college) : null,
            registration_source: String(reg.registration_source ?? 'manual'),
            team_name: reg.team_name ? String(reg.team_name) : null,
          });
        }
        missingDelegateRegistrations.sort((a, b) =>
          (b.registration_source === 'import' ? 1 : 0) - (a.registration_source === 'import' ? 1 : 0) ||
          a.event_name.localeCompare(b.event_name) ||
          a.full_name.localeCompare(b.full_name),
        );

        return jsonResponse(
          {
            success: true,
            secrets: {
              kriti_ingest_secret: Boolean(Deno.env.get('KRITI_INGEST_SECRET')?.trim()),
              kriti_drive_folder_id: Boolean(Deno.env.get('KRITI_DRIVE_FOLDER_ID')?.trim()),
              kriti_supabase_url: Boolean(Deno.env.get('KRITI_SUPABASE_URL')?.trim()),
              kriti_supabase_key: Boolean(
                (Deno.env.get('KRITI_SUPABASE_SERVICE_ROLE_KEY') || Deno.env.get('KRITI_SUPABASE_KEY'))?.trim(),
              ),
              kriti_drive_node_key: (Deno.env.get('KRITI_DRIVE_NODE_KEY') ?? 'node_a').trim(),
            },
            events: (eventsRes.data ?? []).map((ev) => ({
              id: ev.id,
              name: ev.name,
              slug: ev.slug,
              status: ev.status,
              round_mode: ev.round_mode,
              counts: countByEvent.get(String(ev.id)) ?? {
                total: 0,
                prelims: 0,
                finals: 0,
                uploading: 0,
                recoverableUploading: 0,
                kriti: 0,
              },
            })),
            missing_delegate_registrations: missingDelegateRegistrations.slice(0, 200),
            recent_logs: auditRes.data ?? [],
          },
          200,
          req,
        );
      }

      case 'recover_stuck_submissions': {
        let query = adminClient.from('submissions').select('*').eq('status', 'uploading');
        if (body.event_id) query = query.eq('event_id', body.event_id);
        const { data: stuckRows, error: stuckErr } = await query;
        if (stuckErr) throw new Error(stuckErr.message);

        const recovered: string[] = [];
        const skippedEmpty: string[] = [];

        for (const sub of stuckRows ?? []) {
          const { data: files } = await adminClient
            .from('submission_files')
            .select('object_path_or_file_id, drive_preview_url, file_slot')
            .eq('submission_id', sub.id)
            .eq('is_current', true);

          if (!files || files.length === 0) {
            skippedEmpty.push(String(sub.id));
            continue;
          }
          const primaryFile = files.find((f) => f.file_slot === 'primary') ?? files[0];
          const { error: updErr } = await adminClient
            .from('submissions')
            .update({
              status: 'final',
              is_locked: true,
              upload_started_at: null,
              drive_file_id: sub.drive_file_id ?? primaryFile.object_path_or_file_id,
              drive_url: sub.drive_url ?? primaryFile.drive_preview_url,
            })
            .eq('id', sub.id)
            .eq('status', 'uploading');

          if (!updErr) recovered.push(String(sub.id));
        }

        if (recovered.length > 0) {
          await adminClient.from('audit_logs').insert({
            actor_profile_id: profile.id,
            action: 'recover_stuck_submissions',
            entity_type: 'submission',
            event_id: body.event_id ?? null,
            metadata: { recovered_ids: recovered, skipped_empty_ids: skippedEmpty },
          });
        }

        return jsonResponse(
          { success: true, recovered_count: recovered.length, skipped_empty_count: skippedEmpty.length },
          200,
          req,
        );
      }

      case 'scan_kriti_drive_inbox': {
        const kritiFolderId = (Deno.env.get('KRITI_DRIVE_FOLDER_ID') ?? '').trim();
        const preferredKey = (Deno.env.get('KRITI_DRIVE_NODE_KEY') ?? 'node_a').trim() || 'node_a';
        const { data: driveNodes } = await adminClient
          .from('storage_nodes')
          .select('*')
          .eq('provider_type', 'google_drive')
          .neq('status', 'retired')
          .order('is_active', { ascending: false })
          .order('priority', { ascending: true });

        const [filesRes, subsRes] = await Promise.all([
          adminClient.from('submission_files').select('object_path_or_file_id').not('object_path_or_file_id', 'is', null),
          adminClient.from('submissions').select('drive_file_id').not('drive_file_id', 'is', null),
        ]);
        const trackedIds = new Set<string>();
        for (const r of filesRes.data ?? []) {
          if (r.object_path_or_file_id) trackedIds.add(String(r.object_path_or_file_id));
        }
        for (const s of subsRes.data ?? []) {
          if (s.drive_file_id) trackedIds.add(String(s.drive_file_id));
        }

        const seenFileIds = new Set<string>();
        const scannedAll: Array<{
          id: string;
          name: string;
          mimeType: string;
          size: number;
          folderPath: string;
          parents: string[];
          createdTime: string | null;
          previewUrl: string;
          source_node_id: string;
          source_node_key: string;
          source_node_name: string;
        }> = [];
        const scannedNodeKeys: string[] = [];

        for (const rawNode of (driveNodes ?? []) as StorageNodeRecord[]) {
          let provider: GoogleDriveStorageProvider;
          try {
            provider = new GoogleDriveStorageProvider(rawNode);
          } catch {
            continue;
          }
          scannedNodeKeys.push(rawNode.node_key);
          const rootFolder = resolveDriveNodeFolderId(
            rawNode.bucket_or_folder_id,
            Deno.env.get(`STORAGE_${rawNode.node_key.toUpperCase()}_DRIVE_FOLDER_ID`),
          ).folderId;

          const foldersToScan = Array.from(
            new Set([
              ...(rawNode.node_key === preferredKey && kritiFolderId ? [kritiFolderId] : []),
              ...(rootFolder ? [rootFolder] : []),
            ]),
          );

          for (const targetFolder of foldersToScan) {
            try {
              const items = await provider.scanFolderTree(targetFolder, 3);
              for (const item of items) {
                if (seenFileIds.has(item.id)) continue;
                seenFileIds.add(item.id);
                scannedAll.push({
                  ...item,
                  folderPath: `[${rawNode.node_key}] ${item.folderPath}`,
                  source_node_id: rawNode.id,
                  source_node_key: rawNode.node_key,
                  source_node_name: rawNode.node_name,
                });
              }
            } catch {
              // Ignore inaccessible folder on individual node scan
            }
          }
        }

        const untracked = filterUntrackedDriveFiles(scannedAll, trackedIds);
        return jsonResponse(
          {
            success: true,
            configured: scannedNodeKeys.length > 0,
            node_key: scannedNodeKeys.join(', ') || preferredKey,
            folder_id: kritiFolderId || null,
            total_files: scannedAll.length,
            tracked_count: scannedAll.length - untracked.length,
            untracked_files: untracked,
          },
          200,
          req,
        );
      }

      case 'reconcile_kriti_records': {
        const dryRun = body.dry_run !== false;
        const ingestSecret = (Deno.env.get('KRITI_INGEST_SECRET') ?? '').trim();
        const supabaseUrl = (Deno.env.get('SUPABASE_URL') ?? '').trim();
        if (!dryRun && (!ingestSecret || !supabaseUrl)) {
          throw new HttpError(
            'KRITI_INGEST_SECRET must be set to replay submissions into ingest-submission.',
            503,
            'INGEST_NOT_CONFIGURED',
          );
        }

        const kritiUrl = (Deno.env.get('KRITI_SUPABASE_URL') ?? '').trim();
        const kritiKey = (
          Deno.env.get('KRITI_SUPABASE_SERVICE_ROLE_KEY') ??
          Deno.env.get('KRITI_SUPABASE_KEY') ??
          ''
        ).trim();
        const extClient =
          kritiUrl && kritiKey
            ? createClient(kritiUrl, kritiKey, {
                auth: { autoRefreshToken: false, persistSession: false },
              })
            : null;

        let sourceRows = Array.isArray(body.rows) ? body.rows : [];
        if (sourceRows.length === 0) {
          if (!extClient) {
            throw new HttpError(
              'Provide rows via JSON/CSV upload or configure KRITI_SUPABASE_URL & KRITI_SUPABASE_SERVICE_ROLE_KEY.',
              400,
              'SOURCE_NOT_CONFIGURED',
            );
          }
          const tableName = (body.table ?? 'submissions').trim();
          const { data: extData, error: extErr } = await extClient.from(tableName).select('*').limit(1000);
          if (extErr) throw new Error(`External KRITI query failed (${tableName}): ${extErr.message}`);
          sourceRows = (extData ?? []) as Array<Record<string, unknown>>;
        }

        const defaultBucket = (body.bucket ?? 'submissions').trim();
        const normalized = sourceRows.map((raw) => {
          const patched = {
            ...raw,
            ...(body.event_override ? { event_key: body.event_override } : {}),
            ...(body.round_override ? { round: body.round_override } : {}),
          };
          return normalizeKritiCandidateRow(patched, { defaultBucket });
        });

        const [evRes, subRes, sfRes] = await Promise.all([
          adminClient.from('events').select('id, name, slug'),
          adminClient
            .from('submissions')
            .select(
              'id, event_id, submission_round, status, blind_code, external_ref, participant:profiles!submissions_participant_id_fkey(email)',
            ),
          adminClient.from('submission_files').select('submission_id, is_current'),
        ]);
        if (evRes.error) throw new Error(evRes.error.message);
        if (subRes.error) throw new Error(subRes.error.message);

        const currentCountBySub = new Map<string, number>();
        for (const sf of sfRes.data ?? []) {
          if (sf.is_current) {
            const id = String(sf.submission_id);
            currentCountBySub.set(id, (currentCountBySub.get(id) ?? 0) + 1);
          }
        }

        const centralSubs = (subRes.data ?? []).map((s) => {
          const p = Array.isArray(s.participant) ? s.participant[0] : s.participant;
          return {
            id: s.id,
            event_id: s.event_id,
            submission_round: s.submission_round,
            status: s.status,
            blind_code: s.blind_code,
            external_ref: s.external_ref,
            participant_email: p?.email ?? '',
            current_file_count: currentCountBySub.get(String(s.id)) ?? 0,
          };
        });

        const diffs = diffKritiSubmissionsAgainstCentral(
          normalized,
          centralSubs,
          (evRes.data ?? []) as Array<{ id: string; name: string; slug: string }>,
        );

        if (dryRun) {
          return jsonResponse(
            {
              success: true,
              dry_run: true,
              total: diffs.length,
              summary: {
                synced: diffs.filter((d) => d.status === 'synced').length,
                missing: diffs.filter((d) => d.status === 'missing').length,
                partial_missing_extras: diffs.filter((d) => d.status === 'partial_missing_extras').length,
                stuck_uploading: diffs.filter((d) => d.status === 'stuck_uploading').length,
                event_unmatched: diffs.filter((d) => d.status === 'event_unmatched').length,
                invalid_source_row: diffs.filter((d) => d.status === 'invalid_source_row').length,
              },
              items: diffs,
            },
            200,
            req,
          );
        }

        const targets = diffs.filter(
          (d) =>
            d.status === 'missing' ||
            d.status === 'stuck_uploading' ||
            (body.include_partial !== false && d.status === 'partial_missing_extras'),
        );

        const replayed: Array<{ external_ref: string; ok: boolean; error?: string; blind_code?: string }> = [];
        for (const item of targets) {
          const c = item.candidate;
          const resolvedFiles = [...c.files];

          for (const ref of c.storageObjectRefs) {
            if (!extClient) {
              replayed.push({
                external_ref: c.externalRef,
                ok: false,
                error: `Storage path "${ref.storage_path}" requires KRITI_SUPABASE_URL & key to sign URL.`,
              });
              break;
            }
            const { data: signed, error: signErr } = await extClient.storage
              .from(ref.bucket)
              .createSignedUrl(ref.storage_path, 900);
            if (signErr || !signed?.signedUrl) {
              replayed.push({
                external_ref: c.externalRef,
                ok: false,
                error: `Failed signing "${ref.storage_path}": ${signErr?.message ?? 'no URL'}`,
              });
              continue;
            }
            resolvedFiles.push({
              item_key: ref.item_key,
              filename: ref.filename,
              mime: ref.mime,
              bytes: ref.bytes,
              sha256: ref.sha256,
              url: signed.signedUrl,
            });
          }

          if (c.storageObjectRefs.length > 0 && resolvedFiles.length === c.files.length) {
            continue;
          }

          const payload = {
            external_ref: c.externalRef,
            external_source: 'kriti',
            event_key: item.matchedEvent?.slug ?? c.eventKey,
            round: c.round,
            action: c.action,
            submitted_at: c.submittedAt,
            title: c.title,
            participant: c.participant,
            team: c.team,
            texts: c.texts,
            files: resolvedFiles,
          };

          const rawBody = JSON.stringify(payload);
          const timestamp = String(Math.floor(Date.now() / 1000));
          const signature = await signHmac(ingestSecret, timestamp, rawBody);

          const ingestResp = await fetch(`${supabaseUrl}/functions/v1/ingest-submission`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-kriti-timestamp': timestamp,
              'x-kriti-signature': signature,
            },
            body: rawBody,
          });
          const ingestJson = (await ingestResp.json().catch(() => ({}))) as {
            ok?: boolean;
            error?: string;
            blind_code?: string;
          };
          replayed.push({
            external_ref: c.externalRef,
            ok: ingestResp.ok && Boolean(ingestJson.ok),
            blind_code: ingestJson.blind_code,
            error: ingestResp.ok ? undefined : ingestJson.error ?? `HTTP ${ingestResp.status}`,
          });
        }

        return jsonResponse(
          {
            success: true,
            dry_run: false,
            attempted: replayed.length,
            succeeded: replayed.filter((r) => r.ok).length,
            failed: replayed.filter((r) => !r.ok).length,
            results: replayed,
          },
          200,
          req,
        );
      }

      case 'attach_drive_inbox_file':
      case 'admin_upload_missing_submission': {
        const isMultipart = body.action === 'admin_upload_missing_submission';
        const getField = (name: string) =>
          isMultipart ? String(formData?.get(name) ?? '').trim() : String((body as Record<string, unknown>)[name] ?? '').trim();

        const eventId = getField('event_id');
        const round = getField('round') === 'finals' ? 'finals' : 'prelims';
        const participantEmail = getField('participant_email').toLowerCase();
        const participantName = getField('participant_name') || participantEmail.split('@')[0];
        const college = getField('college');
        const rawTitle = getField('title');

        if (!eventId || !participantEmail) {
          throw new HttpError('Event and delegate email are required.', 400, 'BAD_REQUEST');
        }

        const { data: ev, error: evErr } = await adminClient
          .from('events')
          .select('*')
          .eq('id', eventId)
          .single();
        if (evErr || !ev) throw new HttpError('Event not found', 404, 'EVENT_NOT_FOUND');

        const { data: prof, error: profErr } = await adminClient
          .from('profiles')
          .upsert(
            {
              email: participantEmail,
              full_name: participantName,
              is_active: true,
              ...(college ? { college } : {}),
            },
            { onConflict: 'email' },
          )
          .select('*')
          .single();
        if (profErr || !prof) throw new Error(`Profile upsert failed: ${profErr?.message ?? 'no row'}`);

        await adminClient.from('event_registrations').upsert(
          {
            event_id: eventId,
            profile_id: prof.id,
            registration_source: 'import',
            status: 'active',
          },
          { onConflict: 'event_id,profile_id' },
        );

        const { data: existingSub } = await adminClient
          .from('submissions')
          .select('*')
          .eq('event_id', eventId)
          .eq('participant_id', prof.id)
          .eq('submission_round', round)
          .maybeSingle();

        const blindCode = existingSub?.blind_code ?? (await generateUniqueEventBlindCode(adminClient, eventId));
        const version = existingSub ? Number(existingSub.submission_version ?? 1) + 1 : 1;
        const resolvedTitle = rawTitle || existingSub?.title || `Submission ${blindCode}`;
        const eventFolderName = sanitizeStorageSegment(String(ev.name || ev.slug), String(ev.slug));

        const itemsToStore: Array<{
          role: 'primary' | 'extra';
          slotId: string;
          slotHeading: string | null;
          filename: string;
          extension: string;
          mime: string;
          sha256: string;
          bytesCount: number;
          bytes?: Uint8Array;
          driveFileId?: string;
          sourceNodeId?: string;
        }> = [];

        if (isMultipart) {
          if (!formData) throw new HttpError('Missing multipart form payload', 400, 'BAD_REQUEST');
          const primaryFile = formData.get('primary_file');
          if (!(primaryFile instanceof File) || primaryFile.size === 0) {
            throw new HttpError('Please choose a primary submission file to upload.', 400, 'FILE_REQUIRED');
          }
          const pBytes = new Uint8Array(await primaryFile.arrayBuffer());
          const pVal = await validateDocumentBytes(
            pBytes,
            primaryFile.name,
            primaryFile.type,
            EXTRA_RECOVERY_EXTENSIONS,
            200 * 1024 * 1024,
          );
          itemsToStore.push({
            role: 'primary',
            slotId: 'primary',
            slotHeading: null,
            filename: primaryFile.name,
            extension: pVal.extension,
            mime: pVal.mimeType,
            sha256: pVal.sha256,
            bytesCount: pBytes.length,
            bytes: pBytes,
          });

          const extraFile = formData.get('extra_file');
          const extraLabel = String(formData.get('extra_heading') ?? 'Attestation').trim() || 'Attestation';
          if (extraFile instanceof File && extraFile.size > 0) {
            const eBytes = new Uint8Array(await extraFile.arrayBuffer());
            const eVal = await validateDocumentBytes(
              eBytes,
              extraFile.name,
              extraFile.type,
              EXTRA_RECOVERY_EXTENSIONS,
              100 * 1024 * 1024,
            );
            itemsToStore.push({
              role: 'extra',
              slotId: normalizeExtraSlotId(extraLabel),
              slotHeading: humanizeExtraSlotHeading(extraLabel),
              filename: extraFile.name,
              extension: eVal.extension,
              mime: eVal.mimeType,
              sha256: eVal.sha256,
              bytesCount: eBytes.length,
              bytes: eBytes,
            });
          }
        } else {
          const attach = body as {
            drive_file_id: string;
            source_node_id?: string;
            filename?: string;
            mime_type?: string;
          };
          if (!attach.drive_file_id) throw new HttpError('Missing drive_file_id', 400, 'BAD_REQUEST');
          const { data: srcNodes } = await adminClient
            .from('storage_nodes')
            .select('*')
            .eq('provider_type', 'google_drive')
            .neq('status', 'retired');
          const candidateSrc = (srcNodes ?? []).find((n) => n.id === attach.source_node_id) ?? (srcNodes ?? [])[0];
          if (!candidateSrc) throw new HttpError('Source Drive node not found', 404, 'NODE_NOT_FOUND');

          const srcProv = new GoogleDriveStorageProvider(candidateSrc as StorageNodeRecord);
          const inspected = await srcProv.inspectDriveSource(attach.drive_file_id);
          if (!inspected) throw new HttpError('Drive file could not be read', 404, 'FILE_UNAVAILABLE');
          const fname = attach.filename || inspected.meta.name || 'submission.bin';
          const extMatch = fname.toLowerCase().match(/(\.[a-z0-9]{1,8})$/);
          const ext = extMatch ? extMatch[1] : '.pdf';
          let fileBytes: Uint8Array | undefined;
          if (inspected.meta.size <= 50 * 1024 * 1024) {
            fileBytes = await srcProv.downloadObjectBytes(attach.drive_file_id);
          }
          itemsToStore.push({
            role: 'primary',
            slotId: 'primary',
            slotHeading: null,
            filename: fname,
            extension: ext,
            mime: attach.mime_type || inspected.meta.mimeType || 'application/octet-stream',
            sha256: '',
            bytesCount: inspected.meta.size,
            bytes: fileBytes,
            driveFileId: attach.drive_file_id,
            sourceNodeId: candidateSrc.id,
          });
        }

        const totalIncoming = itemsToStore.reduce((sum, i) => sum + i.bytesCount, 0);
        const { node: destNode, provider: destProvider, thresholds } = await selectRoutableStorageNode(
          adminClient,
          totalIncoming,
        );

        let submissionId = existingSub?.id as string | undefined;
        if (submissionId) {
          await adminClient
            .from('submissions')
            .update({
              status: 'final',
              is_locked: true,
              submission_version: version,
              title: resolvedTitle,
              submission_round: round,
              external_source: existingSub.external_source ?? 'kriti',
              upload_started_at: null,
            })
            .eq('id', submissionId);
        } else {
          const { data: insSub, error: insSubErr } = await adminClient
            .from('submissions')
            .insert({
              event_id: eventId,
              participant_id: prof.id,
              submission_round: round,
              title: resolvedTitle,
              blind_code: blindCode,
              status: 'final',
              submission_version: 1,
              is_locked: true,
              external_source: 'kriti',
              submitted_at: new Date().toISOString(),
            })
            .select('id')
            .single();
          if (insSubErr || !insSub) throw new Error(insSubErr?.message ?? 'Insert submission failed');
          submissionId = insSub.id;
        }

        const existingNames = await collectSiblingSubmissionNames(adminClient, eventId, round, submissionId);
        const storedRows: Array<{
          item: (typeof itemsToStore)[number];
          nodeId: string;
          storageNode: StorageNodeRecord;
          result: { objectPathOrFileId: string; bucketOrFolderId: string; previewUrl: string | null; sizeBytes: number };
        }> = [];

        for (const item of itemsToStore) {
          const blindFilename = buildSubmissionFilename({
            title: resolvedTitle,
            delegateName: participantName,
            college,
            version,
            extension: item.extension,
            blindCode,
            existingTitles: existingNames,
          });

          let targetNodeId = destNode.id;
          let targetStorageNode: StorageNodeRecord = destNode;
          let uploaded: { objectPathOrFileId: string; bucketOrFolderId: string; previewUrl: string | null; sizeBytes: number };

          if (item.bytes) {
            uploaded = await destProvider.uploadBlindDocument({
              eventSlug: String(ev.slug),
              eventFolderName,
              submissionRound: round,
              subfolderName: item.role === 'extra' ? item.slotHeading ?? undefined : undefined,
              blindFilename,
              mimeType: item.mime,
              bytes: item.bytes,
            });
          } else {
            const { data: srcRow } = await adminClient
              .from('storage_nodes')
              .select('*')
              .eq('id', item.sourceNodeId!)
              .single();
            const srcProv = new GoogleDriveStorageProvider(srcRow as StorageNodeRecord);
            uploaded = await srcProv.copyBlindDocumentFromDrive({
              eventSlug: String(ev.slug),
              eventFolderName,
              submissionRound: round,
              blindFilename,
              sourceFileId: item.driveFileId!,
            });
            targetNodeId = srcRow.id;
            targetStorageNode = srcRow as StorageNodeRecord;
          }
          storedRows.push({
            item,
            nodeId: targetNodeId,
            storageNode: targetStorageNode,
            result: uploaded,
          });
        }

        const extraItems = storedRows.filter((r) => r.item.role === 'extra');
        if (extraItems.length > 0) {
          const merged = mergeKritiExtraSlotsIntoEventConfig({
            existingSlots: ev.extra_upload_slots,
            existingExtraEnabled: Boolean(ev.extra_upload_enabled),
            round,
            incomingExtras: extraItems.map((ex) => ({
              slotId: ex.item.slotId,
              heading: ex.item.slotHeading ?? ex.item.slotId,
              extension: ex.item.extension,
              maxBytes: ex.item.bytesCount,
            })),
          });
          if (merged.needsUpdate) {
            await adminClient
              .from('events')
              .update({
                extra_upload_slots: merged.updatedSlots,
                extra_upload_enabled: merged.extraUploadEnabled,
              })
              .eq('id', eventId);
          }
        }

        await adminClient.from('submission_files').update({ is_current: false }).eq('submission_id', submissionId);
        for (const r of storedRows) {
          const { error: sfErr } = await adminClient.from('submission_files').insert({
            submission_id: submissionId,
            storage_node_id: r.nodeId,
            file_slot: r.item.role,
            file_slot_key: r.item.role === 'primary' ? 'primary' : r.item.slotId,
            slot_heading: r.item.role === 'primary' ? null : r.item.slotHeading,
            submission_version: version,
            bucket_or_folder_id: r.result.bucketOrFolderId,
            object_path_or_file_id: r.result.objectPathOrFileId,
            drive_preview_url: r.result.previewUrl,
            original_filename: r.item.filename,
            mime_type: r.item.mime,
            file_size_bytes: Math.max(1, r.result.sizeBytes),
            sha256_checksum: r.item.sha256,
            structured_status: 'not_applicable',
            extraction_version: 1,
            is_current: true,
          });
          if (sfErr) throw new Error(sfErr.message);
        }

        const primaryStored = storedRows.find((r) => r.item.role === 'primary') ?? storedRows[0];
        await adminClient
          .from('submissions')
          .update({
            drive_file_id: primaryStored.result.objectPathOrFileId,
            drive_url: primaryStored.result.previewUrl,
          })
          .eq('id', submissionId);

        await recordUploadUsageAndThresholds(adminClient, destNode, submissionId!, totalIncoming, thresholds);
        if (version > 1) {
          await archiveSupersededSubmissionFiles({
            adminClient,
            submissionId: submissionId!,
            event: { slug: String(ev.slug), name: String(ev.name) },
            submissionRound: round,
            keepFileIds: storedRows.map((s) => s.result.objectPathOrFileId),
          }).catch(() => undefined);
        }

        for (const s of storedRows) {
          if (s.result.bucketOrFolderId) {
            await syncDriveFolderPermissions(adminClient, {
              nodeId: s.nodeId,
              eventId,
              folderId: s.result.bucketOrFolderId,
            }).catch(() => undefined);
          }
        }

        await adminClient.from('audit_logs').insert({
          actor_profile_id: profile.id,
          action: 'admin_recover_submission',
          entity_type: 'submission',
          entity_id: submissionId,
          event_id: eventId,
          metadata: {
            delegate_email: participantEmail,
            blind_code: blindCode,
            node_id: primaryStored.nodeId,
            mode: isMultipart ? 'admin_upload' : 'drive_inbox_attach',
          },
        });

        const warmRecoveredTask = Promise.all(
          storedRows.map((r) =>
            warmSubmissionFilePreviewCache({
              adminClient,
              submissionId: submissionId!,
              fileSlot: r.item.role,
              fileSlotKey: r.item.role === 'primary' ? 'primary' : r.item.slotId,
              submissionVersion: version,
              driveFileId: r.result.objectPathOrFileId,
              originalFilename: r.item.filename,
              storageNode: r.storageNode,
              preloadedBytes: r.item.bytes ?? undefined,
            }),
          ),
        ).catch(() => undefined);
        if (typeof EdgeRuntime !== 'undefined') {
          EdgeRuntime.waitUntil(warmRecoveredTask);
        }

        return jsonResponse(
          { success: true, submission_id: submissionId, blind_code: blindCode, node_key: destNode.node_key },
          200,
          req,
        );
      }

      default:
        throw new HttpError('Unsupported action', 400, 'UNSUPPORTED_ACTION');
    }
  } catch (err) {
    if (err instanceof HttpError) {
      return errorResponse(err.message, err.status, err.code, req);
    }
    return errorResponse(
      err instanceof Error ? err.message : 'Storage admin error',
      500,
      'INTERNAL_ERROR',
      req,
    );
  }
});

