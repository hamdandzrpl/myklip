// myklip: Drive to TikTok
// Videos are read from Drive in this tab and sent in chunks through the worker to
// TikTok's Content Posting API (Direct Post, FILE_UPLOAD). No scheduling: TikTok's API
// publishes as soon as the upload finishes.
(() => {
  const API_BASE = '/api/tiktok';
  const TOKEN_KEY = 'myklip-tiktok-token';
  const STORE_KEY = 'myklip-tiktok-uploaded';
  const LAST_KEY = 'myklip-tiktok-last';
  const STATE_KEY = 'myklip-tiktok-state';
  const DEFAULT_NOTE = 'Connect Google Drive (read-only) to pick a video and TikTok to post it. myklip asks TikTok only for your basic profile and permission to publish videos.';

  const PRIVACY_LABELS = {
    PUBLIC_TO_EVERYONE: 'Everyone',
    MUTUAL_FOLLOW_FRIENDS: 'Friends',
    FOLLOWER_OF_CREATOR: 'Followers',
    SELF_ONLY: 'Only me',
  };

  const PRIVACY_HINTS = {
    PUBLIC_TO_EVERYONE: 'Anyone on TikTok',
    MUTUAL_FOLLOW_FRIENDS: 'People you follow back',
    FOLLOWER_OF_CREATOR: 'People who follow you',
    SELF_ONLY: 'Only visible to you',
  };

  const ERROR_HINTS = {
    unaudited_client_can_only_post_to_private_accounts: 'TikTok has not approved the Content Posting API audit for this app yet. Until it does, the TikTok account itself must be set to Private in the TikTok app (Settings and privacy, Privacy, Private account) AND visibility must be Only me. Paid partnership and Promotes your business must also be off. To post publicly from a public account, wait for the Direct Post audit approval or upload manually in the TikTok app.',
    privacy_level_option_mismatch: 'That visibility is not allowed for this TikTok account. Pick one of the listed options or reconnect TikTok.',
    scope_not_authorized: 'TikTok did not grant permission to publish. Disconnect TikTok, connect again and approve video posting.',
    access_token_invalid: 'TikTok session expired. Connect TikTok again.',
    session_expired: 'TikTok session expired. Connect TikTok again.',
    spam_risk_too_many_posts: 'This TikTok account reached its daily posting limit. Try again later.',
    reached_active_user_cap: 'The app reached TikTok\'s daily quota for posting. Try again tomorrow.',
    spam_risk_user_banned_from_posting: 'TikTok has blocked this account from posting through the API.',
    rate_limit_exceeded: 'TikTok rate limit reached. Wait a minute and try again.',
    not_configured: 'TikTok API is not configured on this server yet.',
  };

  const $ = id => document.getElementById(id);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  const loadStore = () => {
    try {
      const s = JSON.parse(localStorage.getItem(STORE_KEY));
      return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
    } catch { return {}; }
  };
  const saveStore = s => { try { localStorage.setItem(STORE_KEY, JSON.stringify(s)); } catch {} };

  const loadLast = () => { try { return JSON.parse(localStorage.getItem(LAST_KEY)) || {}; } catch { return {}; } };
  const saveLast = patch => { try { localStorage.setItem(LAST_KEY, JSON.stringify(Object.assign(loadLast(), patch))); } catch {} };
  function clearLastFile() {
    const last = loadLast();
    if (!last.folder) return;
    try { localStorage.setItem(LAST_KEY, JSON.stringify({ folder: last.folder })); } catch {}
  }

  class TtError extends Error {
    constructor(code, message) { super(message || code); this.code = code; }
  }

  let config = null;
  let ttToken = loadTikTokToken();
  let creator = null;
  let pickedFolder = null;
  let pickedFile = null;
  let formOpen = false;
  let uploading = false;
  let refreshing = null;

  function loadTikTokToken() {
    try {
      const t = JSON.parse(localStorage.getItem(TOKEN_KEY));
      if (!t || (!t.access_token && !t.refresh_token)) return null;
      if (t.refresh_expires_at && t.refresh_expires_at < Date.now() + 60000) return null;
      return t;
    } catch { return null; }
  }

  function saveTokenFromResponse(data, previousRefresh) {
    const now = Date.now();
    const tok = {
      access_token: data.access_token,
      expires_at: now + (Number(data.expires_in) || 86400) * 1000,
      refresh_token: data.refresh_token || previousRefresh || (ttToken && ttToken.refresh_token) || null,
      refresh_expires_at: data.refresh_expires_in
        ? now + Number(data.refresh_expires_in) * 1000
        : ((ttToken && ttToken.refresh_expires_at) || null),
      open_id: data.open_id || (ttToken && ttToken.open_id) || null,
      scope: data.scope || (ttToken && ttToken.scope) || '',
    };
    ttToken = tok;
    try { localStorage.setItem(TOKEN_KEY, JSON.stringify(tok)); } catch {}
  }

  function friendlyError(code, message) {
    if (code && ERROR_HINTS[code]) return ERROR_HINTS[code];
    return message || 'Something went wrong.';
  }

  function fmtDuration(sec) {
    sec = Math.max(0, Math.round(sec));
    if (sec < 60) return sec + 's';
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return m + 'm' + (s ? ' ' + s + 's' : '');
  }

  function fmtSize(n) {
    if (n > 1e9) return (n / 1e9).toFixed(1) + ' GB';
    if (n > 1e6) return (n / 1e6).toFixed(1) + ' MB';
    return Math.round(n / 1e3) + ' KB';
  }

  function googleToken() {
    const bridge = window.myklipGoogle;
    return (bridge && bridge.getToken()) || null;
  }

  function setNote(text) { $('tt-note').textContent = text; }
  function showError(msg) {
    const el = $('tt-error');
    el.hidden = !msg;
    el.textContent = msg || '';
  }
  function showUploadError(msg) {
    const el = $('tt-upload-error');
    el.hidden = !msg;
    el.textContent = msg || '';
  }

  // ---------- worker API ----------

  async function exchangeCode(code) {
    const res = await fetch(API_BASE + '/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
      throw new TtError(data.error || 'oauth_failed', data.detail || 'TikTok token exchange failed.');
    }
    saveTokenFromResponse(data, null);
  }

  async function refreshTikTokToken(force) {
    if (!ttToken || !ttToken.refresh_token) {
      throw new TtError('session_expired', 'TikTok session expired. Connect TikTok again.');
    }
    if (!force && ttToken.access_token && Date.now() < ttToken.expires_at - 60000) return ttToken;
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const res = await fetch(API_BASE + '/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: ttToken.refresh_token }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.access_token) {
        clearTikTokSession(false);
        throw new TtError('session_expired', data.detail || 'TikTok session expired. Connect TikTok again.');
      }
      saveTokenFromResponse(data, ttToken.refresh_token);
      return ttToken;
    })().finally(() => { refreshing = null; });
    return refreshing;
  }

  async function tiktokFetch(path, opts = {}) {
    const headers = {};
    if (opts.token) headers.Authorization = 'Bearer ' + opts.token;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json; charset=UTF-8';
    return fetch(API_BASE + path, {
      method: opts.method || 'POST',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  }

  async function ttApi(path, opts = {}) {
    if (!ttToken) throw new TtError('not_connected', 'Connect TikTok first.');
    if (!ttToken.access_token || Date.now() > ttToken.expires_at - 60000) await refreshTikTokToken();
    let res = await tiktokFetch(path, Object.assign({}, opts, { token: ttToken.access_token }));
    let data = await res.json().catch(() => null);
    const tokenError = () => data && data.error && typeof data.error === 'object' && data.error.code === 'access_token_invalid';
    if (res.status === 401 && tokenError()) {
      await refreshTikTokToken(true);
      res = await tiktokFetch(path, Object.assign({}, opts, { token: ttToken.access_token }));
      data = await res.json().catch(() => null);
    }
    if (!data) throw new TtError('bad_response', 'TikTok returned an unreadable response (' + res.status + ').');
    const apiErr = data.error && typeof data.error === 'object' ? data.error : null;
    if (!res.ok || (apiErr && apiErr.code && apiErr.code !== 'ok')) {
      const code = (apiErr && apiErr.code) || (typeof data.error === 'string' ? data.error : 'http_' + res.status);
      const message = (apiErr && apiErr.message) || data.detail || data.error_description || ('TikTok request failed (' + res.status + ').');
      throw new TtError(code, friendlyError(code, message));
    }
    return data;
  }

  // ---------- auth + account ----------

  function signInTikTok() {
    if (!config || !config.configured) {
      showError('TikTok API is not configured on this server yet. Add TIKTOK_CLIENT_KEY and TIKTOK_CLIENT_SECRET to the worker.');
      return;
    }
    showError(null);
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const state = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    try { sessionStorage.setItem(STATE_KEY, state); } catch {}
    const params = new URLSearchParams({
      client_key: config.clientKey,
      scope: (config.scopes || ['user.info.basic', 'video.publish']).join(','),
      response_type: 'code',
      redirect_uri: config.redirectUri,
      state,
    });
    const url = 'https://www.tiktok.com/v2/auth/authorize/?' + params.toString();
    const w = window.open(url, 'myklip-tiktok-oauth', 'width=520,height=700');
    if (!w) showError('The TikTok login popup was blocked. Allow popups for this site and try again.');
  }

  async function handleCallback(msg) {
    let expected = null;
    try { expected = sessionStorage.getItem(STATE_KEY); sessionStorage.removeItem(STATE_KEY); } catch {}
    if (msg.error) { showError('TikTok login failed: ' + msg.error); return; }
    if (!expected || msg.state !== expected) { showError('TikTok login state did not match. Try connecting again.'); return; }
    if (!msg.code) { showError('TikTok did not return an authorization code.'); return; }
    showError(null);
    setNote('Connecting to TikTok...');
    try {
      await exchangeCode(msg.code);
    } catch (err) {
      setNote(DEFAULT_NOTE);
      showError('TikTok login failed: ' + friendlyError(err.code, err.message));
      return;
    }
    syncAccountUI();
    setNote('Connected to TikTok. Loading account...');
    try {
      await loadCreator();
      setNote('Connected to TikTok as @' + (creator.creator_username || '') + '. Every post needs confirmation here; nothing runs in the background.');
      maybeRestoreFolder();
    } catch (err) {
      showError('Connected to TikTok, but the account could not be loaded: ' + friendlyError(err.code, err.message) + ' Disconnect and connect again.');
    }
    syncAccountUI();
  }

  function clearTikTokSession(revoke) {
    const old = ttToken;
    ttToken = null;
    creator = null;
    pickedFile = null;
    formOpen = false;
    try { localStorage.removeItem(TOKEN_KEY); } catch {}
    if (revoke && old) {
      const token = old.refresh_token || old.access_token;
      fetch(API_BASE + '/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      }).catch(() => {});
    }
    setNote(DEFAULT_NOTE);
    syncAccountUI();
  }

  function disconnectTikTok() {
    clearTikTokSession(true);
    pickedFolder = null;
    $('tt-files').innerHTML = '';
    $('tt-form-panel').hidden = true;
    $('tt-upload-error').hidden = true;
    $('tt-done').hidden = true;
    $('tt-progress').hidden = true;
    showError(null);
    syncAccountUI();
  }

  async function loadCreator() {
    const data = await ttApi('/creator-info');
    creator = data.data || {};
    renderCreator();
    populatePrivacy();
    syncAccountUI();
  }

  function renderCreator() {
    const box = $('tt-account');
    if (!creator) { box.hidden = true; return; }
    box.hidden = false;
    $('tt-name').textContent = creator.creator_nickname || creator.creator_username || 'TikTok account';
    $('tt-username').textContent = creator.creator_username ? '@' + creator.creator_username : 'TikTok account';
    const av = $('tt-avatar');
    av.innerHTML = '';
    if (creator.creator_avatar_url) {
      const img = document.createElement('img');
      img.src = creator.creator_avatar_url;
      img.alt = '';
      img.referrerPolicy = 'no-referrer';
      av.appendChild(img);
    } else {
      av.textContent = (creator.creator_nickname || creator.creator_username || '?').trim().charAt(0).toUpperCase();
    }
    updateLimits();
    updatePreview();
  }

  function updatePreview() {
    const img = $('tt-preview-thumb');
    const fallback = $('tt-preview-fallback');
    const dur = $('tt-preview-dur');
    const title = $('tt-preview-title');
    const handle = $('tt-preview-handle');
    if (!img || !title || !handle) return;
    const f = pickedFile;
    const thumb = f && f.thumbnailLink ? f.thumbnailLink.replace(/=s\d+(-c)?$/, '=s720') : '';
    if (thumb) {
      img.onerror = () => { img.hidden = true; if (fallback) fallback.hidden = false; };
      img.onload = () => { img.hidden = false; if (fallback) fallback.hidden = true; };
      img.src = thumb;
      img.hidden = !img.complete || !img.naturalWidth;
      if (fallback) fallback.hidden = !img.hidden;
    } else {
      img.removeAttribute('src');
      img.hidden = true;
      if (fallback) fallback.hidden = false;
    }
    const base = f ? (f.name || '').replace(/\.[^.]+$/, '') : 'Your clip';
    const caption = (($('tt-caption') && $('tt-caption').value) || '').trim().split('\n')[0];
    title.textContent = caption || base;
    handle.textContent = creator && creator.creator_username ? '@' + creator.creator_username : '@you';
    const d = f && f.videoMediaMetadata && f.videoMediaMetadata.durationMs;
    if (dur) {
      dur.hidden = !d;
      if (d) dur.textContent = fmtDuration(d / 1000);
    }
  }

  function updateCaptionCount() {
    const el = $('tt-caption');
    const count = $('tt-caption-count');
    if (!el) return;
    if (count) {
      count.textContent = el.value.length + ' / 2200';
      count.dataset.near = el.value.length > 2000 ? 'on' : 'off';
    }
    updatePreview();
  }

  function addHashtag(tag) {
    const el = $('tt-caption');
    if (!el) return;
    const cur = el.value;
    if (!cur.toLowerCase().includes(tag.toLowerCase())) {
      const sep = cur && !/\s$/.test(cur) ? ' ' : '';
      el.value = (cur + sep + tag).slice(0, 2200);
    }
    updateCaptionCount();
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }

  function updateLimits() {
    const bits = [];
    if (creator && creator.max_video_post_duration_sec) {
      bits.push('This TikTok account can post videos up to ' + fmtDuration(creator.max_video_post_duration_sec) + '.');
    }
    const d = pickedFile && pickedFile.videoMediaMetadata && pickedFile.videoMediaMetadata.durationMs;
    if (d) bits.push('Selected video: ' + fmtDuration(d / 1000) + '.');
    $('tt-limits').textContent = bits.join(' ');
  }

  function populatePrivacy() {
    const sel = $('tt-privacy');
    const prev = sel.value;
    sel.innerHTML = '';
    const options = creator && Array.isArray(creator.privacy_level_options) ? creator.privacy_level_options : [];
    options.forEach(value => {
      const o = document.createElement('option');
      o.value = value;
      o.textContent = PRIVACY_LABELS[value] || value;
      sel.appendChild(o);
    });
    if (options.includes(prev)) sel.value = prev;
    else if (options.includes('SELF_ONLY')) sel.value = 'SELF_ONLY';
    else if (options.length) sel.value = options[0];

    const cards = $('tt-privacy-cards');
    if (cards) {
      cards.innerHTML = '';
      const order = ['PUBLIC_TO_EVERYONE', 'FOLLOWER_OF_CREATOR', 'MUTUAL_FOLLOW_FRIENDS', 'SELF_ONLY'];
      const ranked = options.slice().sort((a, b) => {
        const ia = order.indexOf(a), ib = order.indexOf(b);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
      });
      ranked.forEach(value => {
        const label = document.createElement('label');
        label.className = 'tt-radio';
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = 'tt-privacy-choice';
        input.value = value;
        input.checked = value === sel.value;
        input.addEventListener('change', () => { if (input.checked) sel.value = value; });
        const dot = document.createElement('span');
        dot.className = 'tt-radio__dot';
        const text = document.createElement('span');
        text.className = 'tt-radio__text';
        const b = document.createElement('b');
        b.textContent = PRIVACY_LABELS[value] || value;
        text.appendChild(b);
        if (PRIVACY_HINTS[value]) {
          const hint = document.createElement('span');
          hint.textContent = PRIVACY_HINTS[value];
          text.appendChild(hint);
        }
        label.appendChild(input);
        label.appendChild(dot);
        label.appendChild(text);
        cards.appendChild(label);
      });
    }

    const setToggle = (id, allowed) => {
      const cb = $(id);
      cb.disabled = !allowed;
      cb.checked = allowed;
      cb.title = allowed ? '' : 'Turned off in the creator\'s TikTok settings';
    };
    setToggle('tt-allow-comment', !creator || !creator.comment_disabled);
    setToggle('tt-allow-duet', !creator || !creator.duet_disabled);
    setToggle('tt-allow-stitch', !creator || !creator.stitch_disabled);
  }

  function syncAccountUI() {
    const g = googleToken();
    const gs = $('tt-google-state');
    gs.textContent = g ? 'Google Drive: connected' : 'Google Drive: not connected';
    gs.dataset.state = g ? 'on' : 'off';
    $('tt-google-login').hidden = !!g;

    const on = !!ttToken;
    $('tt-login').hidden = on;
    $('tt-logout').hidden = !on;
    $('tt-login').disabled = !config || !config.configured;
    $('tt-track-panel').hidden = !on;
    if ($('tt-conn-google')) $('tt-conn-google').dataset.state = g ? 'on' : 'off';
    if ($('tt-conn-tiktok')) $('tt-conn-tiktok').dataset.state = on ? 'on' : 'off';
    renderCreator();

    const canPick = on && !!g && !!creator;
    if ($('tt-onboard')) $('tt-onboard').hidden = canPick;
    $('tt-pick-panel').hidden = !canPick;
    $('tt-form-panel').hidden = !(canPick && (pickedFile || formOpen));
    $('tt-post').disabled = uploading || !pickedFile;
    updatePreview();
    renderTracking();
  }

  function onGoogleAuthChange() {
    if (!googleToken()) {
      pickedFolder = null;
      pickedFile = null;
      formOpen = false;
      $('tt-files').innerHTML = '';
    }
    syncAccountUI();
    if (googleToken()) maybeRestoreFolder();
  }

  // ---------- drive picker ----------

  async function listDrive(q, orderBy) {
    const g = googleToken();
    if (!g) throw new Error('Connect Google Drive first.');
    const params = new URLSearchParams({
      q,
      fields: 'files(id,name,mimeType,size,modifiedTime,thumbnailLink,videoMediaMetadata)',
      pageSize: '100',
      orderBy,
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    const res = await fetch('https://www.googleapis.com/drive/v3/files?' + params, {
      headers: { Authorization: 'Bearer ' + g },
    });
    if (res.status === 401) throw new Error('Google session expired. Login with Google again.');
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error('Drive error ' + res.status + ': ' + text.slice(0, 200));
    }
    return (await res.json()).files || [];
  }

  function maybeRestoreFolder() {
    if (!googleToken() || !ttToken || !creator || pickedFolder || uploading) return;
    const last = loadLast();
    if (last.folder && last.folder.id) openFolder(last.folder, last.fileId || null);
  }

  async function openFolderPicker() {
    const box = $('tt-files');
    try {
      const folders = await listDrive("mimeType = 'application/vnd.google-apps.folder' and trashed = false", 'name');
      renderFolderList(folders);
    } catch (e) {
      box.innerHTML = '';
      const info = document.createElement('p');
      info.className = 'yt__note';
      info.textContent = 'Could not open Drive: ' + e.message;
      box.appendChild(info);
    }
  }

  function renderFolderList(folders) {
    const box = $('tt-files');
    box.innerHTML = '';
    const info = document.createElement('p');
    info.className = 'yt__note';
    info.textContent = 'Pick a folder to see its videos (sub-folders come first).';
    box.appendChild(info);
    if (!folders.length) info.textContent = 'No folders found in My Drive. Pick a video directly instead.';
    folders.forEach(f => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'yt__file tt-card-folder';
      b.innerHTML = '<span class="radio"></span><span class="yt__fileinfo"><b></b><span>folder</span></span>';
      b.querySelector('b').textContent = f.name;
      b.addEventListener('click', () => openFolder(f));
      box.appendChild(b);
    });
    const root = document.createElement('button');
    root.type = 'button';
    root.className = 'yt__file tt-card-folder';
    root.innerHTML = '<span class="radio"></span><span class="yt__fileinfo"><b>Videos at the top of My Drive</b><span>not in a folder</span></span>';
    root.addEventListener('click', () => openFolder({ id: 'root', name: 'My Drive' }));
    box.appendChild(root);
  }

  async function openFolder(folder, restoreFileId) {
    pickedFolder = { id: folder.id, name: folder.name };
    if (restoreFileId === undefined) {
      restoreFileId = null;
      saveLast({ folder: pickedFolder, fileId: null });
    } else {
      saveLast({ folder: pickedFolder, fileId: restoreFileId });
    }
    const box = $('tt-files');
    box.innerHTML = '';
    const info = document.createElement('p');
    info.className = 'yt__note';
    info.textContent = 'Loading videos from ' + folder.name + '...';
    box.appendChild(info);
    try {
      const files = await listDrive("'" + folder.id + "' in parents and trashed = false", 'folder,name');
      renderVideos(files, restoreFileId);
    } catch (e) {
      info.textContent = 'Could not list the folder: ' + e.message;
    }
  }

  function renderVideos(files, restoreFileId) {
    const box = $('tt-files');
    box.innerHTML = '';
    const store = loadStore();
    const info = document.createElement('p');
    info.className = 'yt__note';
    info.textContent = pickedFolder.name + ': ' + files.length + ' item(s). Pick a video to post to TikTok.';
    box.appendChild(info);

    const folders = files.filter(f => f.mimeType === 'application/vnd.google-apps.folder');
    folders.forEach(f => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'yt__file tt-card-folder';
      b.innerHTML = '<span class="radio"></span><span class="yt__fileinfo"><b></b><span>folder</span></span>';
      b.querySelector('b').textContent = f.name;
      b.addEventListener('click', () => openFolder(f));
      box.appendChild(b);
    });

    const vids = files.filter(f => (f.mimeType || '').startsWith('video/'));
    if (!vids.length) {
      const none = document.createElement('p');
      none.className = 'yt__note';
      none.textContent = 'No video files in this folder.';
      box.appendChild(none);
    }
    vids.forEach(f => {
      const done = store[f.id];
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'yt__file tt-card-video';
      b.dataset.fileId = f.id;
      b.setAttribute('role', 'option');
      b.setAttribute('aria-checked', 'false');
      b.disabled = !!done || uploading;
      const tagText = done
        ? (done.status === 'failed' ? 'failed' : done.status === 'published' ? 'posted' : done.status === 'inbox' ? 'in inbox' : 'posting')
        : '';
      b.innerHTML =
        '<span class="radio"></span>' +
        '<img class="yt__thumb" alt="" loading="lazy">' +
        '<span class="yt__fileinfo"><b></b><span></span></span>' +
        (done ? '<span class="yt__tag' + (done.status === 'failed' ? '' : ' yt__tag--done') + '">' + tagText + '</span>' : '');
      b.querySelector('b').textContent = f.name;
      const dur = f.videoMediaMetadata && f.videoMediaMetadata.durationMs ? Math.round(f.videoMediaMetadata.durationMs / 1000) + 's' : '';
      const size = f.size ? fmtSize(+f.size) : '';
      b.querySelector('.yt__fileinfo span').textContent = [size, dur].filter(Boolean).join(' · ') || 'video';
      const thumb = b.querySelector('.yt__thumb');
      if (f.thumbnailLink) { thumb.src = f.thumbnailLink; thumb.onerror = () => { thumb.style.visibility = 'hidden'; }; }
      else thumb.style.visibility = 'hidden';
      if (!done) b.addEventListener('click', () => pickVideo(f, b));
      box.appendChild(b);
    });

    if (restoreFileId) {
      const match = vids.find(f => f.id === restoreFileId && !store[f.id]);
      const btn = match && Array.from(box.querySelectorAll('.yt__file')).find(el => el.dataset.fileId === restoreFileId);
      if (match && btn) pickVideo(match, btn);
      else clearLastFile();
    }
  }

  function pickVideo(f, btn) {
    const isNew = !pickedFile || pickedFile.id !== f.id;
    pickedFile = f;
    formOpen = true;
    saveLast({ fileId: f.id });
    const box = $('tt-files');
    box.querySelectorAll('.yt__file').forEach(el => el.setAttribute('aria-checked', el === btn ? 'true' : 'false'));
    $('tt-file-title').textContent = f.name;
    if (isNew) {
      $('tt-caption').value = f.name.replace(/\.[^.]+$/, '');
      $('tt-cover').value = '';
    }
    $('tt-upload-error').hidden = true;
    $('tt-done').hidden = true;
    $('tt-progress').hidden = true;
    $('tt-bar').style.width = '0%';
    updateLimits();
    updateCaptionCount();
    syncAccountUI();
    $('tt-form-panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  // ---------- posting ----------

  function tiktokMime(file) {
    const byMime = { 'video/mp4': 'video/mp4', 'video/quicktime': 'video/quicktime', 'video/webm': 'video/webm' };
    const byExt = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' };
    const m = (file.mimeType || '').toLowerCase();
    if (byMime[m]) return byMime[m];
    const ext = ((file.name || '').split('.').pop() || '').toLowerCase();
    return byExt[ext] || null;
  }

  // TikTok rules: < 5 MB goes whole; otherwise 5-64 MB chunks and
  // total_chunk_count = floor(video_size / chunk_size). The final chunk takes the rest.
  function chunkPlan(size) {
    const MIN = 5000000;
    const CHUNK = 10000000;
    if (size < MIN) return { chunkSize: size, total: 1 };
    const total = Math.max(1, Math.floor(size / CHUNK));
    if (total > 1000) throw new Error('This video is too large for TikTok chunked upload.');
    return { chunkSize: CHUNK, total };
  }

  async function downloadDriveBlob(id, onProgress) {
    const g = googleToken();
    if (!g) throw new Error('Connect Google Drive first.');
    const res = await fetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id) + '?alt=media', {
      headers: { Authorization: 'Bearer ' + g },
    });
    if (res.status === 401) throw new Error('Google session expired. Login with Google again.');
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error('Could not read the Drive file (' + res.status + '): ' + text.slice(0, 160));
    }
    const total = Number(res.headers.get('Content-Length')) || 0;
    if (!res.body) {
      const b = await res.blob();
      if (onProgress) onProgress(b.size, b.size);
      return b;
    }
    const reader = res.body.getReader();
    const parts = [];
    let loaded = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      loaded += value.length;
      if (onProgress) onProgress(loaded, total);
    }
    return new Blob(parts);
  }

  function privacyLabel(code) { return PRIVACY_LABELS[code] || code || ''; }

  function tiktokLink(rec) {
    if (rec.username) {
      if (rec.postId) {
        return { href: 'https://www.tiktok.com/@' + encodeURIComponent(rec.username) + '/video/' + encodeURIComponent(rec.postId), label: 'Open on TikTok' };
      }
      return { href: 'https://www.tiktok.com/@' + encodeURIComponent(rec.username), label: 'Open TikTok profile' };
    }
    return { href: 'https://www.tiktok.com/', label: 'Open TikTok' };
  }

  function applyStatusToRecord(rec, data) {
    const st = data && data.status ? String(data.status) : '';
    if (st === 'PUBLISH_COMPLETE') rec.status = 'published';
    else if (st === 'FAILED') rec.status = 'failed';
    else if (st === 'SEND_TO_USER_INBOX') rec.status = 'inbox';
    else if (st) rec.status = 'processing';
    if (data && data.fail_reason) rec.failReason = data.fail_reason;
    const ids = data && (data.publicaly_available_post_id || data.publicly_available_post_id || data.publically_available_post_id);
    if (Array.isArray(ids) && ids.length) rec.postId = String(ids[0]);
    return rec;
  }

  async function fetchPublishStatus(publishId) {
    const data = await ttApi('/status', { body: { publish_id: publishId } });
    return data.data || {};
  }

  async function refreshRecordStatus(driveId, rec) {
    const data = await fetchPublishStatus(rec.publishId);
    const fresh = applyStatusToRecord(Object.assign({}, rec), data);
    const store = loadStore();
    store[driveId] = fresh;
    saveStore(store);
    return fresh;
  }

  async function waitForStatus(driveId, rec, attempts, delayMs) {
    let current = rec;
    for (let i = 0; i < attempts; i++) {
      await sleep(delayMs);
      try {
        current = await refreshRecordStatus(driveId, rec);
      } catch {
        return current; // keep the processing record; the tracker can refresh it later
      }
      if (current.status !== 'processing') return current;
    }
    return current;
  }

  async function doPost(e) {
    e.preventDefault();
    if (!pickedFile || uploading) return;
    if (!ttToken || !creator) {
      showUploadError('Connect TikTok first.');
      return;
    }
    if (!googleToken()) {
      showUploadError('Google Drive is not connected. Login with Google again.');
      return;
    }
    showUploadError(null);
    $('tt-done').hidden = true;

    const privacy = $('tt-privacy').value;
    const options = Array.isArray(creator.privacy_level_options) ? creator.privacy_level_options : [];
    if (!privacy || !options.includes(privacy)) {
      showUploadError('Pick who can see this post from the available options.');
      return;
    }
    const durMs = pickedFile.videoMediaMetadata && pickedFile.videoMediaMetadata.durationMs;
    const maxSec = Number(creator.max_video_post_duration_sec) || 0;
    if (durMs && maxSec && durMs > maxSec * 1000 + 500) {
      showUploadError('This video is ' + fmtDuration(durMs / 1000) + ' long, but this TikTok account allows at most ' + fmtDuration(maxSec) + '.');
      return;
    }
    const mime = tiktokMime(pickedFile);
    if (!mime) {
      showUploadError('TikTok only accepts MP4, MOV or WebM videos. Convert this file and try again.');
      return;
    }
    let coverMs = null;
    const coverRaw = $('tt-cover').value.trim();
    if (coverRaw !== '') {
      const sec = Number(coverRaw);
      if (!isFinite(sec) || sec < 0) {
        showUploadError('Cover frame must be a number of seconds (0 or more).');
        return;
      }
      coverMs = Math.round(sec * 1000);
    }

    uploading = true;
    const driveId = pickedFile.id;
    let posted = false;
    $('tt-post').disabled = true;
    $('tt-cancel').disabled = true;
    $('tt-progress').hidden = false;
    $('tt-bar').style.width = '0%';

    try {
      $('tt-status').textContent = 'Downloading from Drive...';
      const blob = await downloadDriveBlob(driveId, (loaded, total) => {
        const ratio = total ? loaded / total : 0;
        $('tt-bar').style.width = Math.round(ratio * 30) + '%';
        $('tt-status').textContent = total ? 'Downloading from Drive... ' + Math.round(ratio * 100) + '%' : 'Downloading from Drive...';
      });
      if (!blob.size) throw new Error('The Drive file is empty.');
      const size = blob.size;
      const plan = chunkPlan(size);

      const postInfo = {
        title: $('tt-caption').value.trim(),
        privacy_level: privacy,
        disable_duet: !(!creator.duet_disabled && $('tt-allow-duet').checked),
        disable_comment: !(!creator.comment_disabled && $('tt-allow-comment').checked),
        disable_stitch: !(!creator.stitch_disabled && $('tt-allow-stitch').checked),
        brand_content_toggle: $('tt-brand-content').checked,
        brand_organic_toggle: $('tt-brand-organic').checked,
        is_aigc: $('tt-aigc').checked,
      };
      if (coverMs !== null) postInfo.video_cover_timestamp_ms = coverMs;

      $('tt-status').textContent = 'Starting TikTok upload session...';
      const init = await ttApi('/post/init', {
        body: {
          post_info: postInfo,
          source_info: {
            source: 'FILE_UPLOAD',
            video_size: size,
            chunk_size: plan.chunkSize,
            total_chunk_count: plan.total,
          },
        },
      });
      const initData = init.data || {};
      const publishId = initData.publish_id;
      const uploadUrl = initData.upload_url;
      if (!publishId || !uploadUrl) throw new Error('TikTok did not return an upload URL.');

      for (let i = 0; i < plan.total; i++) {
        const start = i * plan.chunkSize;
        const end = i === plan.total - 1 ? size - 1 : start + plan.chunkSize - 1;
        const slice = blob.slice(start, end + 1);
        $('tt-status').textContent = 'Uploading to TikTok: chunk ' + (i + 1) + ' of ' + plan.total + '...';
        const res = await fetch(API_BASE + '/upload?url=' + encodeURIComponent(uploadUrl), {
          method: 'PUT',
          headers: {
            'Content-Type': mime,
            'Content-Range': 'bytes ' + start + '-' + end + '/' + size,
          },
          body: slice,
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          if (res.status === 403) throw new Error('TikTok upload session expired. Try posting again.');
          throw new Error('TikTok upload failed (' + res.status + ')' + (text ? ': ' + text.slice(0, 200) : '') + '.');
        }
        const done = end + 1;
        const ratio = done / size;
        $('tt-bar').style.width = Math.round(30 + ratio * 60) + '%';
        $('tt-status').textContent = 'Uploading to TikTok... ' + Math.round(ratio * 100) + '%';
      }

      // the upload finished; lock the Drive file and let the tracker follow the post
      const rec = {
        publishId,
        title: postInfo.title,
        at: new Date().toISOString(),
        status: 'processing',
        privacy,
        username: creator.creator_username || '',
        size,
      };
      const store = loadStore();
      store[driveId] = rec;
      saveStore(store);

      $('tt-bar').style.width = '90%';
      $('tt-status').textContent = 'Uploaded. TikTok is processing the video...';
      const final = await waitForStatus(driveId, rec, 8, 2000);
      $('tt-bar').style.width = '100%';

      let doneText;
      if (final.status === 'published') doneText = 'Posted to TikTok.';
      else if (final.status === 'failed') doneText = 'TikTok could not publish this video.';
      else doneText = 'Uploaded. TikTok is still processing it; check the tracker for the final status.';
      $('tt-status').textContent = doneText;
      const link = tiktokLink(final);
      $('tt-open').href = link.href;
      $('tt-open').textContent = link.label;
      $('tt-done-text').textContent = doneText;
      $('tt-done').hidden = false;
      if (final.status === 'failed') {
        showUploadError('TikTok failed to publish the video' + (final.failReason ? ': ' + final.failReason : '.'));
      }

      posted = true;
      pickedFile = null;
      clearLastFile();
      $('tt-caption').value = '';
      $('tt-cover').value = '';
      updateCaptionCount();
    } catch (err) {
      showUploadError(friendlyError(err.code, err.message));
      $('tt-status').textContent = 'Post failed.';
    } finally {
      uploading = false;
      $('tt-cancel').disabled = false;
      // keep the form open after a successful post so the done note stays visible
      if (posted) formOpen = true;
      $('tt-post').disabled = !pickedFile;
      renderTracking();
      syncAccountUI();
      if (posted && pickedFolder && googleToken()) openFolder(pickedFolder);
    }
  }

  // ---------- tracker ----------

  function renderTracking() {
    const box = $('tt-track-list');
    if (!box) return;
    box.innerHTML = '';
    const store = loadStore();
    const entries = Object.keys(store).map(driveId => Object.assign({ driveId }, store[driveId]));
    entries.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));

    if (!entries.length) {
      const p = document.createElement('p');
      p.className = 'yt__note';
      p.textContent = 'Nothing tracked yet. Post a video and it will show up here.';
      box.appendChild(p);
      return;
    }

    entries.forEach(v => {
      const row = document.createElement('div');
      row.className = 'yt__track' + (v.status === 'failed' ? ' yt__track--failed' : '');
      const head = document.createElement('div');
      head.className = 'yt__track-head';
      const title = document.createElement('b');
      title.textContent = v.title || 'Untitled';
      const tag = document.createElement('span');
      const tagText = v.status === 'published' ? 'published' : v.status === 'failed' ? 'failed' : v.status === 'inbox' ? 'in inbox' : 'processing';
      tag.className = 'yt__tag' + (v.status === 'published' || v.status === 'inbox' ? ' yt__tag--done' : '');
      tag.textContent = tagText;
      const actions = document.createElement('span');
      actions.className = 'yt__track-actions';
      const unlock = document.createElement('button');
      unlock.type = 'button';
      unlock.className = 'btn';
      unlock.textContent = 'Unlock';
      unlock.title = 'Remove this record so the Drive file can be posted to TikTok again';
      unlock.addEventListener('click', () => unlockRecord(v.driveId));
      actions.appendChild(unlock);
      head.appendChild(title);
      head.appendChild(tag);
      head.appendChild(actions);

      const meta = document.createElement('span');
      meta.className = 'yt__track-meta';
      const parts = [];
      if (v.status === 'published') parts.push('Published ' + fmtDateTime(v.at));
      else if (v.status === 'failed') parts.push('Failed ' + fmtDateTime(v.at) + (v.failReason ? ' · ' + v.failReason : ''));
      else if (v.status === 'inbox') parts.push('Sent to TikTok inbox ' + fmtDateTime(v.at));
      else parts.push('Posted ' + fmtDateTime(v.at) + ' · waiting for TikTok');
      if (v.privacy) parts.push(privacyLabel(v.privacy));
      meta.textContent = parts.join(' · ');

      row.appendChild(head);
      row.appendChild(meta);
      if (v.username || v.postId) {
        const link = tiktokLink(v);
        const a = document.createElement('a');
        a.href = link.href;
        a.target = '_blank';
        a.rel = 'noopener';
        a.textContent = link.label;
        row.appendChild(a);
      }
      box.appendChild(row);
    });
  }

  function fmtDateTime(value) {
    const d = value instanceof Date ? value : new Date(value);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleString(undefined, {
      weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
      hour: '2-digit', minute: '2-digit',
    });
  }

  function unlockRecord(driveId) {
    const store = loadStore();
    if (!store[driveId]) return;
    delete store[driveId];
    saveStore(store);
    renderTracking();
    if (pickedFolder && googleToken()) openFolder(pickedFolder, pickedFile ? pickedFile.id : undefined);
  }

  async function checkTracker() {
    if (!ttToken) return;
    const btn = $('tt-track-refresh');
    const note = $('tt-track-note');
    btn.disabled = true;
    note.textContent = 'Checking TikTok...';
    try {
      const store = loadStore();
      const pending = Object.keys(store).filter(id => store[id] && store[id].publishId && store[id].status === 'processing');
      if (!pending.length) {
        note.textContent = 'No posts are waiting for an update.';
        renderTracking();
        return;
      }
      let changed = 0;
      for (const driveId of pending) {
        try {
          const fresh = await refreshRecordStatus(driveId, store[driveId]);
          if (fresh.status !== store[driveId].status) changed++;
        } catch {
          // keep the processing record and try again on the next check
        }
      }
      renderTracking();
      if (!pickedFile && pickedFolder && googleToken()) openFolder(pickedFolder);
      note.textContent = changed ? 'Tracker updated.' : 'No changes yet.';
    } finally {
      btn.disabled = false;
    }
  }

  // ---------- wire up ----------

  function wire() {
    $('tt-google-login').addEventListener('click', () => {
      if (window.myklipGoogle) window.myklipGoogle.signIn();
    });
    $('tt-login').addEventListener('click', signInTikTok);
    $('tt-logout').addEventListener('click', disconnectTikTok);
    $('tt-pick').addEventListener('click', openFolderPicker);
    $('tt-caption').addEventListener('input', updateCaptionCount);
    document.querySelectorAll('.tt-tag').forEach(btn => {
      btn.addEventListener('click', () => addHashtag(btn.dataset.tag || ''));
    });
    $('tt-form').addEventListener('submit', doPost);
    $('tt-cancel').addEventListener('click', () => {
      pickedFile = null;
      formOpen = false;
      clearLastFile();
      $('tt-form-panel').hidden = true;
      $('tt-progress').hidden = true;
      $('tt-done').hidden = true;
      $('tt-upload-error').hidden = true;
      const files = $('tt-files');
      if (files) files.querySelectorAll('.yt__file').forEach(el => el.setAttribute('aria-checked', 'false'));
      syncAccountUI();
    });
    $('tt-track-refresh').addEventListener('click', checkTracker);
    window.addEventListener('myklip-google-auth', onGoogleAuthChange);
    window.addEventListener('message', ev => {
      if (ev.origin !== location.origin || !ev.data || ev.data.type !== 'myklip-tiktok-oauth') return;
      handleCallback(ev.data);
    });
  }

  document.addEventListener('DOMContentLoaded', async () => {
    wire();
    syncAccountUI();
    try {
      const res = await fetch(API_BASE + '/config');
      if (!res.ok) throw new Error('config request failed (' + res.status + ')');
      config = await res.json();
    } catch (err) {
      config = null;
      showError('Could not reach the TikTok service: ' + err.message);
      syncAccountUI();
      return;
    }
    if (!config.configured) {
      showError('TikTok API is not configured on this server yet. Add TIKTOK_CLIENT_KEY and TIKTOK_CLIENT_SECRET to the worker.');
      syncAccountUI();
      return;
    }
    if (ttToken) {
      setNote('Connected to TikTok. Loading account...');
      syncAccountUI();
      try {
        await loadCreator();
        setNote('Connected to TikTok as @' + (creator.creator_username || '') + '. Every post needs confirmation here; nothing runs in the background.');
        maybeRestoreFolder();
      } catch (err) {
        showError('TikTok account could not be loaded: ' + friendlyError(err.code, err.message));
      }
    }
    syncAccountUI();
  });
})();
