import { formatRoundMasterFolder, sanitizeStorageSegment } from '../filename.ts';
import { resolveDriveNodeFolderId } from '../storage/StorageProvider.ts';
import { isSyntheticCredentialEmail } from '../usernameAuth.ts';
import { GoogleDriveClient } from './GoogleDriveClient.ts';

export interface DrivePermissionSyncSummary {
  success: boolean;
  rootFoldersSynced: number;
  eventFoldersSynced: number;
  grantedCount: number;
  revokedCount: number;
  warnings: string[];
}

export interface SyncDriveFoldersOptions {
  nodeId?: string;
  eventId?: string;
  folderId?: string;
  envGet?: (key: string) => string | undefined;
  fetchFn?: typeof fetch;
  accessTokenOverride?: string;
}

// Structural query contract so Edge Functions and Vitest mocks share one helper cleanly
interface QueryResult<T> {
  data: T[] | null;
  error: { message: string } | null;
}

interface AdminClientLike {
  from: (table: string) => {
    select: (cols: string) => Promise<QueryResult<Record<string, unknown>>> & {
      eq?: (col: string, val: unknown) => Promise<QueryResult<Record<string, unknown>>>;
    };
  };
}

function defaultEnvGet(key: string): string | undefined {
  const denoEnv = (
    globalThis as { Deno?: { env?: { get?: (k: string) => string | undefined } } }
  ).Deno?.env;
  return denoEnv?.get?.(key);
}

/**
 * Synchronises view-only Google Drive folder permissions:
 * - Active Platform Admins -> reader access on every Drive storage node's Root Folder (inherits to all subfolders).
 * - Active Event Team Heads -> reader access strictly on their assigned event's subfolder(s) (never the root folder).
 */
export async function syncDriveFolderPermissions(
  adminClient: unknown,
  options: SyncDriveFoldersOptions = {},
): Promise<DrivePermissionSyncSummary> {
  const db = adminClient as AdminClientLike;
  const envGet = options.envGet ?? defaultEnvGet;
  const fetchFn = options.fetchFn ?? fetch;

  const [profilesRes, rolesRes, nodesRes, filesRes, submissionsRes, eventsRes] = await Promise.all([
    db.from('profiles').select('id, email, is_platform_admin, is_active'),
    db.from('event_roles').select('event_id, profile_id, role, is_active'),
    db.from('storage_nodes').select('id, node_key, node_name, provider_type, bucket_or_folder_id, is_active'),
    db.from('submission_files').select('storage_node_id, submission_id, bucket_or_folder_id, is_current'),
    db.from('submissions').select('id, event_id, status'),
    db.from('events').select('id, name, slug, round_mode, status'),
  ]);

  if (profilesRes.error) throw new Error(profilesRes.error.message);
  if (rolesRes.error) throw new Error(rolesRes.error.message);
  if (nodesRes.error) throw new Error(nodesRes.error.message);
  if (filesRes.error) throw new Error(filesRes.error.message);
  if (submissionsRes.error) throw new Error(submissionsRes.error.message);
  const eventRows = eventsRes.error ? [] : (eventsRes.data ?? []);

  const managedEmails = new Set<string>();
  const adminEmails = new Set<string>();
  const activeEmailByProfileId = new Map<string, string>();

  for (const raw of profilesRes.data ?? []) {
    const email = String(raw.email ?? '').trim().toLowerCase();
    if (!email || isSyntheticCredentialEmail(email)) continue;
    managedEmails.add(email);
    if (raw.is_active) {
      activeEmailByProfileId.set(String(raw.id), email);
      if (raw.is_platform_admin) {
        adminEmails.add(email);
      }
    }
  }

  const teamHeadEmailsByEvent = new Map<string, Set<string>>();
  for (const raw of rolesRes.data ?? []) {
    if (!raw.is_active || raw.role !== 'team_head') continue;
    const email = activeEmailByProfileId.get(String(raw.profile_id));
    if (!email) continue;
    const eventId = String(raw.event_id);
    const set = teamHeadEmailsByEvent.get(eventId) ?? new Set<string>();
    set.add(email);
    teamHeadEmailsByEvent.set(eventId, set);
  }

  const eventBySubmissionId = new Map<string, string>();
  for (const raw of submissionsRes.data ?? []) {
    if (raw.status === 'uploading') continue;
    eventBySubmissionId.set(String(raw.id), String(raw.event_id));
  }

  // Group distinct Drive event folders per storage node -> folderId -> Set<eventId>
  const foldersByNode = new Map<string, Map<string, Set<string>>>();
  for (const raw of filesRes.data ?? []) {
    if (raw.is_current === false) continue;
    const folderId = String(raw.bucket_or_folder_id ?? '').trim();
    if (!folderId || folderId.startsWith('CONFIGURE_')) continue;
    if (options.folderId && folderId !== options.folderId) continue;

    const eventId = eventBySubmissionId.get(String(raw.submission_id));
    if (!eventId) continue;
    if (options.eventId && eventId !== options.eventId) continue;

    const nodeId = String(raw.storage_node_id);
    if (options.nodeId && nodeId !== options.nodeId) continue;

    let nodeFolders = foldersByNode.get(nodeId);
    if (!nodeFolders) {
      nodeFolders = new Map<string, Set<string>>();
      foldersByNode.set(nodeId, nodeFolders);
    }
    const evSet = nodeFolders.get(folderId) ?? new Set<string>();
    evSet.add(eventId);
    nodeFolders.set(folderId, evSet);
  }

  let rootFoldersSynced = 0;
  let eventFoldersSynced = 0;
  let grantedCount = 0;
  let revokedCount = 0;
  const warnings: string[] = [];

  for (const node of nodesRes.data ?? []) {
    if (node.provider_type !== 'google_drive') continue;
    const nodeId = String(node.id);
    if (options.nodeId && nodeId !== options.nodeId) continue;

    const keyUpper = String(node.node_key ?? '').toUpperCase();
    const refreshToken = envGet(`STORAGE_${keyUpper}_DRIVE_REFRESH_TOKEN`)?.trim() ?? '';
    const envFolderId = envGet(`STORAGE_${keyUpper}_DRIVE_FOLDER_ID`)?.trim() ?? '';
    const rootFolderId = resolveDriveNodeFolderId(node.bucket_or_folder_id, envFolderId).folderId;

    if (!rootFolderId) continue;
    if (!options.accessTokenOverride && !refreshToken) {
      if (node.is_active) {
        warnings.push(`Skipped ${String(node.node_name ?? keyUpper)}: missing Drive refresh token.`);
      }
      continue;
    }

    const client = new GoogleDriveClient(refreshToken || 'test-override');
    const accessToken = options.accessTokenOverride ?? (await client.getAccessToken());

    // 1. Platform Admins -> Root Folder view-only access (inherited across all subfolders)
    if (!options.folderId || options.folderId === rootFolderId) {
      try {
        const res = await client.syncUserReaderPermissions(rootFolderId, adminEmails, managedEmails, {
          accessToken,
          fetchFn,
        });
        rootFoldersSynced += 1;
        grantedCount += res.granted.length;
        revokedCount += res.revoked.length;
        warnings.push(...res.warnings);
      } catch (err) {
        warnings.push(
          `Root folder sync failed for ${String(node.node_name ?? keyUpper)}: ${
            err instanceof Error ? err.message : 'Unknown error'
          }`,
        );
      }
    }

    // 2. Proactively provision event round folders for active Drive nodes when active Team Heads are assigned
    if (node.is_active && !options.folderId && eventRows.length > 0) {
      for (const ev of eventRows) {
        const evId = String(ev.id ?? '');
        const evActive = ev.status !== undefined ? ev.status === 'active' : Boolean(ev.is_active);
        if (!evId || !evActive) continue;
        if (options.eventId && options.eventId !== evId) continue;
        if ((teamHeadEmailsByEvent.get(evId)?.size ?? 0) === 0) continue;

        const rounds =
          ev.round_mode === 'prelims_and_finals' ? (['prelims', 'finals'] as const) : (['prelims'] as const);
        const eventFolderName = sanitizeStorageSegment(
          String(ev.name ?? ev.slug ?? 'Event'),
          String(ev.slug ?? 'Event'),
        );
        for (const r of rounds) {
          try {
            const masterId = await client.ensureSubfolder(rootFolderId, formatRoundMasterFolder(r), {
              accessToken,
              fetchFn,
            });
            const evFolderId = await client.ensureSubfolder(masterId, eventFolderName, {
              accessToken,
              fetchFn,
            });
            let nodeFolders = foldersByNode.get(nodeId);
            if (!nodeFolders) {
              nodeFolders = new Map<string, Set<string>>();
              foldersByNode.set(nodeId, nodeFolders);
            }
            const evSet = nodeFolders.get(evFolderId) ?? new Set<string>();
            evSet.add(evId);
            nodeFolders.set(evFolderId, evSet);
          } catch (err) {
            warnings.push(
              `Event folder provision failed for ${eventFolderName} (${r}): ${
                err instanceof Error ? err.message : 'Unknown error'
              }`,
            );
          }
        }
      }
    }

    // 3. Event Team Heads -> view-only access strictly on their assigned event's subfolder(s)
    const nodeEventFolders = foldersByNode.get(nodeId);
    if (nodeEventFolders) {
      for (const [folderId, eventIds] of nodeEventFolders.entries()) {
        if (folderId === rootFolderId) continue;
        const desiredTeamHeads = new Set<string>();
        for (const evId of eventIds) {
          for (const email of teamHeadEmailsByEvent.get(evId) ?? []) {
            desiredTeamHeads.add(email);
          }
        }

        try {
          const res = await client.syncUserReaderPermissions(folderId, desiredTeamHeads, managedEmails, {
            accessToken,
            fetchFn,
          });
          eventFoldersSynced += 1;
          grantedCount += res.granted.length;
          revokedCount += res.revoked.length;
          warnings.push(...res.warnings);
        } catch (err) {
          warnings.push(
            `Event folder sync failed (${folderId}): ${err instanceof Error ? err.message : 'Unknown error'}`,
          );
        }
      }
    }
  }

  return {
    success: true,
    rootFoldersSynced,
    eventFoldersSynced,
    grantedCount,
    revokedCount,
    warnings,
  };
}

