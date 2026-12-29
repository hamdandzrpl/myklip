// myklip: Drive to YouTube
// Client ID is public by design; the origin allowlist in Google Cloud is the lock.
const GOOGLE_CLIENT_ID = '676629696237-td8sdflsi4r5h0erk05guv7q2sqf627f.apps.googleusercontent.com';

// this client is a "web application" type. the callback page is served at
// /oauth2callback.html on whichever host the app runs (localhost or workers.dev),
// matching the authorized redirect uri registered in google cloud console.
const CALLBACK_PATH = '/oauth2callback.html';

// the origin the app is served from. in production this is the pages/workers url, which
// must also be listed under authorized javascript origins in google cloud console.
const APP_ORIGIN = location.origin;

// scopes: read Drive files + upload to YouTube + see the channel to identify it
const SCOPES = [
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
].join(' ');

// uploaded registry: drive file id -> { videoId, title, at }, kept locally so the same
// drive file can never be sent twice from this browser
const STORE_KEY = 'myklip-uploaded';
const loadStore = () => { try { return JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch { return {}; } };
const saveStore = s => localStorage.setItem(STORE_KEY, JSON.stringify(s));

let token = null;          // { access_token, expires_at }
let pickedFolder = null;   // { id, name, files: [] }
let pickedFile = null;
let uploading = false;

const $ = id => document.getElementById(id);

// ---------- auth (pure OAuth implicit flow, no gsi script) ----------

// the popup posts the token back here; this listener is set before the popup opens
window.addEventListener('message', ev => {
  if (ev.origin !== location.origin || !ev.data || ev.data.type !== 'myklip-oauth') return;
  if (ev.data.error) return showAuthError(ev.data.error);
  if (!ev.data.token) return showAuthError('no token returned');
  setToken(ev.data.token, 3600);
  onLoggedIn();
});

const TOKEN_KEY = 'myklip-token';
function setToken(accessToken, expiresInSec) {
  token = { access_token: accessToken, expires_at: Date.now() + expiresInSec * 1000 };
  try { sessionStorage.setItem(TOKEN_KEY, JSON.stringify(token)); } catch {}
}
function clearToken() {
  token = null;
  try { sessionStorage.removeItem(TOKEN_KEY); } catch {}
}

function signIn() {
  const redirect = location.origin + CALLBACK_PATH;
  const url = 'https://accounts.google.com/o/oauth2/auth' +
    '?client_id=' + encodeURIComponent(GOOGLE_CLIENT_ID) +
    '&redirect_uri=' + encodeURIComponent(redirect) +
    '&response_type=token' +
    '&scope=' + encodeURIComponent(SCOPES);
  window.open(url, 'myklip-oauth', 'width=480,height=640');
}

function showAuthError(msg) {
  const el = $('yt-error');
  el.hidden = false;
  el.textContent = 'Google login failed: ' + msg + '. Check that this Google account is a test user on the OAuth consent screen and that ' + location.origin + ' is in the authorized origins.';
}

function onLoggedIn() {
  $('yt-error').hidden = true;
  $('yt-login').hidden = true;
  $('yt-logout').hidden = false;
  $('yt-pick-panel').hidden = false;
  $('yt-note').hidden = true;
  $('yt-account').hidden = false;
  fetchChannel();
}

async function api(path, opts = {}) {
  const headers = Object.assign({ Authorization: 'Bearer ' + token.access_token }, opts.headers || {});
  const res = await fetch(path, Object.assign({}, opts, { headers }));
  if (!res.ok) {
    if (res.status === 401) { logout(true); throw new Error('Session expired, log in again.'); }
    const body = await res.text();
    throw new Error('API error ' + res.status + ': ' + body.slice(0, 200));
  }
  return res;
}

async function fetchChannel() {
  try {
    const r = await api('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true');
    const data = await r.json();
    const ch = data.items && data.items[0];
    if (!ch) { $('yt-note').textContent = 'Logged in, but this Google account has no YouTube channel.'; $('yt-note').hidden = false; return; }
    const sn = ch.snippet;
    $('yt-name').textContent = sn.title;
    $('yt-email').textContent = 'YouTube channel';
    const av = $('yt-avatar');
    if (sn.thumbnails && sn.thumbnails.default) av.innerHTML = '<img src="' + sn.thumbnails.default.url + '" alt="">';
    else av.textContent = (sn.title || '?').trim().charAt(0).toUpperCase();
  } catch (e) {
    $('yt-note').textContent = 'Logged in, but the channel could not be loaded: ' + e.message;
    $('yt-note').hidden = false;
  }
}

function logout(expired) {
  if (token && !expired) {
    fetch('https://accounts.google.com/o/oauth2/revoke?token=' + token.access_token).catch(() => {});
  }
  clearToken();
  pickedFolder = null;
  pickedFile = null;
  $('yt-login').hidden = false;
  $('yt-logout').hidden = true;
  $('yt-pick-panel').hidden = true;
  $('yt-form-panel').hidden = true;
  $('yt-account').hidden = true;
  $('yt-note').hidden = false;
  $('yt-note').textContent = 'Your Google account stays yours: myklip only asks for Drive read access and YouTube upload access.';
}

// ---------- drive picker (Picker API needs an API key; the simple file dialog needs none) ----------
// simplest reliable path: google picker via the picker API requires an API key, so we
// list the drive root and folders ourselves instead. pick a folder, list its videos.

async function listDrive(q, orderBy = 'folder,name') {
  const params = new URLSearchParams({
    q,
    fields: 'files(id,name,mimeType,size,modifiedTime,thumbnailLink,videoMediaMetadata)',
    pageSize: '100',
    orderBy,
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });
  const r = await api('https://www.googleapis.com/drive/v3/files?' + params);
  return (await r.json()).files || [];
}

async function openFolderPicker() {
  // start from My Drive: list folders
  const folders = await listDrive("mimeType = 'application/vnd.google-apps.folder' and trashed = false", 'name');
  renderFolderList(folders);
}

function renderFolderList(folders) {
  const box = $('yt-files');
  box.innerHTML = '';
  const info = document.createElement('p');
  info.className = 'yt__note';
  info.textContent = 'Pick a folder to see its videos (sub-folders come first).';
  box.appendChild(info);
  if (!folders.length) { info.textContent = 'No folders found in My Drive. Pick a video directly instead.'; }
  folders.forEach(f => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'yt__file';
    b.innerHTML = '<span class="radio"></span><span class="yt__fileinfo"><b></b><span>folder</span></span>';
    b.querySelector('b').textContent = f.name;
    b.addEventListener('click', () => openFolder(f));
    box.appendChild(b);
  });
  // plus: allow picking loose videos at root
  const root = document.createElement('button');
  root.type = 'button';
  root.className = 'yt__file';
  root.innerHTML = '<span class="radio"></span><span class="yt__fileinfo"><b>Videos at the top of My Drive</b><span>not in a folder</span></span>';
  root.addEventListener('click', () => openFolder({ id: 'root', name: 'My Drive' }));
  box.appendChild(root);
}

async function openFolder(folder) {
  pickedFolder = { id: folder.id, name: folder.name };
  const box = $('yt-files');
  box.innerHTML = '';
  const info = document.createElement('p');
  info.className = 'yt__note';
  info.textContent = 'Loading videos from ' + folder.name + '...';
  box.appendChild(info);
  try {
    const files = await listDrive("'" + folder.id + "' in parents and trashed = false", 'folder,name');
    renderVideos(files);
  } catch (e) {
    info.textContent = 'Could not list the folder: ' + e.message;
  }
}

function renderVideos(files) {
  const box = $('yt-files');
  box.innerHTML = '';
  const store = loadStore();
  const info = document.createElement('p');
  info.className = 'yt__note';
  info.textContent = pickedFolder.name + ': ' + files.length + ' item(s). Pick a video to upload.';
  box.appendChild(info);

  // folder navigation: any sub-folder jumps one level down
  const folders = files.filter(f => f.mimeType === 'application/vnd.google-apps.folder');
  folders.forEach(f => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'yt__file';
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
    b.className = 'yt__file';
    b.setAttribute('role', 'option');
    b.setAttribute('aria-checked', 'false');
    b.disabled = !!done || uploading;
    b.innerHTML =
      '<span class="radio"></span>' +
      '<img class="yt__thumb" alt="" loading="lazy">' +
      '<span class="yt__fileinfo"><b></b><span></span></span>' +
      (done ? '<span class="yt__tag yt__tag--done">uploaded</span>' : '');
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
}

function fmtSize(n) {
  if (n > 1e9) return (n / 1e9).toFixed(1) + ' GB';
  if (n > 1e6) return (n / 1e6).toFixed(1) + ' MB';
  return Math.round(n / 1e3) + ' KB';
}

function pickVideo(f, btn) {
  pickedFile = f;
  const box = $('yt-files');
  box.querySelectorAll('.yt__file').forEach(el => el.setAttribute('aria-checked', el === btn ? 'true' : 'false'));
  $('yt-file-title').textContent = f.name;
  if (!$('yt-title').value) $('yt-title').value = f.name.replace(/\.[^.]+$/, '');
  $('yt-form-panel').hidden = false;
  $('yt-form-panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// ---------- upload ----------

// the drive file streams through the browser: fetch a media URL, read chunks, PUT them
// to youtube with the resumable protocol

function driveMediaUrl(id) {
  return 'https://www.googleapis.com/drive/v3/files/' + id + '?alt=media';
}

async function startResumable(meta, size) {
  const r = await api('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Length': String(size), 'X-Upload-Content-Type': 'video/mp4' },
    body: JSON.stringify(meta),
  });
  const loc = r.headers.get('Location');
  if (!loc) throw new Error('YouTube did not return an upload session URL.');
  return loc;
}

async function uploadFile(file, sessionUrl, onProgress) {
  // chunked resumable upload: 8 MB chunks, each PUT with Content-Range
  const CHUNK = 8 * 1024 * 1024;
  let offset = 0;
  while (offset < file.size) {
    const end = Math.min(offset + CHUNK, file.size) - 1;
    const slice = file.slice(offset, end + 1);
    const res = await fetch(sessionUrl, {
      method: 'PUT',
      headers: {
        'Content-Length': String(slice.size),
        'Content-Range': 'bytes ' + offset + '-' + end + '/' + file.size,
      },
      body: slice,
    });
    if (res.status === 308) { // continue with the next chunk
      offset = end + 1;
      onProgress(offset / file.size);
      continue;
    }
    if (!res.ok) {
      const t = await res.text();
      throw new Error('Upload failed (' + res.status + '): ' + t.slice(0, 200));
    }
    return await res.json(); // 200/201: the video resource
  }
  onProgress(1);
  const final = await fetch(sessionUrl, { method: 'PUT', headers: { 'Content-Range': 'bytes */' + file.size } });
  if (!final.ok) throw new Error('Upload could not be finalized (' + final.status + ').');
  return await final.json();
}

async function doUpload(e) {
  e.preventDefault();
  if (!pickedFile || uploading) return;
  uploading = true;
  const btn = $('yt-upload');
  btn.disabled = true;
  $('yt-upload-error').hidden = true;
  $('yt-done').hidden = true;
  $('yt-progress').hidden = false;
  $('yt-status').textContent = 'Starting upload session...';

  try {
    // fetch the whole drive file first: fetch + blob so we can slice it
    $('yt-status').textContent = 'Downloading from Drive (streaming through this page)...';
    const media = await api(driveMediaUrl(pickedFile.id));
    const blob = await media.blob();

    $('yt-status').textContent = 'Starting YouTube upload session...';
    const meta = {
      snippet: {
        title: $('yt-title').value || pickedFile.name,
        description: $('yt-desc').value,
        categoryId: '22',
      },
      status: {
        privacyStatus: $('yt-privacy').value,
        selfDeclaredMadeForKids: false,
      },
    };
    const session = await startResumable(meta, blob.size);

    $('yt-status').textContent = 'Uploading to YouTube...';
    const video = await uploadFile(blob, session, p => {
      $('yt-bar').style.width = Math.round(p * 100) + '%';
      $('yt-status').textContent = 'Uploading to YouTube... ' + Math.round(p * 100) + '%';
    });

    // record it so this drive file can never be uploaded twice from this browser
    const store = loadStore();
    store[pickedFile.id] = { videoId: video.id, title: meta.snippet.title, at: new Date().toISOString() };
    saveStore(store);

    $('yt-bar').style.width = '100%';
    $('yt-status').textContent = 'Done.';
    $('yt-watch').href = 'https://youtu.be/' + video.id;
    $('yt-done').hidden = false;
    // refresh the list so the uploaded file shows as locked
    if (pickedFolder) openFolder(pickedFolder);
  } catch (err) {
    const el = $('yt-upload-error');
    el.hidden = false;
    el.textContent = err.message;
    $('yt-status').textContent = 'Upload failed.';
  } finally {
    uploading = false;
    btn.disabled = false;
  }
}

// ---------- wire up ----------

document.addEventListener('DOMContentLoaded', () => {
  $('yt-login').addEventListener('click', signIn);
  $('yt-logout').addEventListener('click', () => logout(false));
  $('yt-pick').addEventListener('click', openFolderPicker);
  $('yt-form').addEventListener('submit', doUpload);
  $('yt-cancel').addEventListener('click', () => { $('yt-form-panel').hidden = true; pickedFile = null; });
  // restore a token saved by sessionStorage so a refresh in the same tab stays logged in
  try {
    const saved = JSON.parse(sessionStorage.getItem(TOKEN_KEY));
    if (saved && saved.access_token && saved.expires_at > Date.now() + 30000) {
      token = saved;
      onLoggedIn();
    } else {
      sessionStorage.removeItem(TOKEN_KEY);
    }
  } catch {}
});
