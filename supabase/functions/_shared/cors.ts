function resolveAllowedOrigin(req?: Request): string {
  const configured = Deno.env.get('ALLOWED_ORIGINS') ?? '';
  const allowlist = configured
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (allowlist.length === 0) {
    return '*';
  }

  const reqOrigin = req?.headers.get('Origin')?.trim() ?? '';
  if (reqOrigin && allowlist.includes(reqOrigin)) {
    return reqOrigin;
  }
  return allowlist[0];
}

export const corsHeaders: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-kriti-timestamp, x-kriti-signature',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'X-Content-Type-Options': 'nosniff',
};

export function getCorsHeaders(req?: Request): Record<string, string> {
  const origin = resolveAllowedOrigin(req);
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-kriti-timestamp, x-kriti-signature',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'X-Content-Type-Options': 'nosniff',
    ...(origin !== '*' ? { Vary: 'Origin' } : {}),
  };
}

export function jsonResponse(body: unknown, status = 200, req?: Request): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...getCorsHeaders(req), 'Content-Type': 'application/json' },
  });
}

export function errorResponse(
  message: string,
  status = 400,
  code?: string,
  req?: Request,
): Response {
  return jsonResponse({ error: message, code: code ?? 'BAD_REQUEST' }, status, req);
}
