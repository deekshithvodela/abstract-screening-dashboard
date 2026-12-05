// KRITI ingest (4 Dec 2026): accept one submission from the KRITI registration site.
//
// This is the only function that runs without a Supabase JWT (verify_jwt = false in supabase/config.toml). It checks
// an HMAC shared secret on the raw body before parsing anything, then writes through the service role. It never trusts
// the caller's claims about a file: the bytes are downloaded, validated by magic bytes and size, and stored on a node
// the router picks. A Drive video (drive_file_id) is the exception: KRITI uploads it into Node A's own Drive, so it is
// checked from Drive's metadata (KRITI upload folder, size, format) and copied inside Drive, never downloaded. A resend for the same (external_source, external_ref) replaces the files and bumps the version; it
// never creates a second submission.
import { getAdminClient } from '../_shared/auth.ts';
import { generateUniqueEventBlindCode } from '../_shared/blindCode.ts';
import { errorResponse, getCorsHeaders, jsonResponse } from '../_shared/cors.ts';
import { validateDocumentBytes } from '../_shared/fileMagic.ts';
import { verifyHmac } from '../_shared/hmac.ts';
import {
  canReplaceSubmission,
  checkKritiDriveSource,
  KritiHttpError,
  parseIngestPayload,
  structuredContentFor,
  titleFor,
  type IngestPayload,
} from '../_shared/kritiIngest.ts';
import {
  createProviderForNode,
  getStorageThresholds,
  recordUploadUsageAndThresholds,
  selectRoutableStorageNode,
} from '../_shared/storage/StorageService.ts';
import type { StorageNodeRecord, StorageProvider } from '../_shared/storage/StorageProvider.ts';

const TEXT_MIME = 'text/plain';
// the same video defaults submit-video-file uses
const DEFAULT_VIDEO_EXTENSIONS = ['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v'];
const DEFAULT_VIDEO_MAX_BYTES = 100 * 1024 * 1024;

/** The node whose Drive account holds KRITI's videos (KRITI_DRIVE_NODE_KEY, default node_a). */
async function kritiDriveNode(adminClient: ReturnType<typeof getAdminClient>) {
  const key = (Deno.env.get('KRITI_DRIVE_NODE_KEY') ?? 'node_a').trim() || 'node_a';
  const { data, error } = await adminClient
    .from('storage_nodes')
    .select('*')
    .eq('node_key', key)
    .eq('is_active', true)
    .maybeSingle();
  if (error) throw new Error(`storage node lookup failed: ${error.message}`);
  if (!data || (data as StorageNodeRecord).provider_type !== 'google_drive') {
    throw new KritiHttpError('The KRITI Drive node is not active', 503, 'DRIVE_NOT_CONFIGURED');
  }
  const node = data as StorageNodeRecord;
  return { node, provider: createProviderForNode(node), thresholds: await getStorageThresholds(adminClient) };
}

function requireSecret(): string {
  const secret = Deno.env.get('KRITI_INGEST_SECRET');
  if (!secret) {
    throw new KritiHttpError('The KRITI ingest secret is not configured', 503, 'INGEST_NOT_CONFIGURED');
  }
  return secret;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: getCorsHeaders(req) });
  }
  let reservedSubmissionId: string | null = null;
  const copiedDriveFiles: { provider: StorageProvider; id: string }[] = [];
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
      return errorResponse('Signature check failed', status, check.code, req);
    }

    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      throw new KritiHttpError('The body is not JSON', 400, 'BAD_PAYLOAD');
    }
    const payload = parseIngestPayload(body);
    const adminClient = getAdminClient();

    // 1. the event, by our event key (their events.slug)
    const { data: event, error: evErr } = await adminClient
      .from('events')
      .select('*')
      .eq('slug', payload.event_key)
      .maybeSingle();
    if (evErr) throw new Error(`event lookup failed: ${evErr.message}`);
    if (!event) throw new KritiHttpError('Event not found', 404, 'EVENT_NOT_FOUND');
    if (event.status !== 'active') throw new KritiHttpError('This event is not accepting submissions', 409, 'EVENT_NOT_ACCEPTING');

    // 2. the participant: a profile by email, registered for this event
    const { data: profileRow, error: profErr } = await adminClient
      .from('profiles')
      .upsert(
        {
          email: payload.participant.email,
          full_name: payload.participant.name,
          ...(payload.participant.college ? { college: payload.participant.college } : {}),
        },
        { onConflict: 'email' },
      )
      .select('id, email')
      .single();
    if (profErr || !profileRow) throw new Error(`profile upsert failed: ${profErr?.message ?? 'no row'}`);

    const { error: regErr } = await adminClient
      .from('event_registrations')
      .upsert(
        {
          event_id: event.id,
          profile_id: profileRow.id,
          registration_source: 'import',
          status: 'active',
        },
        { onConflict: 'event_id,profile_id' },
      );
    if (regErr) throw new Error(`registration upsert failed: ${regErr.message}`);

    // 3. an existing submission for this reference (idempotency + resends)
    const { data: existing, error: exErr } = await adminClient
      .from('submissions')
      .select('*')
      .eq('external_source', payload.external_source)
      .eq('external_ref', payload.external_ref)
      .maybeSingle();
    if (exErr) throw new Error(`submission lookup failed: ${exErr.message}`);

    if (payload.action === 'withdrawn') {
      if (!existing) return jsonResponse({ ok: true, external_ref: payload.external_ref, status: 'not_found' }, 200, req);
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
        event_id: event.id,
        metadata: { external_ref: payload.external_ref, external_source: payload.external_source },
      });
      return jsonResponse({ ok: true, external_ref: payload.external_ref, status: 'archived' }, 200, req);
    }

    let blindCode: string;
    let version = 1;
    if (existing) {
      // a resend replaces files only before judging starts or after an explicit archive; a scored submission is not overwritten
      if (!canReplaceSubmission(existing.status)) {
        throw new KritiHttpError('A submission for this reference is already being processed', 409, 'IN_PROGRESS');
      }
      blindCode = existing.blind_code ?? (await generateUniqueEventBlindCode(adminClient, event.id));
      version = Number(existing.submission_version ?? 1) + 1;
      const { error: upErr } = await adminClient
        .from('submissions')
        .update({
          status: 'uploading',
          is_locked: false,
          submission_version: version,
          title: titleFor(payload, blindCode),
          submission_round: payload.round,
          upload_started_at: new Date().toISOString(),
        })
        .eq('id', existing.id);
      if (upErr) throw new Error(`resubmission failed: ${upErr.message}`);
      reservedSubmissionId = existing.id;
    } else {
      blindCode = await generateUniqueEventBlindCode(adminClient, event.id);
      const { data: inserted, error: insErr } = await adminClient
        .from('submissions')
        .insert({
          event_id: event.id,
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
    if (!reservedSubmissionId) throw new Error('no submission row was reserved');

    // 4. the files: download link files from the sender's short-lived links, validate the bytes, store them.
    //    Drive videos (drive_file_id) are already in Node A's Drive: they are checked from Drive's metadata and copied
    //    inside Drive, never downloaded, so a large video never passes through this function.
    const maxBytes = Number(event.max_file_size_bytes ?? 10 * 1024 * 1024);
    const accepted = Array.isArray(event.accepted_extensions) && event.accepted_extensions.length
      ? event.accepted_extensions
      : ['.pdf'];
    const stored: { itemKey: string; filename: string; mime: string; bytes: number; sha256: string; result: { objectPathOrFileId: string; bucketOrFolderId: string; previewUrl: string | null; sizeBytes: number }; nodeId: string; structured?: { blocks: unknown[] } }[] = [];

    let totalIncoming = 0;
    const incoming: { itemKey: string; filename: string; mime: string; bytes: Uint8Array; sha256: string }[] = [];
    const linkFiles = payload.files.filter((f) => !f.drive_file_id);
    const driveFiles = payload.files.filter((f) => Boolean(f.drive_file_id));
    for (const f of linkFiles) {
      const resp = await fetch(f.url as string);
      if (!resp.ok) throw new KritiHttpError(`Could not download ${f.filename}`, 400, 'FILE_UNAVAILABLE');
      const bytes = new Uint8Array(await resp.arrayBuffer());
      const validated = await validateDocumentBytes(
        bytes,
        f.filename,
        resp.headers.get('content-type') ?? f.mime,
        accepted,
        maxBytes,
      );
      if (f.sha256 && f.sha256 !== validated.sha256) {
        throw new KritiHttpError(`${f.filename} was altered in transit`, 400, 'CHECKSUM_MISMATCH');
      }
      incoming.push({ itemKey: f.item_key, filename: f.filename, mime: validated.mimeType, bytes, sha256: validated.sha256 });
      totalIncoming += bytes.length;
    }

    // A text-only submission (our text abstract) becomes a small reader file, so judges still have one stored object.
    if (incoming.length === 0 && driveFiles.length === 0 && payload.texts.length) {
      const text = payload.texts.map((t) => `${t.label}\n${t.text}`).join('\n\n');
      const bytes = new TextEncoder().encode(text);
      incoming.push({ itemKey: 'abstract', filename: `${blindCode}-abstract.txt`, mime: TEXT_MIME, bytes, sha256: await sha256Hex(bytes) });
      totalIncoming += bytes.length;
    }
    // A Drive video lives on one Drive account, so that whole submission is stored on that node (Node A by default).
    const checkedDrive: { file: IngestPayload['files'][number]; mimeType: string; size: number }[] = [];
    let routed: Awaited<ReturnType<typeof selectRoutableStorageNode>>;
    if (driveFiles.length) {
      routed = await kritiDriveNode(adminClient);
      if (!routed.provider.inspectDriveSource || !routed.provider.copyBlindDocumentFromDrive) {
        throw new KritiHttpError('The KRITI Drive node cannot copy files', 503, 'DRIVE_NOT_CONFIGURED');
      }
      const finals = payload.round === 'finals';
      const videoAccepted: string[] = (finals ? event.finals_accepted_extensions : event.accepted_extensions)?.length
        ? (finals ? event.finals_accepted_extensions : event.accepted_extensions)
        : DEFAULT_VIDEO_EXTENSIONS;
      const videoMax = Number(
        (finals ? event.finals_video_max_file_size_bytes : event.video_max_file_size_bytes) ?? DEFAULT_VIDEO_MAX_BYTES,
      );
      for (const f of driveFiles) {
        const source = await routed.provider.inspectDriveSource(f.drive_file_id as string);
        if (!source) throw new KritiHttpError(`${f.filename} is no longer available`, 400, 'FILE_UNAVAILABLE');
        const { mimeType } = checkKritiDriveSource({
          file: f,
          meta: source.meta,
          parentParents: source.parentParents,
          kritiRootFolderId: (Deno.env.get('KRITI_DRIVE_FOLDER_ID') ?? '').trim(),
          acceptedExtensions: videoAccepted,
          maxBytes: videoMax,
        });
        checkedDrive.push({ file: f, mimeType, size: source.meta.size });
        totalIncoming += source.meta.size;
      }
      // the router's stop threshold, applied to the pinned node (a full node is retried later, never overfilled)
      const projectedPct = ((routed.node.used_storage_bytes + totalIncoming) / routed.node.capacity_limit_bytes) * 100;
      if (!(projectedPct < routed.thresholds.stop_threshold_pct)) {
        throw new KritiHttpError('The KRITI Drive node is full', 503, 'STORAGE_FULL');
      }
    }

    if (incoming.length === 0 && checkedDrive.length === 0) {
      throw new KritiHttpError('The submission has no file or text', 400, 'EMPTY_SUBMISSION');
    }

    if (!driveFiles.length) routed = await selectRoutableStorageNode(adminClient, totalIncoming);
    const { node, provider, thresholds } = routed!;
    const eventFolderName = event.slug;

    for (const [index, file] of incoming.entries()) {
      const uploaded = await provider.uploadBlindDocument({
        eventSlug: event.slug,
        eventFolderName,
        submissionRound: payload.round,
        blindFilename: `${blindCode}-${file.filename}`,
        mimeType: file.mime,
        bytes: file.bytes,
      });
      stored.push({
        itemKey: file.itemKey,
        filename: file.filename,
        mime: file.mime,
        bytes: file.bytes.length,
        sha256: file.sha256,
        result: uploaded,
        nodeId: node.id,
        ...(index === 0 && payload.texts.length ? { structured: structuredContentFor(payload.texts) } : {}),
      });
    }

    for (const d of checkedDrive) {
      const copied = await provider.copyBlindDocumentFromDrive!({
        eventSlug: event.slug,
        eventFolderName,
        submissionRound: payload.round,
        blindFilename: `${blindCode}-${d.file.filename}`,
        sourceFileId: d.file.drive_file_id as string,
      });
      copiedDriveFiles.push({ provider, id: copied.objectPathOrFileId });
      stored.push({
        itemKey: d.file.item_key,
        filename: d.file.filename,
        mime: d.mimeType,
        bytes: copied.sizeBytes || d.size,
        sha256: copied.sha256 ?? '',
        result: copied,
        nodeId: node.id,
        ...(stored.length === 0 && payload.texts.length ? { structured: structuredContentFor(payload.texts) } : {}),
      });
    }

    // 5. rows: one current per slot; older versions stop being current on a resend
    await adminClient.from('submission_files').update({ is_current: false }).eq('submission_id', reservedSubmissionId);
    for (const [index, file] of stored.entries()) {
      const isPrimary = index === 0;
      const { error: fileErr } = await adminClient.from('submission_files').insert({
        submission_id: reservedSubmissionId,
        storage_node_id: file.nodeId,
        file_slot: isPrimary ? 'primary' : 'extra',
        file_slot_key: isPrimary ? 'primary' : file.itemKey,
        slot_heading: isPrimary ? null : file.itemKey,
        submission_version: version,
        bucket_or_folder_id: file.result.bucketOrFolderId,
        object_path_or_file_id: file.result.objectPathOrFileId,
        drive_preview_url: file.result.previewUrl,
        original_filename: file.filename,
        mime_type: file.mime,
        file_size_bytes: file.result.sizeBytes,
        sha256_checksum: file.sha256,
        structured_content: file.structured ?? null,
        structured_status: file.structured ? 'ready' : 'not_applicable',
        extraction_version: file.structured ? 2 : 1,
        is_current: true,
      });
      if (fileErr) throw new Error(`file record failed: ${fileErr.message}`);
    }

    const primary = stored[0];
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

    await adminClient.from('audit_logs').insert({
      actor_profile_id: null,
      action: 'kriti_ingest',
      entity_type: 'submission',
      entity_id: reservedSubmissionId,
      event_id: event.id,
      metadata: {
        external_ref: payload.external_ref,
        external_source: payload.external_source,
        event_key: event.slug,
        round: payload.round,
        blind_code: blindCode,
        version,
        files: stored.map((s) => ({ item: s.itemKey, mime: s.mime, bytes: s.bytes })),
        text_reader: stored.some((s) => Boolean(s.structured)),
      },
    });

    return jsonResponse(
      { ok: true, external_ref: payload.external_ref, blind_code: blindCode, submission_id: finalRow.id },
      200,
      req,
    );
  } catch (err) {
    // a copy made for a request that then failed is removed again (the KRITI original is never touched)
    for (const c of copiedDriveFiles) await c.provider.deleteObject(c.id).catch(() => undefined);
    if (reservedSubmissionId) {
      // a failure after the row is reserved must not leave a half submission behind
      try {
        const adminClient = getAdminClient();
        await adminClient.from('submissions').delete().eq('id', reservedSubmissionId).eq('status', 'uploading');
      } catch {
        // best effort; the row stays 'uploading' and is cleaned up like any abandoned upload
      }
    }
    if (err instanceof KritiHttpError) return errorResponse(err.message, err.status, err.code, req);
    console.error('[ingest-submission] internal error:', err);
    return errorResponse('Ingest failed. Please retry shortly.', 500, 'INGEST_FAILED', req);
  }
});

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
