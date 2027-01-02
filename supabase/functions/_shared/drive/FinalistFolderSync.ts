import {
  buildSubmissionFilename,
  formatDelegateCollegeStem,
  formatRoundMasterFolder,
  sanitizeStorageSegment,
} from '../filename.ts';
import { resolveDriveNodeFolderId, StorageNodeRecord } from '../storage/StorageProvider.ts';
import { GoogleDriveClient } from './GoogleDriveClient.ts';

export interface FinalistDriveClientLike {
  ensureSubfolder(parentId: string, folderName: string): Promise<string>;
  findFileMetadata(fileId: string): Promise<{
    id: string;
    name: string;
    mimeType: string;
    size: number;
    parents: string[];
    trashed: boolean;
  } | null>;
  copyFile(
    sourceFileId: string,
    parentFolderId: string,
    name: string,
  ): Promise<{ id: string; name: string; mimeType: string; size: number; sha256: string | null }>;
  downloadFileBytes(fileId: string): Promise<Uint8Array>;
  uploadFile(
    parentFolderId: string,
    filename: string,
    mimeType: string,
    bytes: Uint8Array,
  ): Promise<{ id: string; name: string; mimeType: string; size: number }>;
  deleteFile(fileId: string): Promise<void>;
  setAnyoneReaderPermission(fileId: string): Promise<void>;
}

export interface SyncFinalistDriveFolderResult {
  folderId: string;
  folderName: string;
  folderUrl: string;
  nodeName: string;
  copiedCount: number;
  skippedExistingCount: number;
  removedCount: number;
  totalShortlistedFiles: number;
  anyoneShared: boolean;
}

export interface SyncFinalistDriveFolderOptions {
  eventId: string;
  round?: 'prelims' | 'finals';
  actorProfileId?: string | null;
  envGet?: (key: string) => string | undefined;
  createDriveClient?: (node: StorageNodeRecord, refreshToken: string) => FinalistDriveClientLike;
}

function defaultEnvGet(key: string): string | undefined {
  const denoEnv = (
    globalThis as { Deno?: { env?: { get?: (k: string) => string | undefined } } }
  ).Deno?.env;
  return denoEnv?.get?.(key);
}

function extractExtension(filename?: string | null): string {
  const clean = (filename ?? '').trim();
  const dot = clean.lastIndexOf('.');
  if (dot <= 0 || dot === clean.length - 1) return '';
  return clean.slice(dot).toLowerCase();
}

export async function syncFinalistDriveFolder(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adminClient: any,
  options: SyncFinalistDriveFolderOptions,
): Promise<SyncFinalistDriveFolderResult> {
  const round: 'prelims' | 'finals' = options.round === 'finals' ? 'finals' : 'prelims';
  const envGet = options.envGet ?? defaultEnvGet;
  const makeDriveClient =
    options.createDriveClient ??
    ((_node: StorageNodeRecord, refreshToken: string) => new GoogleDriveClient(refreshToken));

  const [eventRes, regRes, subRes, nodesRes, existingFolderRes, existingCopiesRes] =
    await Promise.all([
      adminClient.from('events').select('id, name, slug').eq('id', options.eventId).maybeSingle(),
      adminClient
        .from('event_registrations')
        .select('profile_id, is_finalist, finalist_published')
        .eq('event_id', options.eventId)
        .eq('status', 'active')
        .eq('is_finalist', true),
      adminClient
        .from('submissions')
        .select('id, participant_id, title, blind_code, status, submission_round, submitted_at')
        .eq('event_id', options.eventId)
        .eq('submission_round', round)
        .in('status', ['final', 'under_evaluation', 'evaluation_completed']),
      adminClient
        .from('storage_nodes')
        .select('id, node_key, provider_type, node_name, project_identifier, bucket_or_folder_id, status, priority, capacity_limit_bytes, used_storage_bytes, is_active')
        .eq('provider_type', 'google_drive')
        .order('priority', { ascending: true }),
      adminClient
        .from('finalist_drive_folders')
        .select('*')
        .eq('event_id', options.eventId)
        .eq('submission_round', round)
        .maybeSingle(),
      adminClient
        .from('finalist_drive_copies')
        .select('*')
        .eq('event_id', options.eventId)
        .eq('submission_round', round),
    ]);

  if (eventRes.error || !eventRes.data) {
    throw new Error(eventRes.error?.message ?? 'Event not found');
  }
  if (regRes.error) throw new Error(regRes.error.message);
  if (subRes.error) throw new Error(subRes.error.message);
  if (nodesRes.error) throw new Error(nodesRes.error.message);

  const eventRow = eventRes.data as { id: string; name: string; slug: string };
  const shortlistedParticipantIds = new Set<string>(
    ((regRes.data ?? []) as Array<{ profile_id: string }>).map((r) => String(r.profile_id)),
  );
  const allSubs = (subRes.data ?? []) as Array<{
    id: string;
    participant_id: string;
    title: string;
    blind_code: string;
  }>;
  const shortlistedSubIds = allSubs
    .filter((s) => shortlistedParticipantIds.has(String(s.participant_id)))
    .map((s) => String(s.id));

  const filesRes =
    shortlistedSubIds.length > 0
      ? await adminClient
          .from('submission_files')
          .select(
            'submission_id, storage_node_id, object_path_or_file_id, original_filename, mime_type, file_slot, is_current',
          )
          .eq('file_slot', 'primary')
          .eq('is_current', true)
          .in('submission_id', shortlistedSubIds)
      : { data: [], error: null };
  if (filesRes.error) throw new Error(filesRes.error.message);

  // Load participant names & colleges for clean copied filenames
  const profileIds = Array.from(shortlistedParticipantIds);
  const profileMap = new Map<string, { full_name: string; college: string | null }>();
  if (profileIds.length > 0) {
    const profRes = await adminClient
      .from('profiles')
      .select('id, full_name, college')
      .in('id', profileIds);
    if (!profRes.error && profRes.data) {
      for (const p of profRes.data as Array<{
        id: string;
        full_name: string;
        college: string | null;
      }>) {
        profileMap.set(String(p.id), {
          full_name: String(p.full_name ?? ''),
          college: p.college ?? null,
        });
      }
    }
  }

  const driveNodes = (nodesRes.data ?? []) as StorageNodeRecord[];
  const nodeById = new Map<string, StorageNodeRecord>();
  const clientByNodeId = new Map<string, FinalistDriveClientLike>();

  const getClientAndRootForNode = (
    node: StorageNodeRecord,
  ): { client: FinalistDriveClientLike; rootFolderId: string } | null => {
    const keyUpper = node.node_key.toUpperCase();
    const refreshToken = envGet(`STORAGE_${keyUpper}_DRIVE_REFRESH_TOKEN`)?.trim();
    const envFolder = envGet(`STORAGE_${keyUpper}_DRIVE_FOLDER_ID`);
    const resolvedRoot = resolveDriveNodeFolderId(node.bucket_or_folder_id, envFolder).folderId;
    if (!refreshToken || !resolvedRoot) return null;
    let client = clientByNodeId.get(node.id);
    if (!client) {
      client = makeDriveClient(node, refreshToken);
      clientByNodeId.set(node.id, client);
    }
    return { client, rootFolderId: resolvedRoot };
  };

  for (const node of driveNodes) {
    nodeById.set(node.id, node);
  }

  // Pick canonical target Google Drive node:
  // 1) Existing finalist_drive_folders node if still valid,
  // 2) Active node (`is_active` / `status === 'active'`),
  // 3) First configured Google Drive node.
  const existingFolder = (existingFolderRes.data ?? null) as {
    id: string;
    folder_id: string;
    storage_node_id: string;
    folder_name: string;
  } | null;

  let targetNode: StorageNodeRecord | null = null;
  if (existingFolder?.storage_node_id) {
    const existingNode = nodeById.get(existingFolder.storage_node_id);
    if (existingNode && getClientAndRootForNode(existingNode)) {
      targetNode = existingNode;
    }
  }
  if (!targetNode) {
    targetNode =
      driveNodes.find(
        (n) => (n.is_active || n.status === 'active') && getClientAndRootForNode(n) !== null,
      ) ??
      driveNodes.find((n) => getClientAndRootForNode(n) !== null) ??
      null;
  }

  if (!targetNode) {
    throw new Error('No active Google Drive storage node with valid credentials is configured.');
  }

  const targetCtx = getClientAndRootForNode(targetNode)!;
  const targetClient = targetCtx.client;
  const eventStem = sanitizeStorageSegment(eventRow.name || eventRow.slug, 'Event');
  const folderName = `finalist-${eventStem}`;
  const roundMasterName = formatRoundMasterFolder(round);

  // Reuse existing folder if still live and not trashed; otherwise create/ensure under round folder
  let folderId = '';
  if (existingFolder?.folder_id) {
    const meta = await targetClient.findFileMetadata(existingFolder.folder_id).catch(() => null);
    if (meta && !meta.trashed) {
      folderId = meta.id;
    }
  }
  if (!folderId) {
    const roundFolderId = await targetClient.ensureSubfolder(targetCtx.rootFolderId, roundMasterName);
    folderId = await targetClient.ensureSubfolder(roundFolderId, folderName);
  }

  // Ensure anyone-with-link can read/open the finalists folder itself
  await targetClient.setAnyoneReaderPermission(folderId);

  // Filter active shortlisted submissions + current Drive primary files
  const shortlistedSubs = allSubs.filter((s) => shortlistedParticipantIds.has(String(s.participant_id)));
  const fileBySubId = new Map<
    string,
    {
      submission_id: string;
      storage_node_id: string;
      object_path_or_file_id: string;
      original_filename: string;
      mime_type: string;
    }
  >();
  for (const f of (filesRes.data ?? []) as Array<{
    submission_id: string;
    storage_node_id: string;
    object_path_or_file_id: string;
    original_filename: string;
    mime_type: string;
  }>) {
    fileBySubId.set(String(f.submission_id), f);
  }

  const desiredBySubId = new Map<
    string,
    {
      sub: (typeof shortlistedSubs)[number];
      file: NonNullable<ReturnType<typeof fileBySubId.get>>;
    }
  >();
  const stemCandidates: string[] = [];

  for (const sub of shortlistedSubs) {
    const file = fileBySubId.get(String(sub.id));
    if (!file || !file.object_path_or_file_id || !nodeById.has(file.storage_node_id)) continue;
    desiredBySubId.set(String(sub.id), { sub, file });
    const prof = profileMap.get(String(sub.participant_id));
    const preferred = formatDelegateCollegeStem(prof?.full_name, prof?.college) || sub.title;
    stemCandidates.push(preferred);
  }

  const existingCopies = (existingCopiesRes.data ?? []) as Array<{
    id: string;
    submission_id: string;
    source_file_id: string;
    target_folder_id: string;
    target_file_id: string;
    copied_filename: string;
    storage_node_id: string;
  }>;

  // 1) Remove stale copies (e.g. participant revoked from shortlist, file replaced, or moved folder)
  let removedCount = 0;
  const keptCopyBySubId = new Map<string, (typeof existingCopies)[number]>();
  for (const copy of existingCopies) {
    const desired = desiredBySubId.get(String(copy.submission_id));
    const stillMatches =
      Boolean(desired) &&
      desired!.file.object_path_or_file_id === copy.source_file_id &&
      copy.target_folder_id === folderId;

    if (stillMatches) {
      keptCopyBySubId.set(String(copy.submission_id), copy);
      continue;
    }

    const copyNode = nodeById.get(copy.storage_node_id) ?? targetNode;
    const copyClient = getClientAndRootForNode(copyNode)?.client ?? targetClient;
    await copyClient.deleteFile(copy.target_file_id).catch(() => undefined);
    await adminClient.from('finalist_drive_copies').delete().eq('id', copy.id);
    removedCount += 1;
  }

  // 2) Copy missing/new shortlisted submissions and grant anyone reader permission per file
  let copiedCount = 0;
  let skippedExistingCount = 0;

  for (const [subId, { sub, file }] of desiredBySubId.entries()) {
    const existing = keptCopyBySubId.get(subId);
    if (existing) {
      await targetClient.setAnyoneReaderPermission(existing.target_file_id).catch(() => undefined);
      skippedExistingCount += 1;
      continue;
    }

    const prof = profileMap.get(String(sub.participant_id));
    const ext = extractExtension(file.original_filename) || '.pdf';
    const selfCandidate = formatDelegateCollegeStem(prof?.full_name, prof?.college) || sub.title;
    const selfIdx = stemCandidates.indexOf(selfCandidate);
    const otherCandidates =
      selfIdx >= 0
        ? [...stemCandidates.slice(0, selfIdx), ...stemCandidates.slice(selfIdx + 1)]
        : stemCandidates;

    const cleanFilename = buildSubmissionFilename({
      title: sub.title,
      delegateName: prof?.full_name,
      college: prof?.college,
      version: 1,
      extension: ext,
      blindCode: sub.blind_code,
      existingTitles: otherCandidates,
    });

    let copiedFileId = '';
    const sameNode = file.storage_node_id === targetNode.id;

    if (sameNode) {
      const copied = await targetClient.copyFile(
        file.object_path_or_file_id,
        folderId,
        cleanFilename,
      );
      copiedFileId = copied.id;
    } else {
      // Attempt server-side cross-account copy first (works when anyone-reader is enabled on source);
      // fall back cleanly to stream copy via source Drive client when accounts reject cross-copy.
      try {
        const copied = await targetClient.copyFile(
          file.object_path_or_file_id,
          folderId,
          cleanFilename,
        );
        copiedFileId = copied.id;
      } catch {
        const srcNode = nodeById.get(file.storage_node_id);
        const srcClient = srcNode ? getClientAndRootForNode(srcNode)?.client : null;
        if (!srcClient) {
          throw new Error(`Missing source Drive credentials for submission ${sub.blind_code}`);
        }
        const bytes = await srcClient.downloadFileBytes(file.object_path_or_file_id);
        const uploaded = await targetClient.uploadFile(
          folderId,
          cleanFilename,
          file.mime_type || 'application/octet-stream',
          bytes,
        );
        copiedFileId = uploaded.id;
      }
    }

    await targetClient.setAnyoneReaderPermission(copiedFileId);

    const { error: insertCopyErr } = await adminClient.from('finalist_drive_copies').upsert(
      {
        event_id: options.eventId,
        submission_round: round,
        submission_id: subId,
        source_file_id: file.object_path_or_file_id,
        target_folder_id: folderId,
        target_file_id: copiedFileId,
        copied_filename: cleanFilename,
        storage_node_id: targetNode.id,
      },
      { onConflict: 'event_id,submission_round,submission_id' },
    );
    if (insertCopyErr) throw new Error(insertCopyErr.message);

    copiedCount += 1;
  }

  const totalShortlistedFiles = copiedCount + skippedExistingCount;
  const nowIso = new Date().toISOString();

  const { error: upsertFolderErr } = await adminClient.from('finalist_drive_folders').upsert(
    {
      event_id: options.eventId,
      submission_round: round,
      storage_node_id: targetNode.id,
      folder_id: folderId,
      folder_name: folderName,
      anyone_shared: true,
      synced_files_count: totalShortlistedFiles,
      last_synced_at: nowIso,
    },
    { onConflict: 'event_id,submission_round' },
  );
  if (upsertFolderErr) throw new Error(upsertFolderErr.message);

  if (options.actorProfileId) {
    await adminClient.from('audit_logs').insert({
      actor_profile_id: options.actorProfileId,
      action: 'sync_finalist_drive_folder',
      entity_type: 'finalist_drive_folders',
      event_id: options.eventId,
      metadata: {
        round,
        folder_id: folderId,
        folder_name: folderName,
        copied_count: copiedCount,
        skipped_existing_count: skippedExistingCount,
        removed_count: removedCount,
        total_shortlisted_files: totalShortlistedFiles,
      },
    });
  }

  return {
    folderId,
    folderName,
    folderUrl: `https://drive.google.com/drive/folders/${folderId}`,
    nodeName: targetNode.node_name,
    copiedCount,
    skippedExistingCount,
    removedCount,
    totalShortlistedFiles,
    anyoneShared: true,
  };
}
