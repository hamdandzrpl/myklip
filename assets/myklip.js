// myklip: Drive to YouTube
// Client ID is public by design; the origin allowlist in Google Cloud is the lock.
const GOOGLE_CLIENT_ID = '676629696237-td8sdflsi4r5h0erk05guv7q2sqf627f.apps.googleusercontent.com';

// this client is a "web application" type. the callback page is served at
// /oauth2callback.html on whichever host the app runs (localhost or workers.dev),
// matching the authorized redirect uri registered in google cloud console.
const CALLBACK_PATH = '/oauth2callback.html';

// the origin the app is served from. in production this is the workers url, which
// must also be listed under authorized javascript origins in google cloud console.
const APP_ORIGIN = location.origin;

// scopes: read Drive files + upload to YouTube + see the channel to identify it
const SCOPES = [
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
].join(' ');

// uploaded registry: drive file id -> { videoId, title, at, scheduledAt? }, kept locally
// so the same drive file can never be sent twice from this browser
const STORE_KEY = 'myklip-uploaded';
const loadStore = () => { try { return JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch { return {}; } };
const saveStore = s => { try { localStorage.setItem(STORE_KEY, JSON.stringify(s)); } catch {} };

// last picked folder + file, so a refresh reopens the same folder and form
const LAST_KEY = 'myklip-last';
const loadLast = () => { try { return JSON.parse(localStorage.getItem(LAST_KEY)) || {}; } catch { return {}; } };
const saveLast = patch => { try { localStorage.setItem(LAST_KEY, JSON.stringify(Object.assign(loadLast(), patch))); } catch {} };
function clearLastFile() {
  const last = loadLast();
  if (!last.folder) return;
  try { localStorage.setItem(LAST_KEY, JSON.stringify({ folder: last.folder })); } catch {}
}

// automation presets: [{ id, name, days: [0..6], times: ['HH:MM', ...] }]
const PRESET_KEY = 'myklip-presets';
const loadPresets = () => { try { const p = JSON.parse(localStorage.getItem(PRESET_KEY)); return Array.isArray(p) ? p : []; } catch { return []; } };
const savePresets = () => { try { localStorage.setItem(PRESET_KEY, JSON.stringify(presets)); } catch {} };

const TOKEN_KEY = 'myklip-token';
const SCHEDULE_LEAD_MS = 15 * 60 * 1000; // a scheduled time must be at least this far ahead

const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0]; // Monday first
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

let token = null;          // { access_token, expires_at }
let pickedFolder = null;   // { id, name }
let pickedFile = null;
let uploading = false;
let presets = loadPresets();
let externalOccupied = []; // publishAt timestamps of videos scheduled on the channel
let externalFetchedAt = 0;

const $ = id => document.getElementById(id);

function fmtDateTime(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, {
    weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
}

// ---------- auth (pure OAuth implicit flow, no gsi script) ----------

// the popup posts the token back here; this listener is set before the popup opens
window.addEventListener('message', ev => {
  if (ev.origin !== location.origin || !ev.data || ev.data.type !== 'myklip-oauth') return;
  if (ev.data.error) return showAuthError(ev.data.error);
  if (!ev.data.token) return showAuthError('no token returned');
  setToken(ev.data.token, 3600);
  onLoggedIn();
});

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

function updateOverview() {
  const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
  const store = loadStore();
  const now = Date.now();
  let scheduled = 0;
  let uploaded = 0;
  Object.values(store).forEach(v => {
    if (!v) return;
    const t = v.scheduledAt ? Date.parse(v.scheduledAt) : NaN;
    if (!isNaN(t) && t > now) scheduled++;
    else uploaded++;
  });
  set('stat-scheduled', String(scheduled));
  set('stat-uploaded', String(uploaded));
  set('stat-presets', String(presets.length));
  const g = document.getElementById('stat-google');
  if (g) {
    g.textContent = token ? 'Connected' : 'Not connected';
    g.dataset.state = token ? 'on' : 'off';
  }
}

function onLoggedIn() {
  $('yt-error').hidden = true;
  $('yt-login').hidden = true;
  $('yt-logout').hidden = false;
  $('yt-pick-panel').hidden = false;
  $('yt-presets-panel').hidden = false;
  $('yt-track-panel').hidden = false;
  $('yt-note').hidden = true;
  $('yt-account').hidden = false;
  updateOverview();
  fetchChannel();
  renderTracking();
  refreshExternalOccupied(true);
  // drop records for videos that were deleted on YouTube, then reopen the remembered folder
  (async () => {
    await reconcileStore();
    renderTracking();
    await restoreLastFolder();
  })();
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
  // a real logout forgets the folder; an expired token keeps it for the next login
  if (!expired) { try { localStorage.removeItem(LAST_KEY); } catch {} }
  externalOccupied = [];
  externalFetchedAt = 0;
  $('yt-login').hidden = false;
  $('yt-logout').hidden = true;
  $('yt-pick-panel').hidden = true;
  $('yt-form-panel').hidden = true;
  $('yt-presets-panel').hidden = true;
  $('yt-track-panel').hidden = true;
  $('yt-account').hidden = true;
  $('yt-note').hidden = false;
  $('yt-note').textContent = expired
    ? 'Your Google session expired. Log in again to continue; your last folder and form will come back.'
    : 'Your Google account stays yours: myklip only asks for Drive read access and YouTube upload access.';
  updateOverview();
}

// ---------- drive picker (Picker API needs an API key; the simple file dialog needs none) ----------
// list the drive root and folders ourselves. pick a folder, list its videos.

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
  try {
    const folders = await listDrive("mimeType = 'application/vnd.google-apps.folder' and trashed = false", 'name');
    renderFolderList(folders);
  } catch (e) {
    const box = $('yt-files');
    box.innerHTML = '';
    const info = document.createElement('p');
    info.className = 'yt__note';
    info.textContent = 'Could not open Drive: ' + e.message;
    box.appendChild(info);
  }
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

// restoreFileId is passed when reopening a remembered folder after a refresh.
// when it is undefined the user picked this folder by hand, so the old selection is dropped.
async function openFolder(folder, restoreFileId) {
  pickedFolder = { id: folder.id, name: folder.name };
  if (restoreFileId === undefined) {
    restoreFileId = null;
    saveLast({ folder: pickedFolder, fileId: null });
  } else {
    saveLast({ folder: pickedFolder, fileId: restoreFileId });
  }
  const box = $('yt-files');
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

async function restoreLastFolder() {
  const last = loadLast();
  if (!last.folder || !last.folder.id) return;
  await openFolder(last.folder, last.fileId || null);
}

function renderVideos(files, restoreFileId) {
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
    const pending = done && done.scheduledAt && Date.parse(done.scheduledAt) > Date.now();
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'yt__file';
    b.dataset.fileId = f.id;
    b.setAttribute('role', 'option');
    b.setAttribute('aria-checked', 'false');
    b.disabled = !!done || uploading;
    b.innerHTML =
      '<span class="radio"></span>' +
      '<img class="yt__thumb" alt="" loading="lazy">' +
      '<span class="yt__fileinfo"><b></b><span></span></span>' +
      (done ? '<span class="yt__tag yt__tag--done">' + (pending ? 'scheduled' : 'uploaded') + '</span>' : '');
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

  // bring back the video that was selected before a refresh
  if (restoreFileId) {
    const match = vids.find(f => f.id === restoreFileId && !store[f.id]);
    const btn = match && Array.from(box.querySelectorAll('.yt__file')).find(el => el.dataset.fileId === restoreFileId);
    if (match && btn) pickVideo(match, btn);
    else clearLastFile();
  }
}

function fmtSize(n) {
  if (n > 1e9) return (n / 1e9).toFixed(1) + ' GB';
  if (n > 1e6) return (n / 1e6).toFixed(1) + ' MB';
  return Math.round(n / 1e3) + ' KB';
}

function pickVideo(f, btn) {
  const isNew = !pickedFile || pickedFile.id !== f.id;
  pickedFile = f;
  saveLast({ fileId: f.id });
  const box = $('yt-files');
  box.querySelectorAll('.yt__file').forEach(el => el.setAttribute('aria-checked', el === btn ? 'true' : 'false'));
  $('yt-file-title').textContent = f.name;
  if (isNew) {
    $('yt-title').value = f.name.replace(/\.[^.]+$/, '');
    $('yt-desc').value = '';
  }
  $('yt-upload-error').hidden = true;
  $('yt-done').hidden = true;
  $('yt-progress').hidden = true;
  $('yt-bar').style.width = '0%';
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

function showUploadError(msg) {
  const el = $('yt-upload-error');
  el.hidden = false;
  el.textContent = msg;
  el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function doUpload(e) {
  e.preventDefault();
  if (!pickedFile || uploading) return;
  $('yt-upload-error').hidden = true;
  $('yt-done').hidden = true;

  // figure out when the video should go live before touching Drive
  const when = $('yt-when').value;
  let scheduledAt = null;
  if (when === 'custom') {
    const value = $('yt-when-at').value;
    if (!value) return showUploadError('Pick the date and time to publish.');
    const t = new Date(value);
    if (isNaN(t.getTime())) return showUploadError('That date and time is not valid.');
    if (t.getTime() < Date.now() + 5 * 60 * 1000) return showUploadError('Pick a time at least 5 minutes from now.');
    scheduledAt = t;
  } else if (when === 'preset') {
    const preset = presets.find(p => p.id === $('yt-preset-select').value);
    if (!preset) return showUploadError('Pick an automation preset first, or create one below.');
    await refreshExternalOccupied();
    const slot = findNextSlot(preset);
    if (!slot) return showUploadError('No free slot found in the next year for this preset.');
    scheduledAt = slot;
  }

  uploading = true;
  const btn = $('yt-upload');
  btn.disabled = true;
  $('yt-progress').hidden = false;
  $('yt-status').textContent = 'Starting upload session...';

  try {
    // fetch the whole drive file first: fetch + blob so we can slice it
    $('yt-status').textContent = 'Downloading from Drive (streaming through this page)...';
    const media = await api(driveMediaUrl(pickedFile.id));
    const blob = await media.blob();

    $('yt-status').textContent = 'Starting YouTube upload session...';
    const status = {
      // YouTube requires a scheduled video to be uploaded as private with publishAt set
      privacyStatus: scheduledAt ? 'private' : $('yt-privacy').value,
      selfDeclaredMadeForKids: false,
    };
    if (scheduledAt) status.publishAt = scheduledAt.toISOString();
    const meta = {
      snippet: {
        title: $('yt-title').value || pickedFile.name,
        description: $('yt-desc').value,
        categoryId: '22',
      },
      status,
    };
    const session = await startResumable(meta, blob.size);

    $('yt-status').textContent = scheduledAt
      ? 'Uploading to YouTube (scheduled for ' + fmtDateTime(scheduledAt) + ')...'
      : 'Uploading to YouTube...';
    const video = await uploadFile(blob, session, p => {
      $('yt-bar').style.width = Math.round(p * 100) + '%';
      $('yt-status').textContent = (scheduledAt ? 'Uploading scheduled video' : 'Uploading to YouTube') + '... ' + Math.round(p * 100) + '%';
    });

    // record it so this drive file can never be uploaded twice from this browser
    const store = loadStore();
    const rec = { videoId: video.id, title: meta.snippet.title, at: new Date().toISOString() };
    const publishAt = (video.status && video.status.publishAt) || (scheduledAt ? scheduledAt.toISOString() : null);
    if (publishAt) rec.scheduledAt = publishAt;
    store[pickedFile.id] = rec;
    saveStore(store);

    $('yt-bar').style.width = '100%';
    $('yt-status').textContent = rec.scheduledAt
      ? 'Scheduled. YouTube will publish it on ' + fmtDateTime(rec.scheduledAt) + '.'
      : 'Done.';
    $('yt-watch').href = 'https://youtu.be/' + video.id;
    $('yt-done-text').textContent = rec.scheduledAt ? 'Uploaded and scheduled.' : 'Uploaded.';
    $('yt-done').hidden = false;

    // clear the remembered file; a preset stays selected so the next stock video gets the next free slot
    pickedFile = null;
    clearLastFile();
    if ($('yt-when').value === 'custom') {
      $('yt-when').value = 'now';
      $('yt-when-at').value = '';
      updateScheduleUI();
    }
    renderTracking();
    externalFetchedAt = 0;

    // refresh the list so the uploaded file shows as locked
    if (pickedFolder && token) openFolder(pickedFolder);
  } catch (err) {
    showUploadError(err.message);
    $('yt-status').textContent = 'Upload failed.';
  } finally {
    uploading = false;
    btn.disabled = false;
  }
}

// ---------- automation presets + slot finding ----------

function presetDaysLabel(days) {
  if (!days || !days.length) return 'no days';
  if (days.length === 7) return 'every day';
  return DAY_ORDER.filter(d => days.includes(d)).map(d => DAY_NAMES[d]).join(', ');
}

function renderPresetDays() {
  const box = $('yt-preset-days');
  box.innerHTML = '';
  DAY_ORDER.forEach(d => {
    const label = document.createElement('label');
    label.className = 'yt__day';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = String(d);
    cb.checked = true;
    cb.dataset.day = DAY_NAMES[d];
    label.appendChild(cb);
    label.appendChild(document.createTextNode(' ' + DAY_NAMES[d]));
    box.appendChild(label);
  });
}

function renderPresetSelect() {
  const sel = $('yt-preset-select');
  const current = sel.value;
  sel.innerHTML = '';
  if (!presets.length) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = 'No presets yet — create one below';
    sel.appendChild(o);
  } else {
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = 'Choose a preset...';
    sel.appendChild(placeholder);
    presets.forEach(p => {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = p.name + ' · ' + presetDaysLabel(p.days) + ' · ' + p.times.join(', ');
      sel.appendChild(o);
    });
    if (presets.some(p => p.id === current)) sel.value = current;
  }
}

function renderPresets() {
  updateOverview();
  const box = $('yt-preset-list');
  box.innerHTML = '';
  if (!presets.length) {
    const p = document.createElement('p');
    p.className = 'yt__note';
    p.textContent = 'No presets yet. Example: every day at 19:00, 21:00 and 02:00.';
    box.appendChild(p);
    return;
  }
  presets.forEach(preset => {
    const row = document.createElement('div');
    row.className = 'yt__track';
    const head = document.createElement('div');
    head.className = 'yt__track-head';
    const name = document.createElement('b');
    name.textContent = preset.name;
    const meta = document.createElement('span');
    meta.className = 'yt__track-meta';
    meta.textContent = presetDaysLabel(preset.days) + ' · ' + preset.times.join(', ');
    const actions = document.createElement('span');
    actions.className = 'yt__track-actions';
    const useBtn = document.createElement('button');
    useBtn.type = 'button';
    useBtn.className = 'btn btn--primary';
    useBtn.textContent = 'Use';
    useBtn.addEventListener('click', () => {
      $('yt-when').value = 'preset';
      renderPresetSelect();
      $('yt-preset-select').value = preset.id;
      updateScheduleUI();
      ($('yt-form-panel').hidden ? $('yt-presets-panel') : $('yt-form-panel')).scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', () => {
      presets = presets.filter(p => p.id !== preset.id);
      savePresets();
      renderPresets();
      renderPresetSelect();
      updateSlotPreview();
    });
    actions.appendChild(useBtn);
    actions.appendChild(delBtn);
    head.appendChild(name);
    head.appendChild(meta);
    head.appendChild(actions);
    row.appendChild(head);
    box.appendChild(row);
  });
}

function savePresetFromForm(e) {
  e.preventDefault();
  const err = $('yt-preset-error');
  err.hidden = true;
  const name = $('yt-preset-name').value.trim();
  const days = Array.from($('yt-preset-days').querySelectorAll('input:checked')).map(i => Number(i.value));
  const rawTimes = ['yt-preset-t1', 'yt-preset-t2', 'yt-preset-t3'].map(id => $(id).value).filter(Boolean);
  const times = Array.from(new Set(rawTimes)).sort();
  let msg = '';
  if (!name) msg = 'Give the preset a name.';
  else if (!days.length) msg = 'Pick at least one day.';
  else if (!times.length) msg = 'Pick at least one time (time 1).';
  if (msg) { err.textContent = msg; err.hidden = false; return; }

  presets.push({ id: 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name, days, times });
  savePresets();
  $('yt-preset-name').value = '';
  $('yt-preset-t2').value = '';
  $('yt-preset-t3').value = '';
  renderPresets();
  renderPresetSelect();
  updateSlotPreview();
}

function updateScheduleUI() {
  const when = $('yt-when').value;
  $('yt-privacy-field').hidden = when !== 'now';
  $('yt-when-field').hidden = when !== 'custom';
  $('yt-preset-field').hidden = when !== 'preset';
  $('yt-schedule-note').hidden = when === 'now';
  updateSlotPreview();
}

function occupiedTimestamps() {
  const list = externalOccupied.slice();
  const store = loadStore();
  Object.values(store).forEach(v => {
    if (!v.scheduledAt) return;
    const t = Date.parse(v.scheduledAt);
    if (!isNaN(t)) list.push(t);
  });
  return list;
}

// the next free slot for a preset from now forward, skipping minutes already taken
function findNextSlot(preset) {
  const earliest = Date.now() + SCHEDULE_LEAD_MS;
  const taken = new Set(occupiedTimestamps().map(t => Math.floor(t / 60000)));
  const times = preset.times
    .map(t => { const parts = t.split(':').map(Number); return parts[0] * 60 + parts[1]; })
    .filter(n => !isNaN(n))
    .sort((a, b) => a - b);
  if (!times.length || !preset.days || !preset.days.length) return null;
  const base = new Date(earliest);
  base.setHours(0, 0, 0, 0);
  for (let d = 0; d < 366; d++) {
    const day = new Date(base);
    day.setDate(base.getDate() + d);
    if (!preset.days.includes(day.getDay())) continue;
    for (const mins of times) {
      const slot = new Date(day);
      slot.setHours(Math.floor(mins / 60), mins % 60, 0, 0);
      if (slot.getTime() < earliest) continue;
      if (taken.has(Math.floor(slot.getTime() / 60000))) continue;
      return slot;
    }
  }
  return null;
}

function updateSlotPreview() {
  const field = $('yt-preset-field');
  if (field.hidden) return;
  const el = $('yt-slot-preview');
  if (!presets.length) { el.textContent = 'No presets yet. Create one below.'; return; }
  const preset = presets.find(p => p.id === $('yt-preset-select').value);
  if (!preset) { el.textContent = 'Pick a preset to see its next free slot.'; return; }
  const slot = findNextSlot(preset);
  el.textContent = slot
    ? 'Next free slot: ' + fmtDateTime(slot) + '. It is assigned when you upload, and slots already in use are skipped.'
    : 'No free slot found in the next year for this preset.';
}

// look at the channel's scheduled videos too, so slots set outside myklip are respected
async function refreshExternalOccupied(force) {
  if (!token) return;
  if (!force && Date.now() - externalFetchedAt < 60000) return;
  try {
    const r1 = await api('https://www.googleapis.com/youtube/v3/channels?part=contentDetails&mine=true');
    const ch = ((await r1.json()).items || [])[0];
    const uploads = ch && ch.contentDetails && ch.contentDetails.relatedPlaylists && ch.contentDetails.relatedPlaylists.uploads;
    if (uploads) {
      const r2 = await api('https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&maxResults=50&playlistId=' + encodeURIComponent(uploads));
      const ids = ((await r2.json()).items || []).map(i => i.contentDetails && i.contentDetails.videoId).filter(Boolean);
      if (ids.length) {
        const r3 = await api('https://www.googleapis.com/youtube/v3/videos?part=status&id=' + encodeURIComponent(ids.join(',')));
        externalOccupied = ((await r3.json()).items || [])
          .map(v => v.status && v.status.publishAt)
          .filter(Boolean)
          .map(t => Date.parse(t))
          .filter(t => !isNaN(t) && t > Date.now());
      } else {
        externalOccupied = [];
      }
    } else {
      externalOccupied = [];
    }
    externalFetchedAt = Date.now();
  } catch (e) {
    // keep whatever we had; local tracking still works without the network call
  }
  updateSlotPreview();
  renderTracking();
}

// ---------- schedule tracker ----------

// ask YouTube which recorded videos still exist; a video deleted on YouTube unlocks its
// Drive file again so it can be uploaded once more. returns true when a record was removed.
async function reconcileStore() {
  const store = loadStore();
  const ids = Array.from(new Set(Object.values(store).map(v => v && v.videoId).filter(Boolean)));
  if (!ids.length || !token) return false;
  try {
    const alive = new Set();
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      const r = await api('https://www.googleapis.com/youtube/v3/videos?part=id&id=' + encodeURIComponent(chunk.join(',')));
      const data = await r.json();
      (data.items || []).forEach(v => { if (v.id) alive.add(v.id); });
    }
    const fresh = loadStore();
    let changed = false;
    Object.keys(fresh).forEach(driveId => {
      const vid = fresh[driveId] && fresh[driveId].videoId;
      if (vid && !alive.has(vid)) { delete fresh[driveId]; changed = true; }
    });
    if (changed) saveStore(fresh);
    return changed;
  } catch (e) {
    // network or quota error: leave the local records untouched
    return false;
  }
}

function refreshFolderList() {
  if (!pickedFolder || uploading) return;
  openFolder(pickedFolder, pickedFile ? pickedFile.id : null);
}

async function checkTracker() {
  const btn = $('yt-track-refresh');
  const note = $('yt-track-refresh-note');
  btn.disabled = true;
  note.textContent = 'Checking YouTube...';
  try {
    const changed = await reconcileStore();
    await refreshExternalOccupied(true);
    renderTracking();
    refreshFolderList();
    note.textContent = changed
      ? 'A video that no longer exists on YouTube was unlocked.'
      : 'Everything in the tracker still exists on YouTube.';
  } finally {
    btn.disabled = false;
  }
}

function unlockRecord(driveId) {
  const store = loadStore();
  if (!store[driveId]) return;
  delete store[driveId];
  saveStore(store);
  renderTracking();
  refreshFolderList();
}

function renderTracking() {
  updateOverview();
  const box = $('yt-track-list');
  if (!box) return;
  box.innerHTML = '';
  const store = loadStore();
  const now = Date.now();
  const entries = Object.keys(store).map(driveId => Object.assign({ driveId }, store[driveId]));
  entries.sort((a, b) => {
    const ta = a.scheduledAt ? Date.parse(a.scheduledAt) : NaN;
    const tb = b.scheduledAt ? Date.parse(b.scheduledAt) : NaN;
    const ua = !isNaN(ta) && ta > now;
    const ub = !isNaN(tb) && tb > now;
    if (ua !== ub) return ua ? -1 : 1;
    const va = !isNaN(ta) ? ta : Date.parse(a.at) || 0;
    const vb = !isNaN(tb) ? tb : Date.parse(b.at) || 0;
    return ua ? va - vb : vb - va;
  });

  if (!entries.length) {
    const p = document.createElement('p');
    p.className = 'yt__note';
    p.textContent = 'Nothing tracked yet. Upload or schedule a video and it will show up here.';
    box.appendChild(p);
  }

  entries.forEach(v => {
    const scheduledMs = v.scheduledAt ? Date.parse(v.scheduledAt) : NaN;
    const upcoming = !isNaN(scheduledMs) && scheduledMs > now;
    const row = document.createElement('div');
    row.className = 'yt__track';
    const head = document.createElement('div');
    head.className = 'yt__track-head';
    const title = document.createElement('b');
    title.textContent = v.title || 'Untitled';
    const tag = document.createElement('span');
    tag.className = 'yt__tag' + (upcoming ? '' : ' yt__tag--done');
    tag.textContent = upcoming ? 'scheduled' : 'uploaded';
    const actions = document.createElement('span');
    actions.className = 'yt__track-actions';
    const unlock = document.createElement('button');
    unlock.type = 'button';
    unlock.className = 'btn';
    unlock.textContent = 'Unlock';
    unlock.title = 'Remove this record so the Drive file can be uploaded again';
    unlock.addEventListener('click', () => unlockRecord(v.driveId));
    actions.appendChild(unlock);
    head.appendChild(title);
    head.appendChild(tag);
    head.appendChild(actions);

    const meta = document.createElement('span');
    meta.className = 'yt__track-meta';
    meta.textContent = upcoming
      ? 'Publishes ' + fmtDateTime(scheduledMs)
      : (!isNaN(scheduledMs) ? 'Scheduled for ' + fmtDateTime(scheduledMs) + ' · uploaded ' + fmtDateTime(v.at) : 'Uploaded ' + fmtDateTime(v.at));
    row.appendChild(head);
    row.appendChild(meta);

    if (v.videoId) {
      const a = document.createElement('a');
      a.href = 'https://youtu.be/' + v.videoId;
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = 'Open on YouTube';
      row.appendChild(a);
    }
    box.appendChild(row);
  });

  // show upcoming slots that exist on YouTube but not in this browser's tracker
  const localSlots = new Set(entries.filter(v => v.scheduledAt).map(v => Math.floor(Date.parse(v.scheduledAt) / 60000)));
  const extra = externalOccupied
    .filter(t => t > now && !localSlots.has(Math.floor(t / 60000)))
    .sort((a, b) => a - b);
  const note = $('yt-external-note');
  if (extra.length) {
    note.hidden = false;
    note.textContent = 'Also scheduled on your YouTube channel: ' + extra.slice(0, 10).map(fmtDateTime).join(' · ') + (extra.length > 10 ? ' …' : '');
  } else {
    note.hidden = true;
    note.textContent = '';
  }
}

// ---------- wire up ----------

document.addEventListener('DOMContentLoaded', () => {
  $('yt-login').addEventListener('click', signIn);
  $('yt-logout').addEventListener('click', () => logout(false));
  $('yt-pick').addEventListener('click', openFolderPicker);
  $('yt-form').addEventListener('submit', doUpload);
  $('yt-cancel').addEventListener('click', () => {
    $('yt-form-panel').hidden = true;
    pickedFile = null;
    clearLastFile();
  });
  $('yt-when').addEventListener('change', updateScheduleUI);
  $('yt-preset-select').addEventListener('change', updateSlotPreview);
  $('yt-preset-form').addEventListener('submit', savePresetFromForm);
  $('yt-track-refresh').addEventListener('click', checkTracker);

  renderPresetDays();
  renderPresets();
  renderPresetSelect();
  updateScheduleUI();
  renderTracking();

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
