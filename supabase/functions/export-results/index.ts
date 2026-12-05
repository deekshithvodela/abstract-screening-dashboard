// KRITI results export (4 Dec 2026): the published shortlist for the events the KRITI registration site sent us.
//
// HMAC-authenticated like ingest-submission (verify_jwt = false; x-kriti-timestamp + x-kriti-signature). Service-role
// reads of the base tables, because get_event_rankings authorises through auth.uid() and has no system caller. The
// response carries no personal data: the sender's own reference, the event key, the round, a status and the publish time.
import { getAdminClient } from '../_shared/auth.ts';
import { errorResponse, getCorsHeaders, jsonResponse } from '../_shared/cors.ts';
import { verifyHmac } from '../_shared/hmac.ts';
import { KritiHttpError, exportStatusFor } from '../_shared/kritiIngest.ts';

interface Body {
  event_keys?: unknown;
  limit?: unknown;
}

const MAX_LIMIT = 500;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: getCorsHeaders(req) });
  }
  try {
    const secret = Deno.env.get('KRITI_INGEST_SECRET');
    if (!secret) throw new KritiHttpError('The KRITI ingest secret is not configured', 503, 'INGEST_NOT_CONFIGURED');
    const rawBody = await req.text();
    const check = await verifyHmac(
      rawBody,
      req.headers.get('x-kriti-timestamp'),
      req.headers.get('x-kriti-signature'),
      secret,
    );
    if (!check.ok) {
      const status = check.code === 'INGEST_NOT_CONFIGURED' ? 503 : 401;
      return errorResponse('Signature check failed', status, check.code, req);
    }

    let body: Body;
    try {
      body = JSON.parse(rawBody) as Body;
    } catch {
      throw new KritiHttpError('The body is not JSON', 400, 'BAD_PAYLOAD');
    }
    const eventKeys = Array.isArray(body.event_keys)
      ? body.event_keys.filter((k): k is string => typeof k === 'string' && k.trim() !== '')
      : [];
    if (eventKeys.length === 0) throw new KritiHttpError('event_keys is required', 400, 'BAD_PAYLOAD');
    const limit = Math.min(MAX_LIMIT, Math.max(1, Number(body.limit) || 200));

    const adminClient = getAdminClient();
    const { data: events, error: evErr } = await adminClient
      .from('events')
      .select('id, slug')
      .in('slug', eventKeys);
    if (evErr) throw new Error(`event lookup failed: ${evErr.message}`);
    if (!events?.length) return jsonResponse({ ok: true, results: [], generated_at: new Date().toISOString() }, 200, req);

    const eventIds = events.map((e) => e.id);
    const slugById = new Map(events.map((e) => [e.id as string, e.slug as string]));

    const { data: subs, error: subErr } = await adminClient
      .from('submissions')
      .select('id, event_id, participant_id, external_ref, external_source, status, submission_round, submitted_at')
      .in('event_id', eventIds)
      .not('external_ref', 'is', null)
      .order('submitted_at', { ascending: true })
      .limit(limit);
    if (subErr) throw new Error(`submission read failed: ${subErr.message}`);

    const { data: regs, error: regErr } = await adminClient
      .from('event_registrations')
      .select('event_id, profile_id, is_finalist, finalist_published, finalist_published_at')
      .in('event_id', eventIds)
      .eq('status', 'active');
    if (regErr) throw new Error(`registration read failed: ${regErr.message}`);

    const regByKey = new Map((regs ?? []).map((r) => [`${r.event_id}:${r.profile_id}`, r]));
    const publishedAtByEvent = new Map<string, string | null>();
    for (const r of regs ?? []) {
      if (r.is_finalist && r.finalist_published && r.finalist_published_at) {
        const key = r.event_id as string;
        const current = publishedAtByEvent.get(key) ?? null;
        if (!current || String(r.finalist_published_at) > current) publishedAtByEvent.set(key, String(r.finalist_published_at));
      }
    }

    const results = (subs ?? []).map((s) => {
      const reg = regByKey.get(`${s.event_id}:${s.participant_id}`);
      const publishedAt = publishedAtByEvent.get(s.event_id as string) ?? null;
      return {
        external_ref: s.external_ref as string,
        event_key: slugById.get(s.event_id as string) ?? '',
        round: s.submission_round,
        status: exportStatusFor({
          isFinalist: Boolean(reg?.is_finalist && reg?.finalist_published),
          publishedAt,
          submissionStatus: String(s.status),
          round: String(s.submission_round),
        }),
        published_at: publishedAt,
      };
    });

    return jsonResponse({ ok: true, results, generated_at: new Date().toISOString() }, 200, req);
  } catch (err) {
    if (err instanceof KritiHttpError) return errorResponse(err.message, err.status, err.code, req);
    console.error('[export-results] internal error:', err);
    return errorResponse('Export failed. Please retry shortly.', 500, 'EXPORT_FAILED', req);
  }
});
