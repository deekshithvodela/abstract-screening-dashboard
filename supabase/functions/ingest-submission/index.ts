// KRITI ingest: accept one submission (or withdrawal) from the KRITI registration site.
// Runs without Supabase JWT (verify_jwt = false) and authenticates via HMAC-SHA256 using KRITI_INGEST_SECRET.
// Hardened to handle both Prelims & Finals limits, non-video Drive items, smart primary/extra selection,
// auto-registration of unconfigured additional files, safe rollback, Archive subfolder moves,
// Team Head Drive permission syncing, and audit diagnostic logging without requiring changes on kritikmc.com.
import {
  archiveSupersededSubmissionFiles,
  collectSiblingSubmissionNames,
} from '../_shared/archiveOldVersions.ts';
import { getAdminClient } from '../_shared/auth.ts';
import { generateUniqueEventBlindCode } from '../_shared/blindCode.ts';
import { errorResponse, getCorsHeaders, jsonResponse } from '../_shared/cors.ts';
import { syncDriveFolderPermissions } from '../_shared/drive/DriveFolderPermissions.ts';
import { mergeKritiExtraSlotsIntoEventConfig } from '../_shared/extraUploadSlots.ts';
import { warmSubmissionFilePreviewCache } from '../_shared/previewCache.ts';
import { validateDocumentBytes } from '../_shared/fileMagic.ts';
import {
  buildSubmissionFilename,
  sanitizeStorageSegment,
} from '../_shared/filename.ts';
import { verifyHmac } from '../_shared/hmac.ts';
import {
  assertSafeExternalFileUrl,
  canReplaceSubmission,
  checkKritiDriveSource,
  KritiHttpError,
  parseIngestPayload,
  resolveKritiRoundLimits,
  splitKritiFiles,
  structuredContentFor,
  titleFor,
  type IngestFile,
  type IngestPayload,
} from '../_shared/kritiIngest.ts';
import type { StorageNodeRecord, StorageProvider } from '../_shared/storage/StorageProvider.ts';
import {
  createProviderForNode,
  getStorageThresholds,
  recordUploadUsageAndThresholds,
  selectRoutableStorageNode,
} from '../_shared/storage/StorageService.ts';

// Supabase Edge Runtime global: keeps the worker alive for a promise after the response is sent. Absent in local runs.
declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void } | undefined;

const TEXT_MIME = 'text/plain';
// longer than an Edge Function can run (400 s wall clock), so a live import is never taken over by a resend
const STALE_UPLOADING_AGE_MS = 10 * 60 * 1000;
const CROSS_NODE_DOWNLOAD_MAX_BYTES = 50 * 1024 * 1024;
const EXTRA_FALLBACK_EXTENSIONS = [
  '.pdf',
  '.doc',
  '.docx',
  '.ppt',
  '.pptx',
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.mp4',
  '.mov',
  '.webm',
  '.mkv',
  '.avi',
  '.m4v',
];

function normalizeSlugKey(raw: string): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

async function resolveEventByKey(
  adminClient: ReturnType<typeof getAdminClient>,
  eventKey: string,
): Promise<Record<string, unknown> | null> {
  const { data: exact, error: exactErr } = await adminClient
    .from('events')
    .select('*')
    .eq('slug', eventKey)
    .maybeSingle();
  if (exactErr) throw new Error(`event lookup failed: ${exactErr.message}`);
  if (exact) return exact as Record<string, unknown>;

  const targetNorm = normalizeSlugKey(eventKey);
  const { data: allEvents, error: allErr } = await adminClient.from('events').select('*');
  if (allErr) throw new Error(`event lookup failed: ${allErr.message}`);

  return (
    ((allEvents ?? []) as Array<Record<string, unknown>>).find((ev) => {
      const slug = String(ev.slug ?? '');
      const name = String(ev.name ?? '');
      return (
        slug.trim().toLowerCase() === eventKey.trim().toLowerCase() ||
        normalizeSlugKey(slug) === targetNorm ||
        normalizeSlugKey(name) === targetNorm
      );
    }) ?? null
  );
}

/**
 * Collect candidate Google Drive nodes that might hold KRITI Drive inbox files (KRITI_DRIVE_NODE_KEY first,
 * even if currently standby after rotating storage to Node C, followed by active Drive nodes).
 */
async function resolveKritiSourceDriveNodes(
  adminClient: ReturnType<typeof getAdminClient>,
): Promise<Array<{ node: StorageNodeRecord; provider: StorageProvider }>> {
  const preferredKey = (Deno.env.get('KRITI_DRIVE_NODE_KEY') ?? 'node_a').trim() || 'node_a';
  const { data: rows, error } = await adminClient
    .from('storage_nodes')
    .select('*')
    .eq('provider_type', 'google_drive')
    .neq('status', 'retired')
    .order('is_active', { ascending: false })
    .order('priority', { ascending: true });
  if (error) throw new Error(`storage node lookup failed: ${error.message}`);

  const ordered = ((rows ?? []) as StorageNodeRecord[]).sort((a, b) => {
    if (a.node_key === preferredKey && b.node_key !== preferredKey) return -1;
    if (b.node_key === preferredKey && a.node_key !== preferredKey) return 1;
    return Number(b.is_active) - Number(a.is_active) || a.priority - b.priority;
  });

  const configured: Array<{ node: StorageNodeRecord; provider: StorageProvider }> = [];
  for (const node of ordered) {
    try {
      configured.push({ node, provider: createProviderForNode(node) });
    } catch {
      // Node may lack env tokens on this deployment; skip cleanly
    }
  }
  return configured;
}

function requireSecret(): string {
  const secret = Deno.env.get('KRITI_INGEST_SECRET');
  if (!secret) {
    throw new KritiHttpError('The KRITI ingest secret is not configured', 503, 'INGEST_NOT_CONFIGURED');
  }
  return secret;
}

function isStaleUpload(row: { upload_started_at?: unknown }): boolean {
  const startedAt = row.upload_started_at ? new Date(String(row.upload_started_at)).getTime() : 0;
  return !startedAt || Date.now() - startedAt > STALE_UPLOADING_AGE_MS;
}

function extractExtensionWithLeadingDot(filename: string, fallback = '.bin'): string {
  const match = String(filename ?? '')
    .trim()
    .toLowerCase()
    .match(/(\.[a-z0-9]{1,8})$/);
  return match ? match[1] : fallback;
}

async function logKritiIngestError(params: {
  adminClient?: ReturnType<typeof getAdminClient>;
  eventId?: string | null;
  code: string;
  message: string;
  payload?: Partial<IngestPayload> | null;
  rawSummary?: Record<string, unknown>;
}): Promise<void> {
  try {
    const client = params.adminClient ?? getAdminClient();
    await client.from('audit_logs').insert({
      actor_profile_id: null,
      action: 'kriti_ingest_error',
      entity_type: 'submission',
      entity_id: null,
      event_id: params.eventId ?? null,
      metadata: {
        code: params.code,
        message: params.message,
        external_ref: params.payload?.external_ref ?? params.rawSummary?.external_ref ?? null,
        external_source: params.payload?.external_source ?? params.rawSummary?.external_source ?? 'kriti',
        event_key: params.payload?.event_key ?? params.rawSummary?.event_key ?? null,
        round: params.payload?.round ?? params.rawSummary?.round ?? null,
        participant_email: params.payload?.participant?.email ?? null,
        participant_name: params.payload?.participant?.name ?? null,
      },
    });
  } catch (logErr) {
    console.warn('[ingest-submission] failed writing audit diagnostic:', logErr);
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: getCorsHeaders(req) });
  }

  let reservedSubmissionId: string | null = null;
  let existingSnapshot: Record<string, unknown> | null = null;
  let parsedPayload: IngestPayload | null = null;
  let resolvedEventId: string | null = null;
  let rawSummary: Record<string, unknown> | undefined;
  const copiedDriveFiles: { provider: StorageProvider; id: string }[] = [];

  // Shared by the request's catch and the background import's catch, so a failure after the 202 is undone the same way
  const rollbackFailedImport = async (err: unknown): Promise<void> => {
    // Roll back only artifacts created by this failed attempt; never destroy prior finalized submissions
    for (const c of copiedDriveFiles) {
      await c.provider.deleteObject(c.id).catch(() => undefined);
    }

    if (reservedSubmissionId) {
      try {
        const adminClient = getAdminClient();
        if (existingSnapshot) {
          await adminClient
            .from('submissions')
            .update(existingSnapshot)
            .eq('id', reservedSubmissionId);
        } else {
          await adminClient
            .from('submissions')
            .delete()
            .eq('id', reservedSubmissionId)
            .eq('status', 'uploading');
        }
      } catch {
        // best effort recovery
      }
    }

    const code = err instanceof KritiHttpError ? err.code : 'INGEST_FAILED';
    const message = err instanceof Error ? err.message : 'Ingest failed';
    await logKritiIngestError({
      eventId: resolvedEventId,
      code,
      message,
      payload: parsedPayload,
      rawSummary,
    });
  };

  try {
    const rawBody = await req.text();
    const check = await verifyHmac(
      rawBody,
      req.headers.get('x-kriti-timestamp'),
      req.headers.get('x-kriti-signature'),
      requireSecret(),
    );
    if (!check.ok) {
      const status = check.code === 'INGEST_NOT_CONFIGURED' ? 503 : 401;
      await logKritiIngestError({
        code: check.code,
        message: `Signature verification failed (${check.code})`,
      });
      return errorResponse('Signature check failed', status, check.code, req);
    }

    let body: unknown;
    try {
      body = JSON.parse(rawBody);
      if (body && typeof body === 'object' && !Array.isArray(body)) {
        const b = body as Record<string, unknown>;
        rawSummary = {
          external_ref: typeof b.external_ref === 'string' ? b.external_ref : null,
          external_source: typeof b.external_source === 'string' ? b.external_source : 'kriti',
          event_key: typeof b.event_key === 'string' ? b.event_key : null,
          round: typeof b.round === 'string' ? b.round : 'prelims',
        };
      }
    } catch {
      throw new KritiHttpError('The body is not JSON', 400, 'BAD_PAYLOAD');
    }

    const payload = parseIngestPayload(body);
    parsedPayload = payload;
    const adminClient = getAdminClient();

    // 1. Resolve event (exact slug first, then case-insensitive / normalized fallback)
    const event = await resolveEventByKey(adminClient, payload.event_key);
    if (!event) throw new KritiHttpError(`Event not found for key "${payload.event_key}"`, 404, 'EVENT_NOT_FOUND');
    resolvedEventId = String(event.id);
    const eventSlug = String(event.slug);
    const eventName = String(event.name ?? event.slug);

    if (event.status !== 'active') {
      throw new KritiHttpError('This event is not accepting submissions', 409, 'EVENT_NOT_ACCEPTING');
    }

    // 2. Upsert participant profile & event_registrations (preserving college, active flag & team info)
    const { data: profileRow, error: profErr } = await adminClient
      .from('profiles')
      .upsert(
        {
          email: payload.participant.email,
          full_name: payload.participant.name,
          is_active: true,
          ...(payload.participant.college ? { college: payload.participant.college } : {}),
        },
        { onConflict: 'email' },
      )
      .select('id, email, full_name, college')
      .single();
    if (profErr || !profileRow) throw new Error(`profile upsert failed: ${profErr?.message ?? 'no row'}`);

    const registrationPatch: Record<string, unknown> = {
      event_id: resolvedEventId,
      profile_id: profileRow.id,
      registration_source: 'import',
      status: 'active',
    };
    if (payload.team) {
      if (payload.team.ref) registrationPatch.team_id = payload.team.ref;
      if (payload.team.name) registrationPatch.team_name = payload.team.name;
      if (payload.team.role) registrationPatch.team_role = payload.team.role;
      if (payload.team.members) registrationPatch.team_members = payload.team.members;
    }
    const { error: regErr } = await adminClient
      .from('event_registrations')
      .upsert(registrationPatch, { onConflict: 'event_id,profile_id' });
    if (regErr) throw new Error(`registration upsert failed: ${regErr.message}`);

    // 3. Look up existing submission by (external_source, external_ref) OR (event_id, participant_id, submission_round)
    const { data: existingByRef, error: exErr } = await adminClient
      .from('submissions')
      .select('*')
      .eq('external_source', payload.external_source)
      .eq('external_ref', payload.external_ref)
      .maybeSingle();
    if (exErr) throw new Error(`submission lookup failed: ${exErr.message}`);

    if (existingByRef && existingByRef.event_id !== resolvedEventId) {
      throw new KritiHttpError(
        'external_ref is already bound to a different event.',
        409,
        'EVENT_MISMATCH',
      );
    }

    let existing = existingByRef;
    // A background import whose worker was shut down leaves its row 'uploading'. A fresh one answers IN_PROGRESS below
    // (so a retry never starts a second import); a stale one is taken over: a row that held a finished version is
    // treated as that version again, a row that never finished is dropped and re-imported.
    if (existing && existing.status === 'uploading' && isStaleUpload(existing)) {
      if (existing.drive_file_id) {
        existing = { ...existing, status: 'final', is_locked: true };
      } else {
        await adminClient.from('submissions').delete().eq('id', existing.id).eq('status', 'uploading');
        existing = null;
      }
    }
    if (!existing && payload.action !== 'withdrawn') {
      const { data: roundRows, error: roundErr } = await adminClient
        .from('submissions')
        .select('*')
        .eq('event_id', resolvedEventId)
        .eq('participant_id', profileRow.id)
        .eq('submission_round', payload.round)
        .order('created_at', { ascending: false });
      if (roundErr) throw new Error(`round submission lookup failed: ${roundErr.message}`);

      for (const candidate of roundRows ?? []) {
        if (candidate.status === 'uploading') {
          const startedAt = candidate.upload_started_at
            ? new Date(String(candidate.upload_started_at)).getTime()
            : 0;
          if (!startedAt || Date.now() - startedAt > STALE_UPLOADING_AGE_MS) {
            await adminClient.from('submissions').delete().eq('id', candidate.id).eq('status', 'uploading');
            continue;
          }
          throw new KritiHttpError('A submission upload is currently in progress', 409, 'IN_PROGRESS');
        }
        if (candidate.status !== 'archived' || !existing) {
          existing = candidate;
        }
      }
    }

    if (payload.action === 'withdrawn') {
      if (!existing) {
        return jsonResponse({ ok: true, external_ref: payload.external_ref, status: 'not_found' }, 200, req);
      }
      if (existing.status === 'uploading') {
        // The import is still copying files in the background; archiving now would be overwritten when it finalises
        throw new KritiHttpError('A submission upload is currently in progress', 409, 'IN_PROGRESS');
      }
      const { error: wErr } = await adminClient
        .from('submissions')
        .update({ status: 'archived', is_locked: true })
        .eq('id', existing.id);
      if (wErr) throw new Error(`withdraw failed: ${wErr.message}`);
      await adminClient.from('audit_logs').insert({
        actor_profile_id: null,
        action: 'kriti_ingest_withdraw',
        entity_type: 'submission',
        entity_id: existing.id,
        event_id: resolvedEventId,
        metadata: { external_ref: payload.external_ref, external_source: payload.external_source },
      });
      return jsonResponse({ ok: true, external_ref: payload.external_ref, status: 'archived' }, 200, req);
    }

    if (existing && !canReplaceSubmission(existing.status)) {
      throw new KritiHttpError(
        `Submission is currently "${existing.status}" and cannot be overwritten`,
        409,
        'IN_PROGRESS',
      );
    }

    const blindCode = existing?.blind_code ?? (await generateUniqueEventBlindCode(adminClient, resolvedEventId));
    const version = existing ? Number(existing.submission_version ?? 1) + 1 : 1;

    // 4. Smartly split deliverable vs compliance/extra files and validate BEFORE reserving/mutating DB rows
    const limits = resolveKritiRoundLimits(event, payload.round);
    const { primary: primarySpec, extras: extraSpecs } = splitKritiFiles(payload.files);

    const preparedItems: Array<{
      role: 'primary' | 'extra';
      slotId: string;
      slotHeading: string | null;
      itemKey: string;
      filename: string;
      extension: string;
      mime: string;
      bytesCount: number;
      sha256: string;
      bytes?: Uint8Array;
      sourceUrl?: string;
      acceptedList?: string[];
      maxAllowed?: number;
      driveSourceFileId?: string;
      driveSource?: { node: StorageNodeRecord; provider: StorageProvider };
    }> = [];

    const orderedCandidates: Array<{
      role: 'primary' | 'extra';
      slotId: string;
      slotHeading: string | null;
      file: IngestFile;
    }> = [
      ...(primarySpec
        ? [{ role: 'primary' as const, slotId: 'primary', slotHeading: null, file: primarySpec }]
        : []),
      ...extraSpecs.map((ex) => ({
        role: 'extra' as const,
        slotId: ex.slotId,
        slotHeading: ex.heading,
        file: ex.file,
      })),
    ];

    const allowedHosts = (Deno.env.get('KRITI_ALLOWED_FILE_HOSTS') ?? '').trim();
    const linkCandidates = orderedCandidates.filter((c) => !c.file.drive_file_id);
    const driveCandidates = orderedCandidates.filter((c) => Boolean(c.file.drive_file_id));

    let totalIncoming = 0;

    // Linked files are only checked by their stated name and size here; the bytes are fetched and checked (magic bytes,
    // size, sha256) in the background import, which rolls back the same way if they fail.
    for (const candidate of linkCandidates) {
      const f = candidate.file;
      const safeUrl = assertSafeExternalFileUrl(f.url as string, allowedHosts);

      const acceptedList =
        candidate.role === 'primary'
          ? Array.from(new Set([...limits.acceptedExtensions, ...(limits.submissionType === 'video_file' ? limits.videoAcceptedExtensions : [])]))
          : Array.from(new Set([...limits.acceptedExtensions, ...EXTRA_FALLBACK_EXTENSIONS]));
      const maxAllowed =
        candidate.role === 'primary'
          ? Math.max(limits.maxFileBytes, limits.submissionType === 'video_file' ? limits.maxVideoBytes : 0)
          : Math.max(limits.maxFileBytes, limits.maxVideoBytes, 25 * 1024 * 1024);

      const statedExtension = extractExtensionWithLeadingDot(f.filename, '');
      const acceptedNormalized = acceptedList.map((e) => {
        const clean = e.toLowerCase().trim();
        return clean.startsWith('.') ? clean : `.${clean}`;
      });
      if (!acceptedNormalized.includes(statedExtension)) {
        throw new KritiHttpError(`${f.filename} is not a format this event accepts`, 400, 'FILE_TYPE_REFUSED');
      }
      if (f.bytes > maxAllowed) {
        throw new KritiHttpError(`${f.filename} exceeds this event's file size limit`, 400, 'FILE_TOO_LARGE');
      }

      preparedItems.push({
        role: candidate.role,
        slotId: candidate.slotId,
        slotHeading: candidate.slotHeading,
        itemKey: f.item_key,
        filename: f.filename,
        extension: statedExtension,
        mime: f.mime,
        bytesCount: f.bytes,
        sha256: f.sha256,
        sourceUrl: safeUrl.toString(),
        acceptedList,
        maxAllowed,
      });
      totalIncoming += f.bytes;
    }

    if (linkCandidates.length === 0 && driveCandidates.length === 0 && payload.texts.length > 0) {
      const text = payload.texts.map((t) => `${t.label}\n${t.text}`).join('\n\n');
      const bytes = new TextEncoder().encode(text);
      preparedItems.push({
        role: 'primary',
        slotId: 'primary',
        slotHeading: null,
        itemKey: 'abstract',
        filename: 'abstract.txt',
        extension: '.txt',
        mime: TEXT_MIME,
        bytesCount: bytes.length,
        sha256: await sha256Hex(bytes),
        bytes,
      });
      totalIncoming += bytes.length;
    }

    let destRouted: Awaited<ReturnType<typeof selectRoutableStorageNode>> | undefined;
    try {
      destRouted = await selectRoutableStorageNode(adminClient, totalIncoming);
    } catch (err) {
      if (driveCandidates.length === 0) throw err;
    }

    if (driveCandidates.length > 0) {
      const sourcePool = await resolveKritiSourceDriveNodes(adminClient);
      if (destRouted && !sourcePool.some((s) => s.node.id === destRouted!.node.id) && destRouted.node.provider_type === 'google_drive') {
        sourcePool.unshift({ node: destRouted.node, provider: destRouted.provider });
      }
      if (sourcePool.length === 0) {
        throw new KritiHttpError('No Google Drive node is configured to read KRITI Drive files', 503, 'DRIVE_NOT_CONFIGURED');
      }

      const kritiRootFolderId = (Deno.env.get('KRITI_DRIVE_FOLDER_ID') ?? '').trim();
      const thresholds = destRouted?.thresholds ?? (await getStorageThresholds(adminClient));

      for (const candidate of driveCandidates) {
        const f = candidate.file;
        let matchedSource:
          | {
              entry: { node: StorageNodeRecord; provider: StorageProvider };
              source: NonNullable<Awaited<ReturnType<NonNullable<StorageProvider['inspectDriveSource']>>>> & {
                ancestorIds?: string[];
              };
            }
          | null = null;

        for (const entry of sourcePool) {
          const inspected = entry.provider.inspectDriveSourceDeep
            ? await entry.provider.inspectDriveSourceDeep(f.drive_file_id as string, 3).catch(() => null)
            : entry.provider.inspectDriveSource
              ? await entry.provider.inspectDriveSource(f.drive_file_id as string).catch(() => null)
              : null;
          if (inspected) {
            matchedSource = { entry, source: inspected };
            break;
          }
        }

        if (!matchedSource) {
          throw new KritiHttpError(`${f.filename} is no longer available on Drive`, 400, 'FILE_UNAVAILABLE');
        }
        const { entry, source } = matchedSource;
        const driveAccepted = Array.from(
          new Set([
            ...limits.videoAcceptedExtensions,
            ...limits.acceptedExtensions,
            ...(candidate.role === 'extra' ? EXTRA_FALLBACK_EXTENSIONS : []),
          ]),
        );
        const driveMax = Math.max(limits.maxVideoBytes, limits.maxFileBytes);
        const { mimeType } = checkKritiDriveSource({
          file: f,
          meta: source.meta,
          parentParents: source.parentParents,
          ancestorIds: 'ancestorIds' in source ? source.ancestorIds : undefined,
          kritiRootFolderId,
          acceptedExtensions: driveAccepted,
          maxBytes: driveMax,
        });

        const projectedPct =
          ((entry.node.used_storage_bytes + source.meta.size) / entry.node.capacity_limit_bytes) * 100;
        if (!destRouted && !(projectedPct < thresholds.stop_threshold_pct)) {
          throw new KritiHttpError('The KRITI Drive node is full', 503, 'STORAGE_FULL');
        }

        preparedItems.push({
          role: candidate.role,
          slotId: candidate.slotId,
          slotHeading: candidate.slotHeading,
          itemKey: f.item_key,
          filename: f.filename,
          extension: extractExtensionWithLeadingDot(f.filename, '.bin'),
          mime: mimeType,
          bytesCount: source.meta.size,
          sha256: f.sha256 || '',
          driveSourceFileId: f.drive_file_id as string,
          driveSource: entry,
        });
        totalIncoming += source.meta.size;
      }
    }

    if (preparedItems.length === 0) {
      throw new KritiHttpError('The submission has no file or text', 400, 'EMPTY_SUBMISSION');
    }

    // Reorder so 'primary' always comes first for text attachment indexing & submission primary URL
    preparedItems.sort((a, b) => (a.role === b.role ? 0 : a.role === 'primary' ? -1 : 1));
    if (!destRouted && preparedItems[0]?.driveSource) {
      destRouted = {
        node: preparedItems[0].driveSource.node,
        provider: preparedItems[0].driveSource.provider,
        thresholds: await getStorageThresholds(adminClient),
      };
    }
    if (!destRouted) {
      destRouted = await selectRoutableStorageNode(adminClient, totalIncoming);
    }
    const { node, provider, thresholds } = destRouted;

    // 5. Reserve submission row (snapshotting existing row safely before mutating it)
    if (existing) {
      existingSnapshot = {
        status: existing.status,
        is_locked: existing.is_locked,
        submission_version: existing.submission_version,
        title: existing.title,
        submission_round: existing.submission_round,
        drive_file_id: existing.drive_file_id,
        drive_url: existing.drive_url,
        submitted_at: existing.submitted_at,
        upload_started_at: null,
        external_ref: existing.external_ref,
        external_source: existing.external_source,
      };
      const { error: upErr } = await adminClient
        .from('submissions')
        .update({
          status: 'uploading',
          is_locked: false,
          submission_version: version,
          title: titleFor(payload, blindCode),
          submission_round: payload.round,
          external_ref: payload.external_ref,
          external_source: payload.external_source,
          upload_started_at: new Date().toISOString(),
        })
        .eq('id', existing.id);
      if (upErr) throw new Error(`resubmission reserve failed: ${upErr.message}`);
      reservedSubmissionId = existing.id;
    } else {
      const { data: inserted, error: insErr } = await adminClient
        .from('submissions')
        .insert({
          event_id: resolvedEventId,
          participant_id: profileRow.id,
          submission_round: payload.round,
          title: titleFor(payload, blindCode),
          blind_code: blindCode,
          status: 'uploading',
          submission_version: 1,
          is_locked: false,
          upload_started_at: new Date().toISOString(),
          external_ref: payload.external_ref,
          external_source: payload.external_source,
        })
        .select('id')
        .single();
      if (insErr || !inserted) throw new Error(`submission insert failed: ${insErr?.message ?? 'no row'}`);
      reservedSubmissionId = inserted.id;
    }

    // 6. Answer now: everything that can refuse the request has run and the row is reserved as 'uploading' (a retry
    // of the same external_ref gets 409 IN_PROGRESS until this finishes). Copying into Drive, archiving and finalising
    // run after the response; a failure there rolls back exactly as a failed request does (rollbackFailedImport).
    // The parameters re-bind the reserved ids as plain strings for the closure.
    const finishImport = async (reservedSubmissionId: string, resolvedEventId: string): Promise<void> => {
      // Fetch and check the linked files now that the sender has its answer
      for (const item of preparedItems) {
        if (!item.sourceUrl) continue;
        const resp = await fetch(item.sourceUrl);
        if (!resp.ok) {
          throw new KritiHttpError(`Could not download ${item.filename} (${resp.status})`, 400, 'FILE_UNAVAILABLE');
        }
        const bytes = new Uint8Array(await resp.arrayBuffer());
        const contentType = resp.headers.get('content-type') ?? item.mime;
        const validated = await validateDocumentBytes(
          bytes,
          item.filename,
          contentType,
          item.acceptedList ?? [],
          item.maxAllowed ?? 0,
        );
        if (item.sha256 && item.sha256 !== validated.sha256) {
          throw new KritiHttpError(`${item.filename} checksum mismatch`, 400, 'CHECKSUM_MISMATCH');
        }
        totalIncoming += bytes.length - item.bytesCount;
        item.extension = validated.extension;
        item.mime = validated.mimeType;
        item.bytesCount = bytes.length;
        item.sha256 = validated.sha256;
        item.bytes = bytes;
      }

      const existingNames = await collectSiblingSubmissionNames(
        adminClient,
        resolvedEventId,
        payload.round,
        reservedSubmissionId,
      );

      const eventFolderName = sanitizeStorageSegment(eventName, eventSlug);
      const stored: Array<{
        role: 'primary' | 'extra';
        slotId: string;
        slotHeading: string | null;
        itemKey: string;
        filename: string;
        extension: string;
        mime: string;
        bytes: number;
        sha256: string;
        result: { objectPathOrFileId: string; bucketOrFolderId: string; previewUrl: string | null; sizeBytes: number };
        nodeId: string;
        storageNode: StorageNodeRecord;
        rawBytes?: Uint8Array;
        structured?: { blocks: unknown[] };
      }> = [];

      for (const item of preparedItems) {
        const blindFilename = buildSubmissionFilename({
          title: titleFor(payload, blindCode),
          delegateName: payload.participant.name,
          college: payload.participant.college,
          version,
          extension: item.extension,
          blindCode,
          existingTitles: existingNames,
        });

        const subfolderName = item.role === 'extra' ? item.slotHeading ?? undefined : undefined;
        let result: {
          objectPathOrFileId: string;
          bucketOrFolderId: string;
          previewUrl: string | null;
          sizeBytes: number;
          mimeType?: string;
          sha256?: string | null;
        };

        let storedNode = node;
        let storedProvider = provider;
        let capturedRawBytes: Uint8Array | undefined = item.bytes;

        if (item.driveSourceFileId) {
          const srcEntry = item.driveSource ?? { node, provider };
          if (srcEntry.node.id === node.id && provider.copyBlindDocumentFromDrive) {
            const copied = await provider.copyBlindDocumentFromDrive({
              eventSlug,
              eventFolderName,
              submissionRound: payload.round,
              subfolderName,
              blindFilename,
              sourceFileId: item.driveSourceFileId,
            });
            copiedDriveFiles.push({ provider, id: copied.objectPathOrFileId });
            result = copied;
          } else if (
            srcEntry.provider.downloadObjectBytes &&
            item.bytesCount <= CROSS_NODE_DOWNLOAD_MAX_BYTES
          ) {
            // Cross-node transfer from standby Node A onto active Node C
            const downloadedBytes = await srcEntry.provider.downloadObjectBytes(item.driveSourceFileId);
            capturedRawBytes = downloadedBytes;
            const uploaded = await provider.uploadBlindDocument({
              eventSlug,
              eventFolderName,
              submissionRound: payload.round,
              subfolderName,
              blindFilename,
              mimeType: item.mime,
              bytes: downloadedBytes,
            });
            copiedDriveFiles.push({ provider, id: uploaded.objectPathOrFileId });
            result = uploaded;
          } else {
            // Large (>50 MB) video stays inside the source Google account's event folder without Edge download
            storedNode = srcEntry.node;
            storedProvider = srcEntry.provider;
            const copied = await storedProvider.copyBlindDocumentFromDrive!({
              eventSlug,
              eventFolderName,
              submissionRound: payload.round,
              subfolderName,
              blindFilename,
              sourceFileId: item.driveSourceFileId,
            });
            copiedDriveFiles.push({ provider: storedProvider, id: copied.objectPathOrFileId });
            result = copied;
          }
        } else {
          const uploaded = await provider.uploadBlindDocument({
            eventSlug,
            eventFolderName,
            submissionRound: payload.round,
            subfolderName,
            blindFilename,
            mimeType: item.mime,
            bytes: item.bytes!,
          });
          copiedDriveFiles.push({ provider, id: uploaded.objectPathOrFileId });
          result = uploaded;
        }

        stored.push({
          role: item.role,
          slotId: item.slotId,
          slotHeading: item.slotHeading,
          itemKey: item.itemKey,
          filename: item.filename,
          extension: item.extension,
          mime: item.mime,
          bytes: result.sizeBytes || item.bytesCount,
          sha256: result.sha256 || item.sha256,
          result,
          nodeId: storedNode.id,
          storageNode: storedNode,
          rawBytes: capturedRawBytes,
          ...(item.role === 'primary' && payload.texts.length > 0
            ? { structured: structuredContentFor(payload.texts) }
            : {}),
        });
      }

      // 6. Auto-register any unconfigured KRITI extra upload slots onto events.extra_upload_slots
      const extraStoredItems = stored.filter((s) => s.role === 'extra');
      if (extraStoredItems.length > 0) {
        const merged = mergeKritiExtraSlotsIntoEventConfig({
          existingSlots: event.extra_upload_slots,
          existingExtraEnabled: Boolean(event.extra_upload_enabled),
          round: payload.round,
          incomingExtras: extraStoredItems.map((ex) => ({
            slotId: ex.slotId,
            heading: ex.slotHeading ?? ex.itemKey,
            extension: ex.extension,
            maxBytes: ex.bytes,
          })),
        });
        if (merged.needsUpdate) {
          await adminClient
            .from('events')
            .update({
              extra_upload_slots: merged.updatedSlots,
              extra_upload_enabled: merged.extraUploadEnabled,
            })
            .eq('id', resolvedEventId);
        }
      }

      // 7. Write submission_files & finalize submission
      await adminClient
        .from('submission_files')
        .update({ is_current: false })
        .eq('submission_id', reservedSubmissionId);

      for (const file of stored) {
        const { error: fileErr } = await adminClient.from('submission_files').insert({
          submission_id: reservedSubmissionId,
          storage_node_id: file.nodeId,
          file_slot: file.role,
          file_slot_key: file.role === 'primary' ? 'primary' : file.slotId,
          slot_heading: file.role === 'primary' ? null : file.slotHeading,
          submission_version: version,
          bucket_or_folder_id: file.result.bucketOrFolderId,
          object_path_or_file_id: file.result.objectPathOrFileId,
          drive_preview_url: file.result.previewUrl,
          original_filename: file.filename,
          mime_type: file.mime,
          file_size_bytes: Math.max(1, file.result.sizeBytes),
          sha256_checksum: file.sha256,
          structured_content: file.structured ?? null,
          structured_status: file.structured ? 'ready' : 'not_applicable',
          extraction_version: file.structured ? 2 : 1,
          is_current: true,
        });
        if (fileErr) throw new Error(`file record failed: ${fileErr.message}`);
      }

      const primary = stored.find((s) => s.role === 'primary') ?? stored[0];
      const { data: finalRow, error: finErr } = await adminClient
        .from('submissions')
        .update({
          status: 'final',
          is_locked: true,
          submitted_at: payload.submitted_at,
          submission_version: version,
          drive_file_id: primary.result.objectPathOrFileId,
          drive_url: primary.result.previewUrl,
          upload_started_at: null,
        })
        .eq('id', reservedSubmissionId)
        .select('*')
        .single();
      if (finErr || !finalRow) throw new Error(`finalise failed: ${finErr?.message ?? 'no row'}`);

      await recordUploadUsageAndThresholds(adminClient, node, reservedSubmissionId, totalIncoming, thresholds);

      // Move superseded Drive files into <Event Folder>/archive/ only after new version succeeded
      if (version > 1) {
        await archiveSupersededSubmissionFiles({
          adminClient,
          submissionId: reservedSubmissionId,
          event: { slug: eventSlug, name: eventName },
          submissionRound: payload.round,
          keepFileIds: stored.map((s) => s.result.objectPathOrFileId),
        }).catch((archErr) =>
          console.warn('[ingest-submission] archive move warning:', archErr),
        );
      }

      const uniqueStoredFolders = new Map<string, string>();
      for (const s of stored) {
        if (s.result.bucketOrFolderId) {
          uniqueStoredFolders.set(`${s.nodeId}::${s.result.bucketOrFolderId}`, s.nodeId);
        }
      }
      for (const [key, folderNodeId] of uniqueStoredFolders.entries()) {
        const folderId = key.split('::')[1];
        await syncDriveFolderPermissions(adminClient, {
          nodeId: folderNodeId,
          eventId: resolvedEventId,
          folderId,
        }).catch((syncErr) =>
          console.warn('[ingest-submission] folder permission sync warning:', syncErr),
        );
      }

      await adminClient.from('audit_logs').insert({
        actor_profile_id: null,
        action: 'kriti_ingest',
        entity_type: 'submission',
        entity_id: reservedSubmissionId,
        event_id: resolvedEventId,
        metadata: {
          external_ref: payload.external_ref,
          external_source: payload.external_source,
          event_key: eventSlug,
          round: payload.round,
          blind_code: blindCode,
          version,
          files: stored.map((s) => ({
            item: s.itemKey,
            slot: s.role,
            slot_id: s.slotId,
            mime: s.mime,
            bytes: s.bytes,
          })),
          text_reader: stored.some((s) => Boolean(s.structured)),
        },
      });

      // Pre-convert & cache crisp screening files in the background (already running inside EdgeRuntime.waitUntil)
      for (const s of stored) {
        await warmSubmissionFilePreviewCache({
          adminClient,
          submissionId: reservedSubmissionId,
          fileSlot: s.role,
          fileSlotKey: s.role === 'primary' ? 'primary' : s.slotId,
          submissionVersion: version,
          driveFileId: s.result.objectPathOrFileId,
          originalFilename: s.filename,
          storageNode: s.storageNode,
          preloadedBytes: s.rawBytes,
        }).catch(() => undefined);
      }
    };

    if (!reservedSubmissionId) throw new Error('submission reserve failed: no id');
    if (typeof EdgeRuntime === 'undefined') {
      // Local runs have no background tasks: import inline, so a failure still reaches the catch below
      await finishImport(reservedSubmissionId, resolvedEventId);
    } else {
      EdgeRuntime.waitUntil(
        finishImport(reservedSubmissionId, resolvedEventId).catch(async (err) => {
          console.error('[ingest-submission] background import failed:', err);
          await rollbackFailedImport(err);
        }),
      );
    }

    return jsonResponse(
      {
        ok: true,
        status: 'accepted',
        external_ref: payload.external_ref,
        blind_code: blindCode,
        submission_id: reservedSubmissionId,
      },
      202,
      req,
    );
  } catch (err) {
    await rollbackFailedImport(err);

    if (err instanceof KritiHttpError) {
      return errorResponse(err.message, err.status, err.code, req);
    }
    console.error('[ingest-submission] internal error:', err);
    return errorResponse('Ingest failed. Please retry shortly.', 500, 'INGEST_FAILED', req);
  }
});

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
