const DEFAULT_SUPABASE_URL = 'https://ipezhryryolmebgzploa.supabase.co';
const ALLOWED_PREFIXES = ['/rest/v1', '/storage/v1'];
const UPSTREAM_REQUEST_HEADERS = [
  'accept', 'accept-profile', 'apikey', 'authorization', 'cache-control',
  'content-profile', 'content-range', 'content-type', 'if-match', 'if-none-match',
  'prefer', 'range', 'x-client-info', 'x-supabase-api-version', 'x-upsert',
];
const MAX_REQUEST_BYTES = 6 * 1024 * 1024;
let trafficGuardWarningLogged = false;
const IMAGE_BUCKET_LIMITS = new Map([
  ['frostly-avatars', 3 * 1024 * 1024],
  ['frostly-products', 5 * 1024 * 1024],
  ['frostly-site-assets', 5 * 1024 * 1024],
]);

async function enforceTrafficGuard(request, env, path, response) {
  const guard = env.SECURITY_GUARD;
  const sharedSecret = env.FROSTLY_GUARD_SECRET;
  if (!guard || !sharedSecret) {
    if (env.REQUIRE_TRAFFIC_GUARD === 'true') return response('Traffic protection is not configured', 503);
    if (!trafficGuardWarningLogged) {
      console.warn('Traffic guard is not configured; Supabase proxy requests are not rate limited.');
      trafficGuardWarningLogged = true;
    }
    return null;
  }

  const ip = request.headers.get('CF-Connecting-IP');
  if (!ip) return response('Traffic protection could not identify the client', 503);
  const bucket = path.startsWith('/storage/v1/') ? 'storage' : 'api';
  try {
    const guardResponse = await guard.fetch('https://traffic-guard/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Frostly-Guard-Secret': sharedSecret },
      body: JSON.stringify({ ip, bucket }),
    });
    if (guardResponse.status === 429) {
      const retryAfter = guardResponse.headers.get('Retry-After') || '60';
      const blocked = response('Too many requests. Please wait before trying again.', 429);
      blocked.headers.set('Retry-After', retryAfter);
      return blocked;
    }
    if (!guardResponse.ok) return response('Traffic protection is temporarily unavailable', 503);
    const result = await guardResponse.json();
    if (result.allowed !== true) return response('Traffic protection is temporarily unavailable', 503);
    return null;
  } catch (error) {
    console.error('Traffic guard request failed', { path, error: String(error) });
    return response('Traffic protection is temporarily unavailable', 503);
  }
}

function secureHeaders(headers) {
  headers.set('Cache-Control', 'private, no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('X-Permitted-Cross-Domain-Policies', 'none');
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  headers.set('Origin-Agent-Cluster', '?1');
  headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  return headers;
}

async function readBodyLimited(request, limit) {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return body;
}

function imageMimeType(body) {
  const starts = (...bytes) => bytes.every((byte, index) => body[index] === byte);
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (body.length >= 12 && starts(0x52, 0x49, 0x46, 0x46) && body[8] === 0x57 && body[9] === 0x45 && body[10] === 0x42 && body[11] === 0x50) return 'image/webp';
  return '';
}

export async function onRequest({ request, env }) {
  const incoming = new URL(request.url);
  const prefix = '/api/supabase';
  const path = incoming.pathname.slice(prefix.length) || '/';

  const response = (body, status) => new Response(body, {
    status,
    headers: secureHeaders(new Headers({ 'Content-Type': 'text/plain; charset=utf-8' })),
  });

  if (!ALLOWED_PREFIXES.some((allowed) => path === allowed || path.startsWith(`${allowed}/`))) {
    return response('Not found', 404);
  }

  if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) return response('Method not allowed', 405);
  const origin = request.headers.get('Origin');
  if (origin && origin !== incoming.origin) return response('Cross-origin request denied', 403);
  if (request.headers.get('Sec-Fetch-Site') === 'cross-site') return response('Cross-site request denied', 403);

  const limited = await enforceTrafficGuard(request, env, path, response);
  if (limited) return limited;

  let upstream;
  try {
    upstream = new URL(env.FROSTLY_SUPABASE_URL || DEFAULT_SUPABASE_URL);
  } catch {
    return response('Supabase proxy is not configured', 503);
  }
  if (upstream.protocol !== 'https:' || upstream.hostname !== new URL(DEFAULT_SUPABASE_URL).hostname || upstream.username || upstream.password || upstream.port) {
    return response('Supabase proxy upstream is not allowed', 500);
  }

  const target = new URL(`${path}${incoming.search}`, upstream.origin);
  const headers = new Headers();
  for (const name of UPSTREAM_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const requestInit = {
    method: request.method,
    headers,
    redirect: 'manual',
  };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const declaredLength = Number(request.headers.get('content-length') || 0);
    if (declaredLength > MAX_REQUEST_BYTES) return response('Request body too large', 413);
    const imageBucket = path.match(/^\/storage\/v1\/object\/(frostly-avatars|frostly-products|frostly-site-assets)\//)?.[1];
    const maxBytes = imageBucket ? IMAGE_BUCKET_LIMITS.get(imageBucket) : MAX_REQUEST_BYTES;
    const body = await readBodyLimited(request, maxBytes);
    if (!body) return response('Request body too large', 413);
    if (imageBucket && ['POST', 'PUT'].includes(request.method)) {
      const contentType = (headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
      const actualType = imageMimeType(body);
      if (!actualType) return response('Upload a valid JPEG, PNG, or WebP image', 415);
      // Some browsers and image editors send a missing or nonstandard MIME
      // label. Trust the verified file signature and forward its canonical MIME.
      if (contentType !== actualType) headers.set('content-type', actualType);
    }
    requestInit.body = body;
  }

  try {
    const upstreamResponse = await fetch(new Request(target, requestInit));
    const responseHeaders = secureHeaders(new Headers(upstreamResponse.headers));
    responseHeaders.delete('Set-Cookie');
    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  } catch (error) {
    // Keep the upstream failure visible in Cloudflare logs without exposing
    // request bodies, credentials, or infrastructure details to storefront users.
    console.error('Supabase upstream request failed', { method: request.method, path, error: String(error) });
    return response('Supabase is temporarily unavailable', 502);
  }
}
