// myklip API worker.
// The browser never sees the TikTok client secret: it only talks to these same-origin
// /api/tiktok/* routes, and this worker exchanges the OAuth code, refreshes tokens and
// forwards chunks to TikTok's pre-signed upload URL.

const TIKTOK_API = 'https://open.tiktokapis.com';
const CALLBACK_PATH = '/tiktok-callback.html';

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=UTF-8', 'Cache-Control': 'no-store' },
  });
}

function fail(status, error, detail) {
  return json({ error, detail: detail || '' }, status);
}

function credentials(env) {
  const key = env.TIKTOK_CLIENT_KEY;
  const secret = env.TIKTOK_CLIENT_SECRET;
  if (!key || !secret) return null;
  return { key, secret };
}

function redirectUri(request) {
  return new URL(request.url).origin + CALLBACK_PATH;
}

async function readJson(request) {
  try {
    const body = await request.json();
    return body && typeof body === 'object' ? body : null;
  } catch {
    return null;
  }
}

async function oauthForm(path, params) {
  return fetch(TIKTOK_API + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cache-Control': 'no-cache' },
    body: new URLSearchParams(params),
  });
}

async function oauthTokenResponse(upstream) {
  const text = await upstream.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  if (!data) return fail(502, 'bad_tiktok_response', text.slice(0, 300));
  if (!upstream.ok || !data.access_token) {
    const detail = data.error_description || data.error || data.message || text.slice(0, 300);
    // TikTok uses 200 with error fields for some OAuth failures.
    return json({ error: data.error || 'oauth_failed', detail }, upstream.ok ? 400 : upstream.status);
  }
  return json({
    access_token: data.access_token,
    expires_in: data.expires_in,
    refresh_token: data.refresh_token,
    refresh_expires_in: data.refresh_expires_in,
    open_id: data.open_id,
    scope: data.scope,
    token_type: data.token_type,
  });
}

function bearer(request) {
  const h = request.headers.get('Authorization') || '';
  return h.startsWith('Bearer ') ? h : '';
}

// forward an authenticated JSON call to a TikTok content posting endpoint
async function forwardAuthed(request, path, body, validate) {
  const auth = bearer(request);
  if (!auth) return fail(401, 'missing_token', 'Connect TikTok first.');
  if (validate) {
    const problem = validate(body);
    if (problem) return fail(400, 'invalid_request', problem);
  }
  const upstream = await fetch(TIKTOK_API + path, {
    method: 'POST',
    headers: { Authorization: auth, 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify(body || {}),
  });
  const text = await upstream.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  if (!data) return fail(502, 'bad_tiktok_response', text.slice(0, 300));
  return json(data, upstream.status);
}

function validateInit(body) {
  if (!body) return 'Missing request body.';
  const { post_info, source_info } = body;
  if (!post_info || typeof post_info !== 'object') return 'Missing post_info.';
  if (!source_info || source_info.source !== 'FILE_UPLOAD') return 'Only FILE_UPLOAD is supported.';
  for (const field of ['video_size', 'chunk_size', 'total_chunk_count']) {
    if (!Number.isInteger(source_info[field]) || source_info[field] <= 0) return 'source_info.' + field + ' must be a positive integer.';
  }
  if (typeof post_info.privacy_level !== 'string' || !post_info.privacy_level) return 'Missing privacy_level.';
  if (post_info.title != null && (typeof post_info.title !== 'string' || post_info.title.length > 2200)) return 'Caption is too long.';
  return '';
}

async function handleApi(request, env) {
  const url = new URL(request.url);
  const route = url.pathname;

  if (route === '/api/tiktok/config' && request.method === 'GET') {
    const creds = credentials(env);
    return json({
      configured: Boolean(creds),
      clientKey: creds ? creds.key : null,
      redirectUri: redirectUri(request),
      scopes: ['user.info.basic', 'video.publish'],
    });
  }

  if (route === '/api/tiktok/token' && request.method === 'POST') {
    const creds = credentials(env);
    if (!creds) return fail(503, 'not_configured', 'Set TIKTOK_CLIENT_KEY and TIKTOK_CLIENT_SECRET on the worker.');
    const body = await readJson(request);
    if (!body || !body.code) return fail(400, 'invalid_request', 'Missing authorization code.');
    const upstream = await oauthForm('/v2/oauth/token/', {
      client_key: creds.key,
      client_secret: creds.secret,
      code: String(body.code),
      grant_type: 'authorization_code',
      redirect_uri: redirectUri(request),
    });
    return oauthTokenResponse(upstream);
  }

  if (route === '/api/tiktok/refresh' && request.method === 'POST') {
    const creds = credentials(env);
    if (!creds) return fail(503, 'not_configured', 'Set TIKTOK_CLIENT_KEY and TIKTOK_CLIENT_SECRET on the worker.');
    const body = await readJson(request);
    if (!body || !body.refreshToken) return fail(400, 'invalid_request', 'Missing refresh token.');
    const upstream = await oauthForm('/v2/oauth/token/', {
      client_key: creds.key,
      client_secret: creds.secret,
      refresh_token: String(body.refreshToken),
      grant_type: 'refresh_token',
    });
    return oauthTokenResponse(upstream);
  }

  if (route === '/api/tiktok/revoke' && request.method === 'POST') {
    const creds = credentials(env);
    if (!creds) return fail(503, 'not_configured', 'TikTok app is not configured.');
    const body = await readJson(request);
    if (!body || !body.token) return fail(400, 'invalid_request', 'Missing token.');
    try {
      await oauthForm('/v2/oauth/revoke/', {
        client_key: creds.key,
        client_secret: creds.secret,
        token: String(body.token),
      });
    } catch {}
    return json({ ok: true });
  }

  if (route === '/api/tiktok/creator-info' && request.method === 'POST') {
    return forwardAuthed(request, '/v2/post/publish/creator_info/query/', {});
  }

  if (route === '/api/tiktok/post/init' && request.method === 'POST') {
    const body = await readJson(request);
    return forwardAuthed(request, '/v2/post/publish/video/init/', body, validateInit);
  }

  if (route === '/api/tiktok/status' && request.method === 'POST') {
    const body = await readJson(request);
    if (!body || !body.publish_id) return fail(400, 'invalid_request', 'Missing publish_id.');
    return forwardAuthed(request, '/v2/post/publish/status/fetch/', { publish_id: String(body.publish_id) });
  }

  if (route === '/api/tiktok/upload' && request.method === 'PUT') {
    const target = url.searchParams.get('url') || '';
    let uploadUrl;
    try { uploadUrl = new URL(target); } catch { return fail(400, 'invalid_upload_url', 'Bad upload URL.'); }
    const host = uploadUrl.hostname.toLowerCase();
    if (uploadUrl.protocol !== 'https:' || !(host === 'tiktokapis.com' || host.endsWith('.tiktokapis.com'))) {
      return fail(400, 'invalid_upload_url', 'Upload URL must be a TikTok upload host.');
    }
    const body = await request.arrayBuffer();
    const headers = new Headers();
    for (const name of ['Content-Type', 'Content-Range']) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    const upstream = await fetch(uploadUrl.toString(), { method: 'PUT', headers, body });
    const out = new Headers({ 'Cache-Control': 'no-store' });
    const range = upstream.headers.get('Content-Range');
    if (range) out.set('Content-Range', range);
    const type = upstream.headers.get('Content-Type');
    if (type) out.set('Content-Type', type);
    return new Response(await upstream.arrayBuffer(), { status: upstream.status, headers: out });
  }

  return fail(404, 'not_found', 'Unknown API route.');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try {
        return await handleApi(request, env);
      } catch (err) {
        return fail(502, 'worker_error', err && err.message ? err.message : 'Unexpected error.');
      }
    }
    return env.ASSETS.fetch(request);
  },
};
