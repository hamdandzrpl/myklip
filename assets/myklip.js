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
let lastUploadDone = false;    // the done panel is showing after a successful upload
let uploadCancelled = false;   // the user pressed "Cancel upload"
let uploadAbort = null;        // AbortController for the active download/upload
let folderLoadPromise = null;  // resolves when the current folder list finishes rendering
let currentFolderVideos = [];  // video files of the folder currently listed
let currentFolderFiles = [];   // every file of the folder currently listed (incl. .txt/.md sidecars)
let sidecarSnapshot = null;    // form state before a sidecar was applied, for Undo

const $ = id => document.getElementById(id);

function fmtDateTime(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, {
    weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
}

function fmtSpeed(bytesPerSec) {
  if (!isFinite(bytesPerSec) || bytesPerSec <= 0) return '';
  if (bytesPerSec >= 1e6) return (bytesPerSec / 1e6).toFixed(1) + ' MB/s';
  if (bytesPerSec >= 1e3) return Math.round(bytesPerSec / 1e3) + ' KB/s';
  return Math.round(bytesPerSec) + ' B/s';
}

function fmtEta(sec) {
  if (!isFinite(sec) || sec < 0) return '';
  sec = Math.round(sec);
  if (sec < 60) return sec + 's';
  const m = Math.floor(sec / 60), s = sec % 60;
  if (m < 60) return m + 'm ' + s + 's';
  return Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
}

function fmtIn(ms) {
  if (ms <= 0) return 'now';
  const mins = Math.round(ms / 60000);
  if (mins < 60) return 'in ' + mins + ' min';
  const h = Math.floor(mins / 60), m = mins % 60;
  if (h < 24) return 'in ' + h + 'h' + (m ? ' ' + m + 'm' : '');
  const d = Math.floor(h / 24), rh = h % 24;
  return 'in ' + d + 'd' + (rh ? ' ' + rh + 'h' : '');
}

// the stepper above the upload workspace: 1 pick, 2 details, 3 upload
function updateSteps() {
  const list = $('yt-steps');
  if (!list) return;
  const order = { pick: 0, details: 1, upload: 2 };
  let stage = 'pick';
  if (token) {
    if (uploading) stage = 'upload';
    else if (lastUploadDone) stage = 'done';
    else if (pickedFile) stage = 'details';
  }
  list.querySelectorAll('li').forEach(li => {
    const key = li.dataset.step;
    let state = 'todo';
    if (stage === 'done') state = 'done';
    else if (order[key] < order[stage]) state = 'done';
    else if (key === stage) state = 'active';
    li.dataset.state = state;
    if (state === 'active') li.setAttribute('aria-current', 'step');
    else li.removeAttribute('aria-current');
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
  const gh = document.getElementById('stat-google-hint');
  if (gh && !token) gh.textContent = 'Drive read, YouTube upload';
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
  updateSteps();
  window.dispatchEvent(new Event('myklip-google-auth'));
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
    const gh = $('stat-google-hint');
    if (gh) gh.textContent = 'YouTube · ' + sn.title;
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
  lastUploadDone = false;
  updateOverview();
  updateSteps();
  window.dispatchEvent(new Event('myklip-google-auth'));
}

// Drive to TikTok lives in its own script but shares this Google session for listing
// and streaming Drive files. The token never leaves this page for any other purpose.
window.myklipGoogle = {
  getToken: () => (token && token.expires_at > Date.now() + 5000 ? token.access_token : null),
  signIn,
};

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
  $('yt-list-tools').hidden = true;
  $('yt-search-empty').hidden = true;
  currentFolderVideos = [];
  currentFolderFiles = [];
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
  $('yt-list-tools').hidden = true;
  $('yt-search-empty').hidden = true;
  currentFolderVideos = [];
  currentFolderFiles = [];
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
function openFolder(folder, restoreFileId) {
  pickedFolder = { id: folder.id, name: folder.name };
  if (restoreFileId === undefined) {
    restoreFileId = null;
    saveLast({ folder: pickedFolder, fileId: null });
  } else {
    saveLast({ folder: pickedFolder, fileId: restoreFileId });
  }
  $('yt-list-tools').hidden = true;
  $('yt-search-empty').hidden = true;
  $('yt-search').value = '';
  currentFolderVideos = [];
  currentFolderFiles = [];
  const box = $('yt-files');
  box.innerHTML = '';
  const info = document.createElement('p');
  info.className = 'yt__note';
  info.textContent = 'Loading videos from ' + folder.name + '...';
  box.appendChild(info);
  const restoreId = restoreFileId;
  folderLoadPromise = (async () => {
    try {
      const files = await listDrive("'" + folder.id + "' in parents and trashed = false", 'folder,name');
      // ignore a late response if the user has already opened another folder
      if (!pickedFolder || pickedFolder.id !== folder.id) return;
      renderVideos(files, restoreId);
    } catch (e) {
      if (pickedFolder && pickedFolder.id === folder.id) info.textContent = 'Could not list the folder: ' + e.message;
    }
  })();
  return folderLoadPromise;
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
  $('yt-list-tools').hidden = false;
  $('yt-search-empty').hidden = true;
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
    b.dataset.folder = '1';
    b.dataset.name = f.name.toLowerCase();
    b.innerHTML = '<span class="radio"></span><span class="yt__fileinfo"><b></b><span>folder</span></span>';
    b.querySelector('b').textContent = f.name;
    b.addEventListener('click', () => openFolder(f));
    box.appendChild(b);
  });

  const vids = files.filter(f => (f.mimeType || '').startsWith('video/'));
  currentFolderVideos = vids;
  currentFolderFiles = files;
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
    b.dataset.name = f.name.toLowerCase();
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
  applySearch();
}

// filter the rendered folder list by file name; folders hide while a query is active
function applySearch() {
  const box = $('yt-files');
  const empty = $('yt-search-empty');
  if (!box || !empty) return;
  const q = ($('yt-search').value || '').trim().toLowerCase();
  let shown = 0;
  box.querySelectorAll('.yt__file[data-file-id]').forEach(el => {
    const match = !q || (el.dataset.name || '').includes(q);
    el.hidden = !match;
    if (match) shown++;
  });
  box.querySelectorAll('.yt__file[data-folder="1"]').forEach(el => { el.hidden = !!q; });
  empty.hidden = !(q && shown === 0);
}

function fmtSize(n) {
  if (n > 1e9) return (n / 1e9).toFixed(1) + ' GB';
  if (n > 1e6) return (n / 1e6).toFixed(1) + ' MB';
  return Math.round(n / 1e3) + ' KB';
}

// ---------- sidecar recipes: a .md or .txt next to the video fills in every setting ----------

const RECIPE_MAX_BYTES = 256 * 1024;
const RECIPE_ALIASES = {
  title: 'title', judul: 'title',
  description: 'description', desc: 'description', deskripsi: 'description',
  tags: 'tags', tag: 'tags',
  visibility: 'privacy', privacy: 'privacy', privasi: 'privacy', 'visibilitas': 'privacy',
  category: 'category', kategori: 'category',
  license: 'license', lisensi: 'license',
  'video language': 'lang', 'bahasa video': 'lang', language: 'lang', lang: 'lang',
  'title language': 'langTitle', 'bahasa judul': 'langTitle', 'bahasa judul dan deskripsi': 'langTitle',
  'made for kids': 'madeForKids', 'untuk anak': 'madeForKids',
  embeddable: 'embeddable', 'allow embedding': 'embeddable',
  comments: 'commentEnabled', comment: 'commentEnabled', komentar: 'commentEnabled', 'allow comments': 'commentEnabled',
  publish: 'when', when: 'when', schedule: 'when', jadwal: 'when',
  'publish at': 'publishAt', 'publish_at': 'publishAt', 'schedule at': 'publishAt', 'tanggal tayang': 'publishAt',
  preset: 'preset', 'preset name': 'preset', 'preset id': 'preset', 'nama preset': 'preset',
  remember: 'remember', 'remember settings': 'remember',
  'auto apply': 'auto', 'auto apply setting': 'auto', auto: 'auto', otomatis: 'auto',
};
const LANG_ALIASES = {
  id: 'id', indonesian: 'id', 'bahasa indonesia': 'id', indo: 'id',
  en: 'en', english: 'en', inggris: 'en',
  ms: 'ms', malay: 'ms', melayu: 'ms',
  ar: 'ar', arabic: 'ar', arab: 'ar',
  de: 'de', german: 'de', jerman: 'de',
  es: 'es', spanish: 'es', spanyol: 'es',
  fr: 'fr', french: 'fr', prancis: 'fr',
  hi: 'hi', hindi: 'hi', ja: 'ja', japanese: 'ja', jepang: 'ja',
  ko: 'ko', korean: 'ko', korea: 'ko',
  pt: 'pt', portuguese: 'pt', portugis: 'pt',
  th: 'th', thai: 'th', vi: 'vi', vietnamese: 'vi', vietnam: 'vi',
  zh: 'zh', chinese: 'zh', mandarin: 'zh', 'china': 'zh',
};
const BOOL_WORDS = {
  yes: true, true: true, on: true, ya: true, y: true, '1': true, allow: true, active: true,
  no: false, false: false, off: false, tidak: false, n: false, '0': false, block: false, disabled: false,
};

function readBool(value, fallback) {
  if (typeof value === 'boolean') return value;
  const key = String(value || '').trim().toLowerCase();
  if (key in BOOL_WORDS) return BOOL_WORDS[key];
  if (!key) return fallback;
  if (key.startsWith('allow') || key.startsWith('enable') || key.startsWith('bisa') || key.startsWith('ya')) return true;
  if (key.startsWith('disallow') || key.startsWith('disable') || key.startsWith('no') || key.startsWith('tidak') || key.startsWith('off') || key.startsWith('hidden')) return false;
  return fallback;
}

function normRecipeKey(raw) {
  const key = String(raw || '').toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return RECIPE_ALIASES[key] || null;
}

function resolveLang(value) {
  const key = String(value || '').trim().toLowerCase();
  if (!key || key === 'auto' || key === 'none' || key === 'unset') return '';
  return LANG_ALIASES[key] || key;
}

function resolvePrivacy(value) {
  const key = String(value || '').trim().toLowerCase();
  if (key === 'public' || key === 'publik' || key === 'umum') return 'public';
  if (key === 'unlisted' || key === 'tidak publik' || key === 'tidak terdaftar') return 'unlisted';
  if (key === 'private' || key === 'privat' || key === 'pribadi' || key === 'tersembunyi') return 'private';
  return null;
}

// "18 Jan 2027 19:00", "2027-01-18 19:00", "2027-01-18T19:00:00+07:00" (ISO strings are parsed as-is)
function parseRecipeDate(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const iso = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(raw) ? raw : raw.replace(' ', 'T');
  let d = new Date(iso);
  if (isNaN(d.getTime())) d = new Date(raw);
  return isNaN(d.getTime()) ? null : d;
}

function listTargetFor(key) {
  const list = LANG_ALIASES;
  return list;
}

// flatten JSON recipes: allow {video:{...}}, {settings:{...}}, snake_case keys, top-level arrays
function normalizeKeysDeep(value, depth) {
  if (Array.isArray(value)) return value.map(v => normalizeKeysDeep(v, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const out = {};
  Object.keys(value).forEach(k => {
    const nk = k.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
    let v = value[k];
    if (depth === 0 && ['video', 'settings', 'setting', 'config', 'recipe'].includes(nk)) {
      v = normalizeKeysDeep(v, 1);
      if (v && typeof v === 'object' && !Array.isArray(v)) Object.assign(out, v);
      return;
    }
    if (Array.isArray(v) && nk === 'tags') { out.tags = v.map(String); return; }
    const mapped = normRecipeKey(nk) || nk;
    out[mapped] = normalizeKeysDeep(v, depth + 1);
  });
  return out;
}

// turn generic key/value data (from markdown or JSON) into the recipe object
function buildRecipeOut(data, rawText) {
  const out = { title: null, description: null, tags: null, privacy: null, category: null, license: null, lang: null, langTitle: null, madeForKids: null, embeddable: null, commentEnabled: null, when: null, publishAt: null, preset: null, remember: null, auto: null };

  if (typeof data.title === 'string') out.title = data.title;
  if (typeof data.description === 'string') out.description = data.description;
  if (Array.isArray(data.tags)) out.tags = data.tags.map(t => String(t).trim()).filter(Boolean);
  else if (typeof data.tags === 'string') out.tags = data.tags.split(',').map(t => t.trim()).filter(Boolean);

  if (data.privacy !== undefined) out.privacy = resolvePrivacy(data.privacy);
  if (data.category !== undefined) out.category = String(data.category).trim();
  if (data.license !== undefined) out.license = String(data.license).trim().toLowerCase();
  if (data.lang !== undefined) out.lang = resolveLang(data.lang);
  if (data.langTitle !== undefined) out.langTitle = resolveLang(data.langTitle);
  if (data.madeForKids !== undefined) out.madeForKids = readBool(data.madeForKids, null);
  if (data.embeddable !== undefined) out.embeddable = readBool(data.embeddable, null);
  if (data.commentEnabled !== undefined) out.commentEnabled = readBool(data.commentEnabled, null);
  if (data.remember !== undefined) out.remember = readBool(data.remember, null);
  if (data.auto !== undefined) out.auto = readBool(data.auto, null);

  if (data.publishAt !== undefined) out.publishAt = String(data.publishAt).trim();
  if (data.when !== undefined) {
    const w = String(data.when).trim().toLowerCase();
    if (w === 'preset' || w === 'now' || w === 'custom') out.when = w;
    else if (out.publishAt) out.when = 'custom';
  }
  if (out.publishAt) out.when = 'custom';
  if (data.preset !== undefined) {
    out.preset = String(data.preset).trim();
    if (out.when === null) out.when = 'preset';
  }

  // fall back to the whole document for free-form .txt files with no key: value lines
  if (out.title === null && out.description === null && out.tags === null) {
    const prose = String(rawText || '').trim();
    if (prose && !/^[\w \-/()]+:/m.test(prose) && !prose.startsWith('{')) {
      const [first, ...rest] = prose.split('\n');
      out.title = first.trim().replace(/^#+\s*/, '');
      out.description = rest.join('\n').trim();
    }
  }
  return out;
}

// markdown / txt parser: one `key: value` per line, `|` blocks, `- item` lists
function parseKeyValueRecipe(text) {
  const data = {};
  const source = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = source.split('\n');

  const setValue = (key, value) => {
    if (!key) return;
    const current = data[key];
    const isOurKey = ['tags', 'lang', 'langTitle', 'publishAt', 'preset', 'when'].includes(key);
    if (isOurKey) {
      data[key] = value;
      return;
    }
    if (current === undefined || current === null || current === '') data[key] = value;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // comment: heading, or top-level `#`, `//`, `;`
    if (/^\s{0,3}#{1,6}\s/.test(line) && !/:/.test(line)) continue;
    if (/^\s*(\/\/|;)/.test(line)) continue;
    if (!line.trim()) continue;

    const m = /^([A-Za-z][\w \-/()]*?)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const rawKey = m[1].trim().toLowerCase();
    const key = normRecipeKey(rawKey);
    const rest = m[2];
    const trimmed = rest.trim();

    if (key && /^[|>][+-]?$/.test(trimmed)) {
      const block = [];
      let j = i + 1;
      while (j < lines.length) {
        if (!lines[j].trim()) { block.push(''); j++; continue; }
        if (/^\s/.test(lines[j])) { block.push(lines[j].replace(/^\s{1,4}/, '')); j++; continue; }
        break;
      }
      setValue(key, block.join('\n').trim());
      i = j - 1;
      continue;
    }

    if (trimmed === '') {
      const items = [];
      let j = i + 1;
      while (j < lines.length) {
        const sub = lines[j];
        if (/^\s*[-*]\s+/.test(sub)) { items.push(sub.replace(/^\s*[-*]\s+/, '').trim()); j++; continue; }
        if (!sub.trim()) { j++; continue; }
        break;
      }
      if (items.length) {
        setValue(key || rawKey, items);
        i = j - 1;
        continue;
      }
      continue;
    }

    let value = trimmed;
    if (key === 'tags') {
      value = value.split(',').map(t => t.trim()).filter(Boolean);
    } else {
      value = value.replace(/^["'](.*)["']$/, '$1');
    }
    setValue(key || rawKey, value);
  }
  return data;
}

// JSON parser: a .md/.txt holding a JSON object, or a file saved as .json
function parseJsonRecipe(text) {
  let raw = String(text || '').replace(/^\uFEFF/, '').trim();
  const fence = /^```[a-zA-Z]*\s*\n([\s\S]*?)\n```/.exec(raw);
  if (fence) raw = fence[1].trim();
  if (!raw.startsWith('{')) return null;
  let obj;
  try { obj = JSON.parse(raw); } catch (e) { return null; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  return normalizeKeysDeep(obj, 0);
}

function parseRecipe(text) {
  const source = String(text || '').replace(/^\uFEFF/, '');
  // JSON first (agents usually emit JSON; it handles newlines in descriptions cleanly)
  const jsonData = parseJsonRecipe(source);
  if (jsonData) return buildRecipeOut(jsonData, source);
  return buildRecipeOut(parseKeyValueRecipe(source), source);
}

function findSidecarFor(video) {
  const stem = String(video.name || '').replace(/\.[^.]+$/, '').toLowerCase();
  if (!stem) return null;
  const match = currentFolderFiles.find(f => {
    const name = String(f.name || '');
    const isText = /\.(md|markdown|txt|text|json)$/i.test(name) || f.mimeType === 'text/markdown' || f.mimeType === 'text/plain' || f.mimeType === 'application/json' || f.mimeType === 'application/vnd.google-apps.document';
    return isText && name.replace(/\.[^.]+$/, '').toLowerCase() === stem;
  });
  return match || null;
}

function snapshotForm() {
  return {
    title: $('yt-title').value,
    desc: $('yt-desc').value,
    tags: tagList.slice(),
    privacy: $('yt-privacy').value,
    category: $('yt-category').value,
    license: $('yt-license').value,
    lang: $('yt-lang').value,
    langTitle: $('yt-lang-title').value,
    madeForKids: $('yt-made-for-kids').checked,
    embeddable: $('yt-embeddable').checked,
    commentEnabled: $('yt-comment-enabled').checked,
    when: $('yt-when').value,
    whenAt: $('yt-when-at').value,
    presetId: $('yt-preset-select').value,
    remember: $('yt-remember-settings').checked,
  };
}

function restoreForm(snap) {
  if (!snap) return;
  $('yt-title').value = snap.title;
  $('yt-desc').value = snap.desc;
  tagList = snap.tags.slice();
  renderTags();
  $('yt-privacy').value = snap.privacy;
  $('yt-category').value = snap.category;
  $('yt-license').value = snap.license;
  $('yt-lang').value = snap.lang;
  $('yt-lang-title').value = snap.langTitle;
  $('yt-made-for-kids').checked = snap.madeForKids;
  $('yt-embeddable').checked = snap.embeddable;
  $('yt-comment-enabled').checked = snap.commentEnabled;
  $('yt-when').value = snap.when;
  $('yt-when-at').value = snap.whenAt;
  $('yt-preset-select').value = snap.presetId;
  $('yt-remember-settings').checked = snap.remember;
  updateScheduleUI();
  updateSummary();
}

function applyRecipe(recipe) {
  const applied = [];
  if (recipe.title) { $('yt-title').value = recipe.title.slice(0, 100); applied.push('title'); }
  if (recipe.description !== null) { $('yt-desc').value = recipe.description.slice(0, 5000); applied.push('description'); }
  if (recipe.tags) { tagList = recipe.tags.slice(); renderTags(); applied.push('tags'); }
  if (recipe.privacy) { $('yt-privacy').value = recipe.privacy; applied.push('visibility'); }
  if (recipe.category) {
    // accept a numeric id ("27") or a label ("education", "pendidikan") for the category dropdown
    const options = Array.from($('yt-category').options);
    const want = recipe.category.toLowerCase();
    const byValue = options.find(o => o.value === want);
    const byLabel = options.find(o => o.textContent.toLowerCase().includes(want) || o.textContent.toLowerCase().startsWith(want));
    if (byValue || byLabel) { $('yt-category').value = (byValue || byLabel).value; applied.push('category'); }
  }
  if (recipe.license) {
    const license = recipe.license === 'creativecommons' || recipe.license === 'creative commons' || recipe.license === 'cc' ? 'creativeCommon' : recipe.license === 'youtube' || recipe.license === 'standard' || recipe.license === 'standard youtube' ? 'youtube' : null;
    if (license) { $('yt-license').value = license; applied.push('license'); }
  }
  if (recipe.lang !== null && hasSelectValue('yt-lang', recipe.lang)) { $('yt-lang').value = recipe.lang; if (recipe.lang) applied.push('video language'); }
  if (recipe.langTitle !== null && hasSelectValue('yt-lang-title', recipe.langTitle)) { $('yt-lang-title').value = recipe.langTitle; if (recipe.langTitle) applied.push('title language'); }
  if (recipe.madeForKids !== null) { $('yt-made-for-kids').checked = recipe.madeForKids; applied.push('made for kids'); }
  if (recipe.embeddable !== null) { $('yt-embeddable').checked = recipe.embeddable; applied.push('embedding'); }
  if (recipe.commentEnabled !== null) { $('yt-comment-enabled').checked = recipe.commentEnabled; applied.push('comments'); }

  let scheduleText = '';
  if (recipe.when === 'preset' && recipe.preset) {
    const preset = presets.find(p => p.id === recipe.preset) || presets.find(p => p.name.toLowerCase() === recipe.preset.toLowerCase());
    if (preset) {
      renderPresetSelect();
      $('yt-when').value = 'preset';
      $('yt-preset-select').value = preset.id;
      scheduleText = 'preset "' + preset.name + '"';
      applied.push('preset');
    }
  } else if (recipe.publishAt) {
    const d = parseRecipeDate(recipe.publishAt);
    if (d && d.getTime() > Date.now() + 5 * 60 * 1000) {
      const pad = n => String(n).padStart(2, '0');
      $('yt-when').value = 'custom';
      $('yt-when-at').value = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
      scheduleText = 'publish at ' + fmtDateTime(d);
      applied.push('schedule');
    }
  } else if (recipe.when === 'now') {
    $('yt-when').value = 'now';
    $('yt-when-at').value = '';
  }
  if (recipe.remember !== null) {
    $('yt-remember-settings').checked = recipe.remember;
    if (!recipe.remember) { try { localStorage.removeItem(SETTINGS_KEY); } catch {} }
  }
  updateScheduleUI();
  updateSummary();
  return { applied, scheduleText };
}

function showSidecarBanner(text) {
  const el = $('yt-sidecar');
  if (!el) return;
  $('yt-sidecar-text').textContent = text;
  el.hidden = false;
}

function hideSidecarBanner() {
  const el = $('yt-sidecar');
  if (el) el.hidden = true;
}

async function loadTextFile(file, token) {
  const base = 'https://www.googleapis.com/drive/v3/files/' + file.id;
  // Google Docs editors files (Docs/Sheets/Slides) cannot be downloaded with alt=media; export as plain text
  const isGoogleDoc = String(file.mimeType || '').startsWith('application/vnd.google-apps.');
  const url = isGoogleDoc
    ? base + '/export?mimeType=' + encodeURIComponent('text/plain')
    : base + '?alt=media';
  const r = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
  if (!r.ok) {
    let reason = '';
    try { const j = await r.json(); reason = (j.error && j.error.message) || ''; } catch {}
    const err = new Error(reason || ('HTTP ' + r.status));
    err.status = r.status;
    throw err;
  }
  return r.text();
}

// read the sidecar (if any) for a picked video and apply its settings
async function maybeApplyRecipe(video) {
  hideSidecarBanner();
  sidecarSnapshot = null;
  const sidecar = findSidecarFor(video);
  if (!sidecar || !token) return;
  if (Number(sidecar.size) > RECIPE_MAX_BYTES) {
    showSidecarBanner(sidecar.name + ' is too large to read (limit 256 KB).');
    return;
  }
  try {
    const text = await loadTextFile(sidecar, token.access_token);
    if (!pickedFile || pickedFile.id !== video.id) return; // the user moved on while it loaded
    const recipe = parseRecipe(text);
    if (recipe.auto === false) {
      showSidecarBanner('Found ' + sidecar.name + ' but "auto apply: no" is set, so nothing was changed.');
      return;
    }
    sidecarSnapshot = snapshotForm();
    const { applied, scheduleText } = applyRecipe(recipe);
    const parts = [];
    if (applied.length) parts.push('applied ' + applied.length + ' setting' + (applied.length > 1 ? 's' : '') + ': ' + applied.join(', '));
    if (scheduleText) parts.push(scheduleText);
    $('yt-sidecar-text').textContent = sidecar.name + ': ' + (parts.length ? parts.join(' · ') : 'no recognised settings, check the format guide');
    $('yt-sidecar').dataset.name = sidecar.name;
    $('yt-sidecar').hidden = false;
  } catch (e) {
    showSidecarBanner('Could not read ' + sidecar.name + ': ' + e.message);
  }
}

// the in-form format guide (mirrors docs/RECIPE_FORMAT.md)
const RECIPE_HELP_HTML = `
  <h3>Automatic settings from a .md or .txt file</h3>
  <p>Put a text file in the same Drive folder as the video, with the same name: <code>clip.mp4</code> pairs with <code>clip.md</code> or <code>clip.txt</code>. When you pick the video, myklip reads the file and fills in every setting it knows. Nothing is uploaded until you press Upload to YouTube, and the banner above the form has an Undo button.</p>
  <p>Format: either a JSON object (<code>.json</code>, or a <code>.md</code> holding JSON), or one <code>key: value</code> per line. Keys are not case sensitive. <code>#</code> headings and lines starting with <code>#</code>, <code>//</code> or <code>;</code> are ignored. Values can be written in English or Indonesian.</p>
  <pre>// JSON (a .json file, or JSON inside a .md file)
{
  "title": "3D cutaway of a fiber optic cable",
  "description": "How light travels through fiber optics...",
  "tags": ["fiber optics", "total internal reflection", "optics science"],
  "visibility": "public",
  "category": "Education",
  "license": "standard",
  "video_language": "en",
  "title_language": "en",
  "made_for_kids": false,
  "embeddable": true,
  "comments": true,
  "publish_at": "2026-06-01T19:00:00+07:00",
  "preset": "Daily stock",
  "remember": true
}

// key: value (works in .md / .txt)
title: 3D cutaway of a fiber optic cable
description: |
  How light travels through fiber optics,
  explained with a 3D cutaway animation.

  Watch the full series: https://example.com
tags: fiber optics, total internal reflection, optics science
visibility: public
category: Education
license: standard
video language: English
title language: English
made for kids: no
embeddable: yes
comments: yes
publish at: 2026-06-01 19:00
preset: Daily stock</pre>
  <pre>title: 3D cutaway of a fiber optic cable
description: |
  How light travels through fiber optics,
  explained with a 3D cutaway animation.

  Watch the full series: https://example.com
tags: fiber optics, total internal reflection, optics science
visibility: public
category: Education
license: standard
video language: English
title language: English
made for kids: no
embeddable: yes
comments: yes
publish at: 2026-06-01 19:00
preset: Daily stock</pre>
  <h3>Supported keys</h3>
  <ul>
    <li><code>title</code> (judul), <code>description</code> (deskripsi), <code>tags</code> (koma atau daftar <code>- tag</code>)</li>
    <li><code>visibility</code>: public / unlisted / private, <code>category</code>: name or numeric id, <code>license</code>: standard / creative commons</li>
    <li><code>video language</code>, <code>title language</code>: English, Indonesian, etc. (or en, id, ...)</li>
    <li><code>made for kids</code>, <code>embeddable</code>, <code>comments</code>: yes / no</li>
    <li><code>publish at</code> (date &amp; time in your local time), <code>preset</code> (preset name or id), or <code>publish: now</code></li>
    <li><code>remember: no</code> if this file should not update the saved settings</li>
  </ul>
  <p>Only <code>title</code>, <code>description</code> and <code>tags</code> accept multi-line values (use <code>|</code> after the colon, then indent the lines). Missing keys are left as they are. English &amp; Indonesian keys are both accepted; the full reference is in <code>docs/RECIPE_FORMAT.md</code>.</p>
`;

function toggleRecipeHelp(force) {
  const box = $('yt-recipe-help');
  if (!box) return;
  const show = force !== undefined ? force : box.hidden;
  if (show) box.innerHTML = RECIPE_HELP_HTML;
  box.hidden = !show;
}

function pickVideo(f, btn) {
  const isNew = !pickedFile || pickedFile.id !== f.id;
  pickedFile = f;
  lastUploadDone = false;
  saveLast({ fileId: f.id });
  const box = $('yt-files');
  box.querySelectorAll('.yt__file').forEach(el => el.setAttribute('aria-checked', el === btn ? 'true' : 'false'));
  $('yt-file-title').textContent = f.name;
  if (isNew) {
    $('yt-title').value = f.name.replace(/\.[^.]+$/, '');
    $('yt-desc').value = '';
    clearTags();
  }
  // summary strip: thumbnail, size/duration, and the current publish plan
  const sumName = $('yt-summary-name');
  const sumMeta = $('yt-summary-meta');
  const sumThumb = $('yt-summary-thumb');
  if (sumName) sumName.textContent = f.name;
  if (sumMeta) {
    const dur = f.videoMediaMetadata && f.videoMediaMetadata.durationMs ? Math.round(f.videoMediaMetadata.durationMs / 1000) + 's' : '';
    const size = f.size ? fmtSize(+f.size) : '';
    sumMeta.textContent = [size, dur].filter(Boolean).join(' · ') || 'video';
  }
  if (sumThumb) {
    const src = f.thumbnailLink || '';
    sumThumb.hidden = !src;
    if (src) { sumThumb.src = src; sumThumb.onerror = () => { sumThumb.hidden = true; }; }
  }
  $('yt-upload-error').hidden = true;
  $('yt-done').hidden = true;
  $('yt-form').hidden = false;
  $('yt-progress').hidden = true;
  $('yt-upload-cancel').hidden = true;
  $('yt-bar').style.width = '0%';
  $('yt-form-panel').hidden = false;
  updateSummary();
  updateSteps();
  maybeApplyRecipe(f);
  $('yt-form-panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// live publish plan shown in the summary strip as the form changes
function updateSummary() {
  const badge = $('yt-summary-when');
  if (!badge) return;
  const when = $('yt-when').value;
  if (when === 'now') {
    const p = $('yt-privacy').value;
    badge.textContent = p === 'public' ? 'Public now' : p === 'unlisted' ? 'Unlisted now' : 'Private now';
    badge.dataset.tone = 'ok';
  } else if (when === 'custom') {
    const value = $('yt-when-at').value;
    const d = value ? new Date(value) : null;
    if (d && !isNaN(d.getTime())) {
      const soon = d.getTime() >= Date.now() + 5 * 60 * 1000;
      badge.textContent = (soon ? 'Scheduled · ' : 'Too soon · ') + fmtDateTime(d);
      badge.dataset.tone = soon ? 'ok' : 'warn';
    } else {
      badge.textContent = 'Pick a date & time';
      badge.dataset.tone = 'warn';
    }
  } else {
    const preset = presets.find(p => p.id === $('yt-preset-select').value);
    if (!preset) { badge.textContent = 'Pick a preset'; badge.dataset.tone = 'warn'; return; }
    const slot = findNextSlot(preset);
    badge.textContent = slot ? 'Scheduled · ' + fmtDateTime(slot) : 'No free slot';
    badge.dataset.tone = slot ? 'ok' : 'warn';
  }
}

// move to the next unlocked video in the folder after a successful upload
async function pickNextAvailable() {
  const hint = $('yt-next-hint');
  hint.hidden = true;
  if (folderLoadPromise) { try { await folderLoadPromise; } catch {} }
  const store = loadStore();
  const box = $('yt-files');
  for (const f of currentFolderVideos) {
    if (store[f.id]) continue;
    const btn = Array.from(box.querySelectorAll('.yt__file[data-file-id]')).find(el => el.dataset.fileId === f.id);
    if (btn && !btn.disabled) {
      if ($('yt-search').value.trim()) { $('yt-search').value = ''; applySearch(); }
      pickVideo(f, btn);
      return;
    }
  }
  hint.textContent = 'No other available videos in this folder. Pick another folder to keep going.';
  hint.hidden = false;
  $('yt-pick-panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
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

// read the Drive file as a stream so the download can show progress and be cancelled
async function downloadDriveBlob(id, onProgress, signal) {
  const res = await api(driveMediaUrl(id), { signal });
  const total = Number(res.headers.get('Content-Length')) || 0;
  if (!res.body || typeof res.body.getReader !== 'function') {
    const blob = await res.blob();
    onProgress(blob.size, blob.size || total);
    return blob;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.length) {
      chunks.push(value);
      received += value.length;
      onProgress(received, total);
    }
  }
  const type = res.headers.get('Content-Type') || 'video/mp4';
  return new Blob(chunks, { type });
}

async function uploadFile(file, sessionUrl, onProgress, signal) {
  // chunked resumable upload: 8 MB chunks, each PUT with Content-Range
  const CHUNK = 8 * 1024 * 1024;
  let offset = 0;
  while (offset < file.size) {
    if (signal && signal.aborted) throw new DOMException('Upload cancelled', 'AbortError');
    const end = Math.min(offset + CHUNK, file.size) - 1;
    const slice = file.slice(offset, end + 1);
    const res = await fetch(sessionUrl, {
      method: 'PUT',
      headers: {
        'Content-Length': String(slice.size),
        'Content-Range': 'bytes ' + offset + '-' + end + '/' + file.size,
      },
      body: slice,
      signal,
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
  const final = await fetch(sessionUrl, { method: 'PUT', headers: { 'Content-Range': 'bytes */' + file.size }, signal });
  if (!final.ok) throw new Error('Upload could not be finalized (' + final.status + ').');
  return await final.json();
}

function showUploadError(msg) {
  const el = $('yt-upload-error');
  el.hidden = false;
  el.textContent = msg;
  el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// tag chips, YouTube-style: Enter or comma turns the text into a chip instead of submitting
let tagList = [];
const TAG_MAX_CHARS = 500;

function tagCharsTotal(extra) {
  const parts = extra ? tagList.concat(extra) : tagList;
  return parts.reduce((sum, t) => sum + t.length, 0) + Math.max(0, parts.length - 1);
}

function renderTags() {
  const box = $('yt-tag-chips');
  const count = $('yt-tags-count');
  if (!box) return;
  box.innerHTML = '';
  tagList.forEach((tag, i) => {
    const chip = document.createElement('span');
    chip.className = 'yt__tagchip';
    const label = document.createElement('span');
    label.textContent = tag;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '\u00d7';
    btn.title = 'Remove tag';
    btn.setAttribute('aria-label', 'Remove tag ' + tag);
    btn.addEventListener('click', ev => {
      ev.stopPropagation();
      tagList.splice(i, 1);
      renderTags();
      $('yt-tags-input').focus();
    });
    chip.appendChild(label);
    chip.appendChild(btn);
    box.appendChild(chip);
  });
  if (count) {
    const total = tagCharsTotal();
    count.textContent = total + '/' + TAG_MAX_CHARS + (tagList.length ? ' \u00b7 ' + tagList.length + ' tag' + (tagList.length > 1 ? 's' : '') : '');
    count.dataset.over = total > TAG_MAX_CHARS ? 'true' : '';
  }
}

function addTag(raw) {
  const tag = String(raw || '').trim();
  if (!tag) return;
  if (tagList.some(t => t.toLowerCase() === tag.toLowerCase())) return;
  tagList.push(tag);
  renderTags();
}

function commitTagInput() {
  const input = $('yt-tags-input');
  if (!input) return;
  String(input.value || '').split(',').forEach(part => addTag(part));
  input.value = '';
  renderTags();
}

function clearTags() {
  tagList = [];
  const input = $('yt-tags-input');
  if (input) input.value = '';
  renderTags();
}

function wireTagInput() {
  const input = $('yt-tags-input');
  const box = $('yt-tags-box');
  if (!input || !box) return;
  box.addEventListener('click', () => input.focus());
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ',') {
      // Enter here makes a chip, never submits the upload form
      e.preventDefault();
      e.stopPropagation();
      commitTagInput();
    } else if (e.key === 'Backspace' && !input.value && tagList.length) {
      e.preventDefault();
      tagList.pop();
      renderTags();
    }
  });
  input.addEventListener('paste', e => {
    const text = (e.clipboardData || window.clipboardData).getData('text');
    if (!text) return;
    e.preventDefault();
    commitTagInput();
    text.split(/[,\n]/).forEach(part => addTag(part));
    input.focus();
  });
  input.addEventListener('blur', commitTagInput);
  input.addEventListener('input', () => {
    const count = $('yt-tags-count');
    if (!count) return;
    const total = tagCharsTotal(input.value.trim() || null);
    count.textContent = total + '/' + TAG_MAX_CHARS;
    count.dataset.over = total > TAG_MAX_CHARS ? 'true' : '';
  });
  renderTags();
}

// title/description localization plus comments and embedding can only be set after the upload;
// a failure here does not undo the upload
async function applyExtraSettings(videoId, meta) {
  if (meta && meta.snippet && meta.snippet.defaultLanguage && meta.snippet.defaultAudioLanguage) {
    try {
      const lang = meta.snippet.defaultLanguage;
      await api('https://www.googleapis.com/youtube/v3/videos?part=snippet', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify({
          id: videoId,
          snippet: {
            title: meta.snippet.title,
            description: meta.snippet.description,
            categoryId: meta.snippet.categoryId,
            tags: meta.snippet.tags,
            defaultLanguage: lang,
            defaultAudioLanguage: meta.snippet.defaultAudioLanguage,
            localizations: {
              [lang]: { title: meta.snippet.title, description: meta.snippet.description },
            },
          },
        }),
      });
    } catch (_) {}
  }
  const allowComments = $('yt-comment-enabled').checked;
  const embeddable = $('yt-embeddable').checked;
  const threads = await api('https://www.googleapis.com/youtube/v3/commentThreads?part=id&videoId=' + encodeURIComponent(videoId));
  const thread = ((await threads.json()).items || [])[0];
  const r1 = await api('https://www.googleapis.com/youtube/v3/videos?part=status', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({
      id: videoId,
      status: { embeddable, selfDeclaredMadeForKids: $('yt-made-for-kids').checked },
    }),
  });
  await r1.json();
  if (thread && thread.id) {
    await api('https://www.googleapis.com/youtube/v3/comments/setModerationStatus', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({
        id: thread.id,
        moderationStatus: allowComments ? 'published' : 'heldForReview',
      }),
    });
  }
}

// settings that carry over from one upload to the next, so only title/description/tags need typing
const SETTINGS_KEY = 'myklip-settings';

function loadSettings() {
  try { return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {}; } catch { return {}; }
}
function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(collectSettings())); } catch {}
}
function hasSelectValue(id, value) {
  const el = $(id);
  if (!el) return false;
  return Array.from(el.options || []).some(o => o.value === value);
}
function setSelectValue(id, value) {
  if (value === undefined || value === null) return;
  if (hasSelectValue(id, String(value))) $(id).value = String(value);
}
function setCheck(id, value) {
  const el = $(id);
  if (el && typeof value === 'boolean') el.checked = value;
}

// snapshot of everything reusable; title, description, tags and the schedule date are deliberately left out
function collectSettings() {
  return {
    privacy: $('yt-privacy').value,
    category: $('yt-category').value,
    license: $('yt-license').value,
    lang: $('yt-lang').value,
    langTitle: $('yt-lang-title').value,
    madeForKids: $('yt-made-for-kids').checked,
    embeddable: $('yt-embeddable').checked,
    commentEnabled: $('yt-comment-enabled').checked,
    when: $('yt-when').value === 'now' || $('yt-when').value === 'preset' ? $('yt-when').value : 'now',
    presetId: $('yt-preset-select').value,
    remember: $('yt-remember-settings').checked,
  };
}

function applyRememberedSettings() {
  const s = loadSettings();
  if (s.remember === false) {
    $('yt-remember-settings').checked = false;
    return;
  }
  $('yt-remember-settings').checked = s.remember !== false;
  setSelectValue('yt-privacy', s.privacy);
  setSelectValue('yt-category', s.category);
  setSelectValue('yt-license', s.license);
  setSelectValue('yt-lang', s.lang);
  setSelectValue('yt-lang-title', s.langTitle);
  setCheck('yt-made-for-kids', s.madeForKids);
  setCheck('yt-embeddable', s.embeddable);
  setCheck('yt-comment-enabled', s.commentEnabled);
  if (s.when === 'preset') {
    renderPresetSelect();
    if (s.presetId && presets.some(p => p.id === s.presetId)) {
      $('yt-when').value = 'preset';
      $('yt-preset-select').value = s.presetId;
    }
  } else if (s.when === 'now') {
    $('yt-when').value = 'now';
  }
  updateScheduleUI();
  updateSummary();
}

// saving while the form is still open keeps the state of the checkboxes for next time
function persistSettingsOnChange() {
  if (!$('yt-remember-settings') || !$('yt-remember-settings').checked) return;
  saveSettings();
}

function cancelUpload() {
  if (!uploading) return;
  uploadCancelled = true;
  if (uploadAbort) uploadAbort.abort();
  $('yt-status').textContent = 'Cancelling...';
  $('yt-upload-cancel').disabled = true;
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
  uploadCancelled = false;
  lastUploadDone = false;
  uploadAbort = new AbortController();
  const signal = uploadAbort.signal;
  const btn = $('yt-upload');
  btn.disabled = true;
  $('yt-progress').hidden = false;
  $('yt-upload-cancel').hidden = false;
  $('yt-upload-cancel').disabled = false;
  $('yt-bar').style.width = '0%';
  $('yt-status').textContent = 'Starting...';
  updateSteps();

  try {
    // stream the Drive file through this page so download progress and cancel work
    $('yt-status').textContent = 'Connecting to Drive...';
    const dlStart = Date.now();
    const blob = await downloadDriveBlob(pickedFile.id, (got, total) => {
      if (uploadCancelled) return;
      const elapsed = Math.max(0.5, (Date.now() - dlStart) / 1000);
      const speed = fmtSpeed(got / elapsed);
      if (total) {
        const p = Math.min(1, got / total);
        $('yt-bar').style.width = Math.round(p * 100) + '%';
        const eta = fmtEta((total - got) / (got / elapsed));
        $('yt-status').textContent = 'Downloading from Drive... ' + Math.round(p * 100) + '%' + (speed ? ' · ' + speed : '') + (eta ? ' · ' + eta + ' left' : '');
      } else {
        $('yt-status').textContent = 'Downloading from Drive... ' + fmtSize(got) + (speed ? ' · ' + speed : '');
      }
    }, signal);

    $('yt-status').textContent = 'Starting YouTube upload session...';
    commitTagInput();
    if (tagList.length > 60) return showUploadError('Too many tags. Use at most 60.');
    if (tagCharsTotal() > TAG_MAX_CHARS) return showUploadError('Tags are too long. YouTube allows ' + TAG_MAX_CHARS + ' characters in total, including commas.');
    const tags = tagList.slice();
    const status = {
      // YouTube requires a scheduled video to be uploaded as private with publishAt set
      privacyStatus: scheduledAt ? 'private' : $('yt-privacy').value,
      selfDeclaredMadeForKids: $('yt-made-for-kids').checked,
    };
    if (scheduledAt) status.publishAt = scheduledAt.toISOString();
    const meta = {
      snippet: {
        title: $('yt-title').value || pickedFile.name,
        description: $('yt-desc').value,
        categoryId: $('yt-category').value,
        tags,
      },
      status,
    };
    const license = $('yt-license').value;
    if (license !== 'youtube') meta.snippet.license = license;
    // language hints: the title/description language is always sent when set; the spoken audio one only alongside it
    const titleLang = $('yt-lang-title').value;
    const videoLang = $('yt-lang').value;
    if (titleLang) meta.snippet.defaultLanguage = titleLang;
    if (titleLang && videoLang) meta.snippet.defaultAudioLanguage = videoLang;
    const session = await startResumable(meta, blob.size);

    $('yt-bar').style.width = '0%';
    $('yt-status').textContent = scheduledAt
      ? 'Uploading to YouTube (scheduled for ' + fmtDateTime(scheduledAt) + ')...'
      : 'Uploading to YouTube...';
    const upStart = Date.now();
    const video = await uploadFile(blob, session, p => {
      if (uploadCancelled) return;
      const elapsed = Math.max(0.5, (Date.now() - upStart) / 1000);
      const sent = p * blob.size;
      const speed = fmtSpeed(sent / elapsed);
      const eta = p > 0 ? fmtEta((blob.size - sent) / (sent / elapsed)) : '';
      $('yt-bar').style.width = Math.round(p * 100) + '%';
      $('yt-status').textContent = (scheduledAt ? 'Uploading scheduled video' : 'Uploading to YouTube') + '... ' + Math.round(p * 100) + '%' + (speed ? ' · ' + speed : '') + (eta && p < 1 ? ' · ' + eta + ' left' : '');
    }, signal);

    // record it so this drive file can never be uploaded twice from this browser
    const store = loadStore();
    const rec = { videoId: video.id, title: meta.snippet.title, at: new Date().toISOString() };
    const publishAt = (video.status && video.status.publishAt) || (scheduledAt ? scheduledAt.toISOString() : null);
    if (publishAt) rec.scheduledAt = publishAt;
    store[pickedFile.id] = rec;
    saveStore(store);
    saveSettings();

    lastUploadDone = true;
    $('yt-bar').style.width = '100%';
    $('yt-progress').hidden = true;
    $('yt-watch').href = 'https://youtu.be/' + video.id;
    $('yt-done-text').textContent = rec.scheduledAt ? 'Uploaded and scheduled for ' + fmtDateTime(rec.scheduledAt) + '.' : 'Uploaded to YouTube.';
    $('yt-form').hidden = true;
    $('yt-done').hidden = false;
    $('yt-next-hint').hidden = true;

    // set comments/embedding after upload (best effort: does not undo a successful upload)
    try { await applyExtraSettings(video.id, meta); } catch (_) {}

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
    if (uploadCancelled || (err && err.name === 'AbortError')) {
      $('yt-bar').style.width = '0%';
      $('yt-status').textContent = 'Upload cancelled. The video was not published.';
    } else {
      showUploadError(err.message);
      $('yt-status').textContent = 'Upload failed.';
    }
  } finally {
    uploading = false;
    uploadCancelled = false;
    uploadAbort = null;
    btn.disabled = false;
    $('yt-upload-cancel').hidden = true;
    updateSteps();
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
  // the visibility select now always stays visible; only the schedule inputs toggle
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
  if (field && !field.hidden) {
    const el = $('yt-slot-preview');
    if (!presets.length) {
      el.textContent = 'No presets yet. Create one below.';
    } else {
      const preset = presets.find(p => p.id === $('yt-preset-select').value);
      if (!preset) {
        el.textContent = 'Pick a preset to see its next free slot.';
      } else {
        const slot = findNextSlot(preset);
        el.textContent = slot
          ? 'Next free slot: ' + fmtDateTime(slot) + '. It is assigned when you upload, and slots already in use are skipped.'
          : 'No free slot found in the next year for this preset.';
      }
    }
  }
  updateSummary();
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

  // the soonest scheduled upload gets a banner at the top of the tracker
  const nu = $('yt-nextup');
  if (nu) {
    const next = entries
      .map(v => ({ v, t: v.scheduledAt ? Date.parse(v.scheduledAt) : NaN }))
      .filter(x => !isNaN(x.t) && x.t > now)
      .sort((a, b) => a.t - b.t)[0];
    nu.innerHTML = '';
    if (next) {
      const label = document.createElement('span');
      label.className = 'yt__nextup-label';
      label.textContent = 'Next up';
      const name = document.createElement('b');
      name.textContent = next.v.title || 'Untitled';
      const when = document.createElement('span');
      when.className = 'yt__nextup-when';
      when.textContent = fmtDateTime(next.t) + ' · ' + fmtIn(next.t - now);
      nu.appendChild(label);
      nu.appendChild(name);
      nu.appendChild(when);
      nu.hidden = false;
    } else {
      nu.hidden = true;
    }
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
      ? 'Publishes ' + fmtDateTime(scheduledMs) + ' · ' + fmtIn(scheduledMs - now)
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
    lastUploadDone = false;
    clearLastFile();
    updateSteps();
  });
  $('yt-when').addEventListener('change', updateScheduleUI);
  $('yt-privacy').addEventListener('change', () => { updateSummary(); persistSettingsOnChange(); });
  ['yt-category', 'yt-license', 'yt-lang', 'yt-lang-title'].forEach(id => {
    $(id).addEventListener('change', persistSettingsOnChange);
  });
  ['yt-made-for-kids', 'yt-embeddable', 'yt-comment-enabled'].forEach(id => {
    $(id).addEventListener('change', persistSettingsOnChange);
  });
  $('yt-when-at').addEventListener('input', updateSummary);
  $('yt-preset-select').addEventListener('change', updateSlotPreview);
  $('yt-preset-form').addEventListener('submit', savePresetFromForm);
  $('yt-track-refresh').addEventListener('click', checkTracker);
  $('yt-search').addEventListener('input', applySearch);
  $('yt-recipe-help-btn').addEventListener('click', () => toggleRecipeHelp());
  $('yt-sidecar-undo').addEventListener('click', () => {
    restoreForm(sidecarSnapshot);
    sidecarSnapshot = null;
    hideSidecarBanner();
  });
  $('yt-sidecar-dismiss').addEventListener('click', () => {
    sidecarSnapshot = null;
    hideSidecarBanner();
  });
  $('yt-refresh-folder').addEventListener('click', refreshFolderList);
  $('yt-upload-cancel').addEventListener('click', cancelUpload);
  $('yt-next').addEventListener('click', pickNextAvailable);
  $('yt-next-folder').addEventListener('click', () => {
    $('yt-form-panel').hidden = true;
    pickedFile = null;
    lastUploadDone = false;
    clearLastFile();
    updateSteps();
    openFolderPicker();
  });
  $('yt-form').addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (!$('yt-upload').disabled) $('yt-form').requestSubmit();
    }
  });

  wireTagInput();
  renderPresetDays();
  renderPresets();
  renderPresetSelect();
  applyRememberedSettings();
  $('yt-remember-settings').addEventListener('change', e => {
    if (e.target.checked) saveSettings();
    else { try { localStorage.removeItem(SETTINGS_KEY); } catch {} }
  });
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
