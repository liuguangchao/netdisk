'use strict';
const $ = id => document.getElementById(id);
let token = localStorage.getItem('nd_token') || '';
let me = null;
let settings = null;
let groups = [];
let state = { space: 'public', groupId: '', path: [], admin: null, ownerId: '' };
let viewContext = ''; // 顶部用户下拉所属视图：'space'（个人空间）| 'trash'（个人垃圾站）| ''（不显示）
let selected = new Set();
let allUsers = []; // 管理员可见的用户列表，供"查看他人空间/垃圾站"下拉使用

// 记住当前视图：刷新后恢复到离开时的界面（文件空间/垃圾站/管理面板）
const VIEW_KEY = 'nd_view';
function saveView(v) { try { localStorage.setItem(VIEW_KEY, JSON.stringify(v)); } catch {} }
function loadView() { try { return JSON.parse(localStorage.getItem(VIEW_KEY) || 'null'); } catch { return null; } }
// 浏览器历史：每次进入目录/切换视图记一条，回退逐层恢复
let suppressHistory = false;
function pushHistory(v) {
  if (suppressHistory) return;
  try { history.pushState(Object.assign({ nd: 1 }, v), ''); } catch {}
}

function isImage(name) { return ['jpg','jpeg','png','gif','webp','bmp','svg'].includes((name.split('.').pop() || '').toLowerCase()); }
// 列表缩略图只给小图加载：预览接口返回的是原图，大图（如 33MB 的海报.jpg）直接塞进
// <img> 会让浏览器同时下载并解码几十张原图，页面卡死。超过阈值的改用图标，点开才看原图。
const THUMB_MAX_BYTES = 2 * 1024 * 1024;   // 2MB
function thumbHtml(name, size, url) {
  if (isImage(name) && size <= THUMB_MAX_BYTES) {
    return '<img class="thumb" src="' + url + '" alt="" loading="lazy" decoding="async">';
  }
  return '<span class="fico">' + (isImage(name) ? '🖼️' : fileIcon(name)) + '</span>';
}
function isPreviewable(name) {
  return ['jpg','jpeg','png','gif','webp','bmp','svg','mp4','webm','ogg','mov','mkv','mp3','wav','flac','aac','m4a',
    'pdf','txt','md','csv','json','xml','log','ini','yaml','yml','html','htm',
    'doc','docx','xls','xlsx','ppt','pptx'].includes((name.split('.').pop() || '').toLowerCase());
}
function addOwnerParam(u) {
  if (state.space === 'personal' && state.ownerId) u.set('ownerId', state.ownerId);
  return u;
}
function previewUrl(p) {
  const u = new URLSearchParams();
  u.set('space', state.space);
  if (state.groupId) u.set('groupId', state.groupId);
  u.set('path', p);
  u.set('token', token);
  addOwnerParam(u);
  return '/api/preview?' + u.toString();
}
function downloadUrl(p) {
  const u = new URLSearchParams();
  u.set('space', state.space);
  if (state.groupId) u.set('groupId', state.groupId);
  u.set('path', p);
  u.set('token', token);
  addOwnerParam(u);
  return '/api/download?' + u.toString();
}

function fmtSize(n) {
  if (n === undefined || n === null) return '-';
  if (n < 1024) return n + ' B';
  const u = ['KB', 'MB', 'GB', 'TB'];
  let i = -1, v = n;
  do { v /= 1024; i++; } while (v >= 1024 && i < u.length - 1);
  return v.toFixed(v >= 10 ? 0 : 1) + ' ' + u[i];
}
function fmtTime(ms) {
  if (!ms) return '-';
  const d = new Date(ms);
  const p = x => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
let toastTimer;
function toast(msg, err, sticky) {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast' + (err ? ' err' : '');
  clearTimeout(toastTimer);
  if (!sticky) toastTimer = setTimeout(() => t.classList.add('hidden'), 2600);
}
// 管理员查看他人个人空间时，文件类接口需带上 ownerId（后端据此代理到目标用户空间）。
// 用白名单限定，避免影响管理接口。
const OWNER_AWARE_APIS = ['/api/files', '/api/upload', '/api/download', '/api/mkdir', '/api/delete',
  '/api/rename', '/api/batchDelete', '/api/batchMove', '/api/batchCopy', '/api/batchDownload',
  '/api/folders', '/api/preview', '/api/trash'];
function withOwnerId(url, opts) {
  if (!state.ownerId) return;
  if (!OWNER_AWARE_APIS.some(x => url.indexOf(x) === 0)) return;
  if (opts.body instanceof FormData) {
    opts.body.append('ownerId', state.ownerId);
  } else if (opts.body) {
    if (typeof opts.body === 'string') {
      try { const o = JSON.parse(opts.body); o.ownerId = state.ownerId; opts.body = JSON.stringify(o); } catch {}
    } else {
      opts.body.ownerId = state.ownerId;
    }
  } else {
    // GET 请求：把 ownerId 追加到 query
    url = url + (url.indexOf('?') >= 0 ? '&' : '?') + 'ownerId=' + encodeURIComponent(state.ownerId);
  }
  return url;
}
async function api(url, opts = {}) {
  opts.headers = Object.assign({}, opts.headers, { 'X-Token': token });
  const newUrl = withOwnerId(url, opts);
  if (newUrl) url = newUrl;
  if (opts.body && !(opts.body instanceof FormData)) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  const res = await fetch(url, opts);
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json() : await res.blob();
  if (!res.ok) {
    if (res.status === 401) { logoutLocal(); throw new Error('登录已过期'); }
    throw new Error((data && data.error) || '请求失败');
  }
  return data;
}

// 带上传进度的请求（fetch 无法监听上传进度，改用 XMLHttpRequest）
// onProgress(0~1) 回调；返回 Promise，resolve 解析后的 JSON
function apiUpload(fd, url, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url || '/api/upload');
    xhr.setRequestHeader('X-Token', token);
    xhr.upload.onprogress = e => {
      if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total, e.loaded, e.total);
    };
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else if (xhr.status === 401) { logoutLocal(); reject(new Error('登录已过期')); }
      else reject(new Error(data.error || '上传失败（HTTP ' + xhr.status + '）'));
    };
    xhr.onerror = () => reject(new Error('网络错误，上传中断'));
    xhr.onabort = () => reject(new Error('上传已取消'));
    xhr.send(fd);
  });
}

function logoutLocal() {
  token = ''; localStorage.removeItem('nd_token'); localStorage.removeItem(VIEW_KEY);
  $('appView').classList.add('hidden');
  $('loginView').classList.remove('hidden');
}

// ---------- Login ----------
$('loginForm').addEventListener('submit', async e => {
  e.preventDefault();
  $('loginError').textContent = '';
  try {
    const res = await fetch('/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: $('loginUser').value, password: $('loginPass').value })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '登录失败');
    token = data.token;
    localStorage.setItem('nd_token', token);
    me = data.user;
    settings = data.settings;
    enterApp();
  } catch (err) { $('loginError').textContent = err.message; }
});

async function enterApp() {
  $('loginView').classList.add('hidden');
  $('appView').classList.remove('hidden');
  try {
    const info = await api('/api/me');
    me = info.user; settings = info.settings;
    const sp = await api('/api/spaces');
    groups = sp.groups;
    renderSidebar();
    applySettings();
    // 恢复刷新前的视图；校验有效性，失效则回退个人空间
    const v = loadView();
    // 用初始视图替换当前历史条目，作为回退栈的基线（不额外压栈）
    history.replaceState({ nd: 1, view: 'files', space: 'personal', groupId: '', path: [], ownerId: '' }, '');
    await applyView(v);
  } catch (err) { toast(err.message, true); }
}

// 按视图快照恢复界面；navigate/openTrash/openAdmin 内部会 push 历史，
// 恢复（刷新或回退）时用 suppressHistory 抑制，避免污染回退栈。
async function applyView(v) {
  const isAdmin = me && me.role === 'admin';
  suppressHistory = true;
  try {
    if (!v) { await navigate('personal', ''); return; }
    if (v.view === 'admin') {
      if (isAdmin) await openAdmin(v.which || 'users');
      else await navigate('personal', '');
    } else if (v.view === 'trash') {
      if (v.mode === 'admin' && !isAdmin) await navigate('personal', '');
      else { state.ownerId = v.ownerId || ''; await openTrash(v.mode || 'personal', true); }
    } else {
      const space = v.space || 'personal';
      const gid = v.groupId || '';
      if (space === 'group' && !groups.some(g => g.id === gid)) await navigate('personal', '');
      else await navigate(space, gid, Array.isArray(v.path) ? v.path : [], v.ownerId || '');
    }
  } finally { suppressHistory = false; }
}

function applySettings() {
  if (settings && settings.siteName) {
    $('brandName').textContent = settings.siteName;
    $('loginTitle').textContent = settings.siteName;
    document.title = settings.siteName;
  }
  $('userName').textContent = me.username;
  $('userBadge').textContent = me.role === 'admin' ? '管理员' : '用户';
  const isAdmin = me.role === 'admin';
  document.querySelectorAll('[data-admin]').forEach(el => el.classList.toggle('hidden', !isAdmin));
}

function renderSidebar() {
  const box = $('groupNav');
  box.innerHTML = '';
  groups.forEach(g => {
    const a = document.createElement('a');
    a.className = 'nav-item';
    a.dataset.space = 'group';
    a.dataset.groupId = g.id;
    a.innerHTML = '<span class="ico">🗃️</span>' + escapeHtml(g.name);
    box.appendChild(a);
  });
  $('groupLabel').classList.toggle('hidden', groups.length === 0);
  bindNav();
}
function bindNav() {
  document.querySelectorAll('.nav-item[data-space]').forEach(el => {
    el.onclick = () => {
      const gid = el.dataset.groupId || '';
      navigate(el.dataset.space, gid);
    };
  });
  document.querySelectorAll('.nav-item[data-trash]').forEach(el => {
    el.onclick = () => openTrash('personal');
  });
  document.querySelectorAll('.nav-item[data-admin]').forEach(el => {
    el.onclick = () => openAdmin(el.dataset.admin);
  });
  document.querySelectorAll('.nav-item[data-account]').forEach(el => {
    el.onclick = () => openAdmin(el.dataset.account);
  });
  const vsel = $('viewUserSelect');
  if (vsel && !vsel._bound) {
    vsel._bound = true;
    vsel.onchange = () => {
      // 选自己 → ownerId 置空（走本人）；选他人 → 传其 id
      const oid = (vsel.value && vsel.value !== me.id) ? vsel.value : '';
      state.ownerId = oid;
      // 停留在当前视图：个人空间视图刷新文件，垃圾站视图刷新垃圾站
      if (viewContext === 'trash') openTrash('personal', true);
      else navigate('personal', '', [], oid);
    };
  }
}

function activeNav(space, gid) {
  document.querySelectorAll('.nav-item').forEach(el => el.classList.remove('active'));
  const sel = document.querySelector('.nav-item[data-space="' + space + '"]' + (gid ? '[data-group-id="' + gid + '"]' : ''));
  if (sel) sel.classList.add('active');
}
function activeTrashNav(mode) {
  document.querySelectorAll('.nav-item').forEach(el => el.classList.remove('active'));
  const sel = mode === 'admin'
    ? document.querySelector('.nav-item[data-admin="adminTrash"]')
    : document.querySelector('.nav-item[data-trash="personal"]');
  if (sel) sel.classList.add('active');
}

function spaceTitle(space, gid) {
  if (space === 'public') return '公共空间';
  if (space === 'personal') return '个人空间';
  const g = groups.find(x => x.id === gid);
  return g ? g.name : '群组空间';
}

// 管理员顶部的"查看用户"下拉：个人空间视图切换查看他人空间，个人垃圾站视图切换查看他人垃圾站
async function updateViewUserSelect() {
  const sel = $('viewUserSelect');
  if (!sel) return;
  if (!viewContext || !me || me.role !== 'admin') {
    sel.classList.add('hidden');
    return;
  }
  try {
    if (!allUsers.length) {
      const data = await api('/api/admin/users');
      allUsers = data.users || [];
    }
    const meId = me.id;
    const isTrash = viewContext === 'trash';
    const ownLabel = isTrash ? '我的垃圾站' : '我的个人空间';
    let opts = '<option value="' + escAttr(meId) + '">' + ownLabel + '（' + escapeHtml(me.username) + '）</option>';
    for (const u of allUsers) {
      if (u.id === meId) continue;
      const label = isTrash ? (escapeHtml(u.username) + '的垃圾站') : escapeHtml(u.username);
      opts += '<option value="' + escAttr(u.id) + '">' + label +
        (u.role === 'admin' ? '（管理员）' : '') + '</option>';
    }
    sel.innerHTML = opts;
    sel.value = state.ownerId || meId;
    sel.classList.remove('hidden');
  } catch (e) { sel.classList.add('hidden'); }
}

async function navigate(space, gid, pathArr, ownerId) {
  state.space = space;
  state.groupId = gid || '';
  state.path = pathArr || [];
  // 仅管理员在个人空间可指定 ownerId；离开个人空间自动清空
  state.ownerId = (space === 'personal' && me && me.role === 'admin' && ownerId) ? ownerId : '';
  const snapshot = { view: 'files', space, groupId: state.groupId, path: state.path, ownerId: state.ownerId };
  saveView(snapshot);
  pushHistory(snapshot);
  // 顶部用户下拉：仅管理员在个人空间/个人垃圾站显示
  viewContext = (space === 'personal' && me && me.role === 'admin') ? 'space' : '';
  activeNav(space, state.groupId);
  let title = spaceTitle(space, state.groupId);
  if (space === 'personal' && state.ownerId) {
    const owner = allUsers.find(u => u.id === state.ownerId);
    if (owner) title = owner.username + '的个人空间';
  }
  $('currentTitle').textContent = title;
  await updateViewUserSelect();
  $('adminPanel').classList.add('hidden');
  $('trashPanel').classList.add('hidden');
  $('filePanel').classList.remove('hidden');
  $('newFolderBtn').classList.remove('hidden');
  $('uploadBtn').classList.remove('hidden');
  $('uploadFolderBtn').classList.remove('hidden');
  await loadFiles();
}

function qs(extra) {
  const p = new URLSearchParams();
  p.set('space', state.space);
  if (state.groupId) p.set('groupId', state.groupId);
  p.set('path', state.path.join('/'));
  if (extra) for (const k in extra) p.set(k, extra[k]);
  return p.toString();
}

async function loadFiles() {
  try {
    const data = await api('/api/files?' + qs());
    renderBreadcrumb();
    const quota = data.quota || 0;
    const used = data.used || 0;
    $('quotaBar').textContent = quota
      ? '已用 ' + fmtSize(used) + ' / ' + fmtSize(quota) + '（' + (used / quota * 100).toFixed(1) + '%）'
      : '';
    const list = $('fileList');
    list.innerHTML = '';
    selected.clear();
    updateBatchBar();
    data.items.forEach(it => {
      const row = document.createElement('div');
      row.className = 'file-row';
      row.dataset.path = it.name;
      const p = state.path.concat([it.name]).join('/');
      const isDir = it.type === 'dir';
      const previewable = !isDir && isPreviewable(it.name);
      const ops = [];
      if (previewable) ops.push('<button class="link-btn" data-act="preview" data-path="' + escAttr(p) + '">预览</button>');
      if (!isDir) ops.push('<button class="link-btn" data-act="dl" data-path="' + escAttr(p) + '">下载</button>');
      ops.push('<button class="link-btn" data-act="rename" data-path="' + escAttr(p) + '">重命名</button>');
      if (data.del) ops.push('<button class="link-btn danger" data-act="del" data-path="' + escAttr(p) + '">删除</button>');
      const thumb = isDir
        ? '<span class="fico">📁</span>'
        : thumbHtml(it.name, it.size, previewUrl(p));
      row.innerHTML =
        '<div class="fsel"><input type="checkbox" class="row-check"></div>' +
        '<div class="fname">' + thumb + '<span class="txt">' + escapeHtml(it.name) + '</span></div>' +
        '<div class="fsize">' + fmtSize(it.size) + '</div>' +
        '<div class="ftime">' + fmtTime(it.mtime) + '</div>' +
        '<div class="fops">' + ops.join('') + '</div>';
      const cb = row.querySelector('.row-check');
      cb.onclick = ev => ev.stopPropagation();
      cb.onchange = () => {
        if (cb.checked) selected.add(it.name); else selected.delete(it.name);
        row.classList.toggle('selected', cb.checked);
        updateBatchBar();
      };
      row.querySelector('.fname').onclick = () => {
        if (isDir) navigate(state.space, state.groupId, state.path.concat([it.name]), state.ownerId);
        else if (previewable) openViewer(p);
      };
      row.querySelectorAll('button[data-act]').forEach(b => {
        b.onclick = ev => { ev.stopPropagation(); handleAct(b.dataset.act, b.dataset.path); };
      });
      list.appendChild(row);
    });
    $('emptyHint').classList.toggle('hidden', data.items.length > 0);
  } catch (err) { toast(err.message, true); }
}

function fileIcon(name) {
  const ext = name.split('.').pop().toLowerCase();
  if (['jpg','jpeg','png','gif','webp','bmp'].includes(ext)) return '🖼️';
  if (['mp4','mkv','avi','mov','webm'].includes(ext)) return '🎬';
  if (['mp3','wav','flac','aac'].includes(ext)) return '🎵';
  if (['zip','rar','7z','tar','gz'].includes(ext)) return '🗜️';
  if (['pdf'].includes(ext)) return '📕';
  if (['xls','xlsx','csv'].includes(ext)) return '📊';
  if (['doc','docx','txt','md'].includes(ext)) return '📄';
  return '📎';
}

function renderBreadcrumb() {
  const bc = $('breadcrumb');
  let html = '<a data-idx="-1">' + escapeHtml(spaceTitle(state.space, state.groupId)) + '</a>';
  state.path.forEach((seg, i) => {
    html += ' / <a data-idx="' + i + '">' + escapeHtml(seg) + '</a>';
  });
  bc.innerHTML = html;
  bc.querySelectorAll('a').forEach(a => {
    a.onclick = () => {
      const idx = Number(a.dataset.idx);
      navigate(state.space, state.groupId, idx < 0 ? [] : state.path.slice(0, idx + 1), state.ownerId);
    };
  });
}

async function handleAct(act, p) {
  if (act === 'dl') {
    window.location.href = downloadUrl(p);
  } else if (act === 'preview') {
    openViewer(p);
  } else if (act === 'del') {
    confirmModal('删除', '确定删除「' + p.split('/').pop() + '」？文件会移入「我的垃圾站」，30 天内可在那里恢复。', async () => {
      try { await api('/api/delete', { method: 'POST', body: { space: state.space, groupId: state.groupId, path: p } }); toast('已移入垃圾站'); loadFiles(); }
      catch (e) { toast(e.message, true); }
    });
  } else if (act === 'rename') {
    promptModal('重命名', '输入新名称', p.split('/').pop(), async val => {
      if (!val || /[\\/:*?"<>|]/.test(val)) { toast('名称非法', true); return; }
      const parent = p.split('/').slice(0, -1);
      const newPath = parent.concat([val]).join('/');
      try {
        await api('/api/rename', { method: 'POST', body: { space: state.space, groupId: state.groupId, from: p, to: newPath } });
        hideModal(); toast('已重命名'); loadFiles();
      } catch (e) { toast(e.message, true); }
    });
  }
}

// ---------- Viewer：图片 / 音视频 / PDF / 文档在线预览 ----------
// source 可选：{ url, downloadUrl, name } —— 回收站文件预览时传入，普通文件留空
function openViewer(p, source) {
  const name = source ? source.name : p.split('/').pop();
  const url = source ? source.url : previewUrl(p);
  const dlUrl = source ? source.downloadUrl : downloadUrl(p);
  const ext = (name.split('.').pop() || '').toLowerCase();
  $('viewerTitle').textContent = name;
  const dl = $('viewerDownload');
  dl.href = dlUrl;
  dl.setAttribute('download', name);
  const body = $('viewerBody');
  body.innerHTML = '';
  $('viewer').classList.remove('hidden');

  if (isImage(name)) {
    const img = document.createElement('img');
    img.src = url; img.alt = name;
    body.appendChild(img);
  } else if (/\.(mp4|webm|ogg|mov|mkv)$/i.test(name)) {
    const v = document.createElement('video');
    v.src = url; v.controls = true; v.autoplay = true; v.preload = 'metadata';
    body.appendChild(v);
  } else if (/\.(mp3|wav|flac|aac|m4a)$/i.test(name)) {
    const a = document.createElement('audio');
    a.src = url; a.controls = true; a.autoplay = true;
    body.appendChild(a);
  } else if (ext === 'pdf') {
    const f = document.createElement('iframe');
    f.src = url; f.style.cssText = 'width:100%;height:100%;border:none;background:#fff;';
    body.appendChild(f);
  } else if (ext === 'docx') {
    renderDocx(url, body, dlUrl);
  } else if (['xlsx', 'xls', 'csv'].includes(ext)) {
    renderSheet(url, body, dlUrl, ext);
  } else if (ext === 'pptx') {
    renderPptx(url, body, dlUrl);
  } else if (['doc', 'ppt'].includes(ext)) {
    // 老版二进制 Office 格式前端无法解析，提示下载
    body.innerHTML = '<div class="viewer-tip"><div class="tip-ico">📄</div>' +
      '<div>旧版 Office 格式（' + ext.toUpperCase() + '）浏览器无法直接解析。<br>请点击右上角「下载」后用 Word / PowerPoint 打开。</div></div>';
  } else {
    // txt/md/json/xml/log/csv 等纯文本
    const pre = document.createElement('pre');
    pre.className = 'viewer-text';
    fetch(url).then(r => r.text()).then(t => { pre.textContent = t; }).catch(() => { pre.textContent = '无法加载'; });
    body.appendChild(pre);
  }
}

// Word(.docx) → mammoth 转 HTML
async function renderDocx(url, body, dlUrl) {
  body.innerHTML = '<div class="viewer-tip">正在解析 Word 文档…</div>';
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = await r.arrayBuffer();
    const result = await mammoth.convertToHtml({ arrayBuffer: buf });
    const page = document.createElement('div');
    page.className = 'viewer-doc';
    page.innerHTML = result.value || '<p style="color:#999">（文档无内容）</p>';
    body.innerHTML = '';
    body.appendChild(page);
  } catch (e) { body.innerHTML = '<div class="viewer-tip">Word 解析失败：' + escapeHtml(e.message) + '<br>请下载后打开。</div>'; }
}

// Excel(.xlsx/.xls)/CSV → SheetJS 转表格（多工作表切换）
async function renderSheet(url, body, dlUrl, ext) {
  body.innerHTML = '<div class="viewer-tip">正在解析表格…</div>';
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = await r.arrayBuffer();
    const wb = XLSX.read(buf, { type: 'array' });
    body.innerHTML = '';
    if (wb.SheetNames.length > 1) {
      const tabs = document.createElement('div');
      tabs.className = 'sheet-tabs';
      wb.SheetNames.forEach((sn, i) => {
        const b = document.createElement('button');
        b.className = 'sheet-tab' + (i === 0 ? ' active' : '');
        b.textContent = sn;
        b.onclick = () => {
          tabs.querySelectorAll('.sheet-tab').forEach(x => x.classList.remove('active'));
          b.classList.add('active');
          showSheet(wb.Sheets[sn], bodyWrap);
        };
        tabs.appendChild(b);
      });
      body.appendChild(tabs);
    }
    const bodyWrap = document.createElement('div');
    bodyWrap.className = 'sheet-wrap';
    body.appendChild(bodyWrap);
    showSheet(wb.Sheets[wb.SheetNames[0]], bodyWrap);
  } catch (e) { body.innerHTML = '<div class="viewer-tip">表格解析失败：' + escapeHtml(e.message) + '<br>请下载后打开。</div>'; }
}
function showSheet(ws, wrap) {
  if (!ws) { wrap.innerHTML = '<div class="viewer-tip">空工作表</div>'; return; }
  // sheet_to_html 会转义内容，避免 XSS
  wrap.innerHTML = XLSX.utils.sheet_to_html(ws);
}

// PPT(.pptx) → JSZip 提取每页文字（图片/动画无法还原）
async function renderPptx(url, body, dlUrl) {
  body.innerHTML = '<div class="viewer-tip">正在解析幻灯片…</div>';
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = await r.arrayBuffer();
    const zip = await JSZip.loadAsync(buf);
    const slideNames = Object.keys(zip.files)
      .filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n))
      .sort((a, b) => (parseInt(a.match(/slide(\d+)/)[1]) - parseInt(b.match(/slide(\d+)/)[1])));
    if (!slideNames.length) throw new Error('未找到幻灯片');
    const wrap = document.createElement('div');
    wrap.className = 'ppt-wrap';
    for (let i = 0; i < slideNames.length; i++) {
      const xml = await zip.file(slideNames[i]).async('string');
      const texts = [];
      const re = /<a:t>([\s\S]*?)<\/a:t>/g;
      let m;
      while ((m = re.exec(xml)) !== null) texts.push(decodeHtml(m[1]));
      const slide = document.createElement('div');
      slide.className = 'ppt-slide';
      slide.innerHTML = '<div class="ppt-no">第 ' + (i + 1) + ' 页</div>' +
        (texts.length ? texts.map(t => '<div class="ppt-line">' + escapeHtml(t) + '</div>').join('') : '<div class="ppt-line" style="color:#999">（此页无文字，可能只有图片）</div>');
      wrap.appendChild(slide);
    }
    body.innerHTML = '';
    body.appendChild(wrap);
  } catch (e) { body.innerHTML = '<div class="viewer-tip">PPT 解析失败：' + escapeHtml(e.message) + '<br>请下载后用 PowerPoint 打开。</div>'; }
}

function decodeHtml(s) {
  const el = document.createElement('textarea');
  el.innerHTML = s;
  return el.value;
}

// 从回收站打开预览（复用同一个 viewer，只是 URL 来源不同）
function trashPreview(it) {
  openViewer('', { url: trashPreviewUrl(it.id), downloadUrl: trashDownloadUrl(it.id), name: it.name });
}
function closeViewer() {
  const body = $('viewerBody');
  const media = body.querySelector('video,audio');
  if (media) { try { media.pause(); } catch {} }
  body.innerHTML = '';
  $('viewer').classList.add('hidden');
}
$('viewerClose').onclick = closeViewer;
$('viewer').onclick = e => { if (e.target === $('viewer')) closeViewer(); };
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('viewer').classList.contains('hidden')) closeViewer(); });

// ---------- 批量选择 / 删除 / 移动 ----------
function updateBatchBar() {
  const n = selected.size;
  $('batchCount').textContent = '已选 ' + n + ' 项';
  $('batchBar').classList.toggle('has-selection', n > 0);
  const all = document.querySelectorAll('#fileList .row-check');
  const selAll = $('selectAll');
  selAll.checked = all.length > 0 && n === all.length;
  selAll.indeterminate = n > 0 && n < all.length;
}
$('selectAll').onchange = e => {
  const on = e.target.checked;
  document.querySelectorAll('#fileList .file-row').forEach((row, i) => {
    const name = row.dataset.path;
    const cb = row.querySelector('.row-check');
    cb.checked = on; row.classList.toggle('selected', on);
    if (on) selected.add(name); else selected.delete(name);
  });
  updateBatchBar();
};
$('batchCancelBtn').onclick = () => {
  selected.clear();
  document.querySelectorAll('#fileList .file-row').forEach(row => {
    row.classList.remove('selected'); row.querySelector('.row-check').checked = false;
  });
  updateBatchBar();
};
$('batchDeleteBtn').onclick = () => {
  const n = selected.size;
  if (!n) { toast('请先选择项目', true); return; }
  confirmModal('批量删除', '确定删除选中的 ' + n + ' 项？文件会移入「我的垃圾站」，30 天内可在那里恢复。', async () => {
    try {
      const r = await api('/api/batchDelete', { method: 'POST', body: {
        space: state.space, groupId: state.groupId, paths: Array.from(selected).map(n => state.path.concat([n]).join('/'))
      }});
      toast('已移入垃圾站 ' + r.ok + ' 项' + (r.fail ? '，失败 ' + r.fail + ' 项' : ''));
      selected.clear(); loadFiles();
    } catch (e) { toast(e.message, true); }
  });
};
// 跨空间目标选择弹窗：空间下拉 + 文件夹下拉
async function pickTarget(title) {
  const data = await api('/api/targets');
  const targets = data.targets;
  if (!targets.length) throw new Error('没有可写入的目标空间');
  const spaceOpts = targets.map((t, i) =>
    '<option value="' + i + '" data-space="' + escAttr(t.space) + '" data-gid="' + escAttr(t.groupId) + '">' + escapeHtml(t.label) + '</option>'
  ).join('');
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML =
    '<label>目标空间</label><select id="targetSpace">' + spaceOpts + '</select>' +
    '<label>目标文件夹</label><select id="targetFolder"><option value="">（根目录）</option></select>' +
    '<div style="color:#999;font-size:12px;margin-top:8px">可跨空间操作；同名项目会跳过；目标空间配额不足会被拒绝。</div>';
  async function loadFolderOpts() {
    const sel = $('targetSpace');
    const t = targets[Number(sel.value)];
    try {
      const r = await api('/api/folders?' + new URLSearchParams({ space: t.space, groupId: t.groupId }));
      $('targetFolder').innerHTML = r.folders.map(f =>
        '<option value="' + escAttr(f) + '">' + (f ? escapeHtml(f) : '（根目录）') + '</option>'
      ).join('');
    } catch (e) { $('targetFolder').innerHTML = '<option value="">（根目录）</option>'; }
  }
  $('targetSpace').onchange = loadFolderOpts;
  await loadFolderOpts();
  return new Promise(resolve => {
    let settled = false;
    const done = v => {
      if (settled) return;
      settled = true;
      $('modalCancel').removeEventListener('click', onCancel);
      resolve(v);
    };
    const onCancel = () => done(null);
    showModal(() => {
      const sel = $('targetSpace');
      const t = targets[Number(sel.value)];
      done({ toSpace: t.space, toGroupId: t.groupId, target: $('targetFolder').value });
    });
    $('modalCancel').addEventListener('click', onCancel);
  });
}

async function batchTransfer(action) {
  const n = selected.size;
  if (!n) { toast('请先选择项目', true); return; }
  try {
    const to = await pickTarget((action === 'move' ? '批量移动' : '批量复制') + ' · ' + n + ' 项');
    if (!to) return;
    const label = action === 'move' ? '/api/batchMove' : '/api/batchCopy';
    const res = await api(label, { method: 'POST', body: Object.assign({
      space: state.space, groupId: state.groupId,
      paths: Array.from(selected).map(x => state.path.concat([x]).join('/'))
    }, to) });
    const verb = action === 'move' ? '移动' : '复制';
    toast('已' + verb + ' ' + res.ok + ' 项' + (res.fail ? '，跳过 ' + res.fail + ' 项' : ''));
    if (res.errors && res.errors.length) toast(res.errors[0], true);
    selected.clear(); loadFiles();
  } catch (e) { toast(e.message, true); }
}
$('batchMoveBtn').onclick = () => batchTransfer('move');
$('batchCopyBtn').onclick = () => batchTransfer('copy');

$('batchDownloadBtn').onclick = async () => {
  const n = selected.size;
  if (!n) { toast('请先选择项目', true); return; }
  // 打包大文件夹可能耗时数分钟，用持续提示 + 计时，避免用户以为卡死
  const started = Date.now();
  let tick = setInterval(() => {
    const s = Math.floor((Date.now() - started) / 1000);
    toast('正在打包 ' + n + ' 项，已用 ' + s + ' 秒。文件较大时请耐心等待，请勿关闭页面…', false, true);
  }, 1000);
  toast('正在打包 ' + n + ' 项，请稍候…（大文件可能需要几分钟）', false, true);
  try {
    const res = await fetch('/api/batchDownload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Token': token },
      body: JSON.stringify(Object.assign({
        space: state.space, groupId: state.groupId,
        paths: Array.from(selected).map(x => state.path.concat([x]).join('/'))
      }, state.space === 'personal' && state.ownerId ? { ownerId: state.ownerId } : {}))
    });
    if (!res.ok) {
      let msg = '打包失败';
      try { const d = await res.json(); msg = d.error || msg; } catch {}
      throw new Error(msg);
    }
    toast('打包完成，正在接收文件…', false, true);
    const blob = await res.blob();
    const cd = res.headers.get('Content-Disposition') || '';
    const m = /filename="([^"]+)"/.exec(cd);
    const name = m ? m[1] : 'netdisk.zip';
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30 * 1000);
    toast('下载已开始');
  } catch (e) { toast(e.message, true); }
  finally { clearInterval(tick); }
};

// ---------- Upload ----------
$('uploadBtn').onclick = () => $('fileInput').click();
$('uploadFolderBtn').onclick = () => $('folderInput').click();
// 选择文件：普通文件用 name；webkitdirectory 选中的文件带 webkitRelativePath
$('fileInput').onchange = e => {
  const entries = Array.from(e.target.files).map(f => ({ file: f, relPath: f.webkitRelativePath || f.name }));
  doUpload(entries); e.target.value = '';
};
$('folderInput').onchange = e => {
  const entries = Array.from(e.target.files).map(f => ({ file: f, relPath: f.webkitRelativePath || f.name }));
  doUpload(entries); e.target.value = '';
};
let dragDepth = 0;
document.addEventListener('dragenter', e => { e.preventDefault(); dragDepth++; $('dropzone').classList.add('show'); });
document.addEventListener('dragleave', e => { e.preventDefault(); dragDepth--; if (dragDepth <= 0) { dragDepth = 0; $('dropzone').classList.remove('show'); } });
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', async e => {
  e.preventDefault(); dragDepth = 0; $('dropzone').classList.remove('show');
  if (state.admin) return;
  const dt = e.dataTransfer;
  if (!dt || !dt.items || !dt.items.length) return;
  // 递归读取拖进来的目录树（webkitGetAsEntry 保留目录结构）
  const entries = [];
  const emptyDirs = [];
  const readReader = reader => new Promise(resolve => {
    const batch = [];
    const pump = () => reader.readEntries(items => {
      if (!items.length) return resolve(batch);
      batch.push(...items);
      pump();  // readEntries 每次最多返回 100 条，必须循环读到空
    }, () => resolve(batch));
    pump();
  });
  const walk = async (entry, prefix) => {
    if (entry.isFile) {
      const f = await new Promise((resolve, reject) => entry.file(resolve, reject));
      entries.push({ file: f, relPath: prefix + f.name });
    } else if (entry.isDirectory) {
      const dirRel = prefix + entry.name;
      const children = await readReader(entry.createReader());
      if (!children.length) { emptyDirs.push(dirRel); return; }
      for (const child of children) await walk(child, dirRel + '/');
    }
  };
  try {
    const roots = Array.from(dt.items).map(it => it.webkitGetAsEntry && it.webkitGetAsEntry()).filter(Boolean);
    for (const root of roots) await walk(root, '');
  } catch (err) { toast('读取文件夹失败：' + err.message, true); return; }
  if (!entries.length && !emptyDirs.length) return;
  doUpload(entries, emptyDirs);
});

// entries: [{ file, relPath }]，emptyDirs: ['a/b/空目录', ...]
// 策略：先用 /api/mkdir 逐级把目录树建出来，再按目标目录分组上传文件。
// 这样目录层级完全由 mkdir 保证，不依赖 upload 接口解析相对路径。
async function doUpload(entries, emptyDirs = []) {
  if (!entries.length && !emptyDirs.length) return;
  const basePath = state.path.join('/');
  const meta = { space: state.space, groupId: state.groupId };
  const joinPath = rel => (basePath ? basePath + '/' + rel : rel);

  // 1. 收集所有需要创建的目录（从每个文件的相对路径提取父目录 + 空目录），按层级由浅到深
  const dirSet = new Set();
  entries.forEach(({ relPath }) => {
    const parts = String(relPath || '').split('/');
    parts.pop();
    let acc = '';
    for (const p of parts) {
      if (!p || p === '.' || p === '..') continue;
      acc = acc ? acc + '/' + p : p;
      dirSet.add(acc);
    }
  });
  emptyDirs.forEach(d => String(d || '').split('/').filter(p => p && p !== '.' && p !== '..').forEach((p, i, arr) => {
    dirSet.add(arr.slice(0, i + 1).join('/'));
  }));
  const dirs = Array.from(dirSet).sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));

  toast('正在创建 ' + dirs.length + ' 个文件夹…');
  try {
    for (const d of dirs) {
      const idx = d.lastIndexOf('/');
      const parentRel = idx >= 0 ? d.slice(0, idx) : '';
      const name = idx >= 0 ? d.slice(idx + 1) : d;
      try {
        await api('/api/mkdir', { method: 'POST', body: { space: meta.space, groupId: meta.groupId, path: joinPath(parentRel), name } });
      } catch (e) {
        if (!/已存在/.test(e.message)) throw e;  // 目录已存在是正常的，跳过
      }
    }

    // 2. 逐个文件上传：每个文件一次请求，单个失败不影响其它，最后汇总失败清单。
    //    关键：后端已改流式落盘，逐个传不会撑爆内存；分组批量传会让一组大文件同时进内存。
    const items = entries.map(({ file, relPath }) => {
      const s = String(relPath || file.name);
      const idx = s.lastIndexOf('/');
      return { file, dirRel: idx >= 0 ? s.slice(0, idx) : '', name: idx >= 0 ? s.slice(idx + 1) : s };
    });

    // 进度浮层，按字节聚合整体进度
    const totalBytes = items.reduce((s, x) => s + (x.file.size || 0), 0);
    const overlay = $('uploadOverlay');
    const fill = $('uploadBarFill');
    const pct = $('uploadPct');
    const title = $('uploadTitle');
    title.textContent = '正在上传 ' + items.length + ' 个文件（' + fmtSize(totalBytes) + '）';
    fill.style.width = '0%'; pct.textContent = '0%';
    overlay.classList.remove('hidden');

    let done = 0;
    const failed = [];
    // 并发 5 个上传：每个文件一个进度槽位，总进度 = 各槽位之和 / 总字节
    const CONCURRENCY = 5;
    const progress = new Array(items.length).fill(0);
    const updateProgress = () => {
      const uploaded = progress.reduce((s, x) => s + x, 0);
      const ratio = totalBytes ? uploaded / totalBytes : 1;
      fill.style.width = (ratio * 100).toFixed(1) + '%';
      pct.textContent = Math.round(ratio * 100) + '%  ·  ' + fmtSize(uploaded) + ' / ' + fmtSize(totalBytes);
    };
    let cursor = 0;
    const worker = async () => {
      while (cursor < items.length) {
        const i = cursor++;
        const { file, dirRel, name } = items[i];
        const fd = new FormData();
        fd.append('space', meta.space);
        fd.append('groupId', meta.groupId);
        fd.append('path', joinPath(dirRel));
        fd.append('files', file, name);
        const sz = file.size || 0;
        try {
          await apiUpload(fd, '/api/upload', (ratio) => { progress[i] = ratio * sz; updateProgress(); });
          progress[i] = sz;
          done++;
        } catch (e) {
          failed.push(name + '（' + e.message + '）');
          progress[i] = sz;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, () => worker()));
    fill.style.width = '100%'; pct.textContent = '100%';
    overlay.classList.add('hidden');
    let msg = '上传完成 ' + done + ' 个文件' + (dirs.length ? '、' + dirs.length + ' 个文件夹' : '');
    if (failed.length) {
      msg += '；失败 ' + failed.length + ' 个：' + failed.slice(0, 5).join('；') + (failed.length > 5 ? ' 等' : '');
      toast(msg, true);
    } else {
      toast(msg);
    }
    loadFiles();
  } catch (e) {
    $('uploadOverlay').classList.add('hidden');
    toast(e.message, true);
  }
}

$('newFolderBtn').onclick = () => {
  promptModal('新建文件夹', '输入文件夹名称', '', async val => {
    try {
      await api('/api/mkdir', { method: 'POST', body: { space: state.space, groupId: state.groupId, path: state.path.join('/'), name: val } });
      toast('已创建'); loadFiles();
    } catch (e) { toast(e.message, true); }
  });
};

// ---------- 回收站 ----------
let trashMode = 'personal';       // 'personal' | 'admin'
let trashSelected = new Set();
let trashCfg = { personalTtlDays: 30, adminTtlDays: 30, manualToAdminDays: 7 };

function trashApi(path) { return trashMode === 'admin' ? '/api/admin/trash' + path : '/api/trash' + path; }
function trashSourceLabel(it) {
  const sp = it.fromSpace === 'public' ? '公共空间' : it.fromSpace === 'personal' ? '个人空间' : '群组空间';
  const label = it.fromSpace === 'group' && it.fromGroupName ? (sp + '：' + it.fromGroupName) : sp;
  // 原位置只显示所在目录；根目录删除的不重复显示文件名
  const p = it.fromPath || '';
  const idx = p.lastIndexOf('/');
  const dir = idx >= 0 ? p.slice(0, idx) : '';
  return label + (dir ? ' / ' + dir : ' / 根目录');
}
function trashUrl(extra) {
  const u = new URLSearchParams({ area: trashMode, id: extra.id, token: token });
  // 管理员查看他人个人垃圾站时，下载/预览需带 ownerId（管理员回收站不带）
  if (trashMode === 'personal' && state.ownerId) u.set('ownerId', state.ownerId);
  return '/api/trash/' + extra.kind + '?' + u.toString();
}
function trashDownloadUrl(id) { return trashUrl({ kind: 'download', id }); }
function trashPreviewUrl(id) { return trashUrl({ kind: 'preview', id }); }

async function openTrash(mode, keepOwner) {
  trashMode = mode;
  state.admin = null;
  trashSelected.clear();
  // 管理员在个人垃圾站可切换查看他人垃圾站；从左侧导航进入时重置为"我的"
  if (me && me.role === 'admin') {
    viewContext = mode === 'personal' ? 'trash' : '';
    if (!keepOwner && mode === 'personal') state.ownerId = '';
  } else {
    viewContext = '';
    state.ownerId = '';
  }
  const snapshot = { view: 'trash', mode, ownerId: state.ownerId };
  saveView(snapshot);
  pushHistory(snapshot);
  activeTrashNav(mode);
  await updateViewUserSelect();
  let trashTitle = mode === 'admin' ? '管理员回收站' : '我的垃圾站';
  if (mode === 'personal' && state.ownerId) {
    const owner = allUsers.find(u => u.id === state.ownerId);
    if (owner) trashTitle = owner.username + '的垃圾站';
  }
  $('currentTitle').textContent = trashTitle;
  $('filePanel').classList.add('hidden');
  $('adminPanel').classList.add('hidden');
  $('trashPanel').classList.remove('hidden');
  $('dropzone').classList.remove('show');
  $('newFolderBtn').classList.add('hidden');
  $('uploadBtn').classList.add('hidden');
  $('uploadFolderBtn').classList.add('hidden');
  $('trashNotice').innerHTML = mode === 'admin'
    ? '这里是<b>全站二次回收站</b>：用户 7 天内从个人垃圾站永久删除的文件会转入这里，只有管理员能看到。<b>不占用任何个人空间配额</b>，仅受磁盘容量限制；' + trashCfg.adminTtlDays + ' 天内未恢复将自动永久删除。'
    : '删除的文件先进入这里，<b>与个人空间共用同一配额</b>；' + trashCfg.personalTtlDays + ' 天未恢复将自动永久删除。入站 ' + trashCfg.manualToAdminDays + ' 天内执行"永久删除"的文件会转入管理员回收站（管理员可恢复）。';
  await loadTrash();
}

async function loadTrash() {
  try {
    const data = await api(trashApi(''));
    if (data.config) trashCfg = data.config;
    if (trashMode === 'personal') {
      const avail = Math.max(0, (data.quota || 0) - (data.personalUsed || 0));
      $('trashQuota').textContent = '垃圾站占用 ' + fmtSize(data.used) + '（与个人空间共用配额）' +
        ' · 个人已用 ' + fmtSize(data.personalUsed || 0) + ' / 配额 ' + fmtSize(data.quota) + ' · 可用 ' + fmtSize(avail);
    } else {
      $('trashQuota').textContent = '管理员回收站共 ' + fmtSize(data.used) + '（不占配额，仅受磁盘限制）';
    }
    const list = $('trashList');
    list.innerHTML = '';
    trashSelected.clear();
    updateTrashBar();
    data.items.forEach(it => {
      const row = document.createElement('div');
      row.className = 'trash-row';
      row.dataset.id = it.id;
      const previewable = it.kind === 'file' && isPreviewable(it.name);
      const ops = [];
      if (previewable) ops.push('<button class="link-btn" data-act="preview" data-id="' + escAttr(it.id) + '">预览</button>');
      if (it.kind === 'file') ops.push('<a class="link-btn" href="' + trashDownloadUrl(it.id) + '">下载</a>');
      ops.push('<button class="link-btn" data-act="restore" data-id="' + escAttr(it.id) + '">恢复</button>');
      ops.push('<button class="link-btn danger" data-act="purge" data-id="' + escAttr(it.id) + '">永久删除</button>');
      const thumb = it.kind === 'dir'
        ? '<span class="fico">📁</span>'
        : thumbHtml(it.name, it.size, trashPreviewUrl(it.id));
      row.innerHTML =
        '<div class="fsel"><input type="checkbox" class="row-check"></div>' +
        '<div class="fname">' + thumb + '<span class="txt">' + escapeHtml(it.name) + '</span></div>' +
        '<div class="trash-from" title="' + escAttr(trashSourceLabel(it)) + '">' + escapeHtml(trashSourceLabel(it)) + '</div>' +
        '<div class="fsize">' + fmtSize(it.size) + '</div>' +
        '<div class="trash-time">' + fmtTime(trashMode === 'admin' ? (it.adminAt || it.deletedAt) : it.deletedAt) +
          '<span class="left">' + (it.daysLeft > 0 ? '剩 ' + it.daysLeft + ' 天' : '即将清理') + (trashMode === 'personal' && it.daysLeft <= trashCfg.manualToAdminDays ? ' · 永久删除将转管理员站' : '') + '</span></div>' +
        '<div class="fops">' + ops.join('') + '</div>';
      const cb = row.querySelector('.row-check');
      cb.onclick = ev => ev.stopPropagation();
      cb.onchange = () => {
        if (cb.checked) trashSelected.add(it.id); else trashSelected.delete(it.id);
        row.classList.toggle('selected', cb.checked);
        updateTrashBar();
      };
      row.querySelectorAll('button[data-act]').forEach(b => {
        b.onclick = ev => {
          ev.stopPropagation();
          const act = b.dataset.act;
          if (act === 'preview') trashPreview(it);
          else if (act === 'restore') trashBatch('restore', [b.dataset.id]);
          else trashBatch('delete', [b.dataset.id]);
        };
      });
      if (previewable) row.querySelector('.fname').onclick = ev => { ev.stopPropagation(); trashPreview(it); };
      list.appendChild(row);
    });
    $('trashEmptyHint').classList.toggle('hidden', data.items.length > 0);
  } catch (err) { toast(err.message, true); }
}

function updateTrashBar() {
  const n = trashSelected.size;
  $('trashCount').textContent = '已选 ' + n + ' 项';
  $('trashBatchBar').classList.toggle('has-selection', n > 0);
  const all = document.querySelectorAll('#trashList .row-check');
  const selAll = $('trashSelectAll');
  selAll.checked = all.length > 0 && n === all.length;
  selAll.indeterminate = n > 0 && n < all.length;
}
$('trashSelectAll').onchange = e => {
  const on = e.target.checked;
  document.querySelectorAll('#trashList .trash-row').forEach(row => {
    const cb = row.querySelector('.row-check');
    cb.checked = on; row.classList.toggle('selected', on);
    if (on) trashSelected.add(row.dataset.id); else trashSelected.delete(row.dataset.id);
  });
  updateTrashBar();
};
$('trashCancelBtn').onclick = () => {
  trashSelected.clear();
  document.querySelectorAll('#trashList .trash-row').forEach(row => {
    row.classList.remove('selected'); row.querySelector('.row-check').checked = false;
  });
  updateTrashBar();
};

async function trashBatch(action, ids) {
  const list = ids || Array.from(trashSelected);
  if (!list.length) { toast('请先选择项目', true); return; }
  if (action === 'delete') {
    confirmModal('永久删除', '确定永久删除选中的 ' + list.length + ' 项？此操作不可恢复' + (trashMode === 'personal' ? '（7 天内删除的会先转入管理员回收站）' : '') + '。', async () => doTrashBatch(action, list));
  } else {
    doTrashBatch(action, list);
  }
}
async function doTrashBatch(action, list) {
  try {
    const r = await api(trashApi('/' + action), { method: 'POST', body: { ids: list } });
    if (r.errors && r.errors.length) toast(r.errors[0], true);
    else toast(action === 'restore' ? '已恢复 ' + r.ok + ' 项' : '已删除 ' + r.ok + ' 项');
    await loadTrash();
  } catch (e) { toast(e.message, true); }
}
$('trashRestoreBtn').onclick = () => trashBatch('restore');
$('trashPurgeBtn').onclick = () => trashBatch('delete');
$('trashEmptyBtn').onclick = () => {
  confirmModal('清空垃圾站', '确定清空' + (trashMode === 'admin' ? '管理员回收站' : '我的垃圾站') + '的全部内容？此操作不可恢复' + (trashMode === 'personal' ? '（7 天内的会转入管理员回收站）' : '') + '。', async () => {
    try {
      const r = await api(trashApi('/empty'), { method: 'POST', body: {} });
      toast('已清空 ' + r.ok + ' 项'); await loadTrash();
    } catch (e) { toast(e.message, true); }
  });
};

// ---------- Admin ----------
function adminHead(title) { return '<div class="admin-card"><h2>' + title + '</h2>'; }
async function openAdmin(which) {
  if (which === 'adminTrash') return openTrash('admin');
  state.admin = which;
  const snapshot = { view: 'admin', which };
  saveView(snapshot);
  pushHistory(snapshot);
  document.querySelectorAll('.nav-item').forEach(el => el.classList.remove('active'));
  const navEl = document.querySelector('.nav-item[data-admin="' + which + '"]') ||
                document.querySelector('.nav-item[data-account="' + which + '"]');
  if (navEl) navEl.classList.add('active');
  $('filePanel').classList.add('hidden');
  $('trashPanel').classList.add('hidden');
  $('dropzone').classList.remove('show');
  $('newFolderBtn').classList.add('hidden');
  $('uploadBtn').classList.add('hidden');
  $('uploadFolderBtn').classList.add('hidden');
  const ap = $('adminPanel');
  ap.classList.remove('hidden');
  ap.innerHTML = '<div class="admin-card">加载中…</div>';
  try {
    if (which === 'users') await renderUsers(ap);
    else if (which === 'groups') await renderGroups(ap);
    else if (which === 'settings') await renderSettings(ap);
    else if (which === 'password') renderPassword(ap);
  } catch (e) { ap.innerHTML = '<div class="admin-card">' + escapeHtml(e.message) + '</div>'; }
}

async function renderUsers(ap) {
  const data = await api('/api/admin/users');
  const gopts = data.groups.map(g => '<option value="' + g.id + '">' + escapeHtml(g.name) + '</option>').join('');
  let h = adminHead('用户管理') +
    '<table class="grid"><thead><tr><th>用户名</th><th>角色</th><th>所属组</th><th>个人空间</th><th>状态</th><th>操作</th></tr></thead><tbody>';
  data.users.forEach(u => {
    const gnames = (u.groups || []).map(id => { const g = data.groups.find(x => x.id === id); return g ? g.name : ''; }).filter(Boolean);
    h += '<tr><td>' + escapeHtml(u.username) + '</td><td>' + (u.role === 'admin' ? '管理员' : '普通用户') + '</td>' +
      '<td>' + (gnames.length ? gnames.map(n => '<span class="chip">' + escapeHtml(n) + '</span>').join('') : '<span class="chip off">无</span>') + '</td>' +
      '<td>' + fmtSize(u.used) + ' / ' + fmtSize(u.quota) + '</td>' +
      '<td>' + (u.disabled ? '<span class="chip off">已禁用</span>' : '<span class="chip">正常</span>') + '</td>' +
      '<td><button class="link-btn" data-uid="' + u.id + '">编辑</button>' +
      '<button class="link-btn danger" data-deluid="' + u.id + '">删除</button></td></tr>';
  });
  h += '</tbody></table>' +
    '<div class="form-row">' +
      '<div><label>用户名</label><input id="nu_user" placeholder="用户名"></div>' +
      '<div><label>密码</label><input id="nu_pass" placeholder="密码"></div>' +
      '<div><label>角色</label><select id="nu_role"><option value="user">普通用户</option><option value="admin">管理员</option></select></div>' +
      '<div><label>个人空间(GB)</label><input id="nu_quota" type="number" value="1" min="1" style="width:90px"></div>' +
      '<button class="btn-primary" id="nu_add">＋ 添加用户</button>' +
    '</div></div>';
  ap.innerHTML = h;

  $('nu_add').onclick = async () => {
    try {
      await api('/api/admin/user', { method: 'POST', body: {
        username: $('nu_user').value, password: $('nu_pass').value, role: $('nu_role').value,
        quota: Number($('nu_quota').value) * 1024 * 1024 * 1024
      }});
      toast('已添加'); openAdmin('users');
    } catch (e) { toast(e.message, true); }
  };
  ap.querySelectorAll('button[data-uid]').forEach(b => b.onclick = async () => {
    const u = data.users.find(x => x.id === b.dataset.uid);
    const allGroups = data.groups;
    const checks = allGroups.map(g => '<label class="toggle"><input type="checkbox" class="ug" value="' + g.id + '" ' + ((u.groups||[]).includes(g.id) ? 'checked':'') + '> ' + escapeHtml(g.name) + '</label>').join('') || '<span style="color:#999">暂无群组</span>';
    $('modalTitle').textContent = '编辑用户 · ' + u.username;
    $('modalBody').innerHTML =
      '<label>新密码（留空不改）</label><input id="ed_pass" type="password" placeholder="留空不修改">' +
      '<label>角色</label><select id="ed_role"><option value="user"' + (u.role==='user'?' selected':'') + '>普通用户</option><option value="admin"' + (u.role==='admin'?' selected':'') + '>管理员</option></select>' +
      '<label>个人空间 (GB)</label><input id="ed_quota" type="number" min="1" value="' + Math.max(1, Math.round(u.quota/1024/1024/1024)) + '">' +
      '<div class="check-field"><span class="check-label">所属群组</span><div class="check-list">' + checks + '</div></div>' +
      '<label class="toggle" style="margin-top:10px"><input type="checkbox" id="ed_disabled" ' + (u.disabled?'checked':'') + '> 禁用此账号</label>';
    showModal(async () => {
      const gs = Array.from(document.querySelectorAll('.ug:checked')).map(x => x.value);
      try {
        await api('/api/admin/user/' + u.id, { method: 'PUT', body: {
          password: $('ed_pass').value || undefined, role: $('ed_role').value,
          quota: Number($('ed_quota').value) * 1024 * 1024 * 1024,
          groups: gs, disabled: $('ed_disabled').checked
        }});
        hideModal(); toast('已保存'); openAdmin('users');
      } catch (e) { toast(e.message, true); }
    });
  });
  ap.querySelectorAll('button[data-deluid]').forEach(b => b.onclick = () => {
    const u = data.users.find(x => x.id === b.dataset.deluid);
    confirmModal('删除用户', '删除「' + u.username + '」及其个人空间全部文件？不可恢复。', async () => {
      try { await api('/api/admin/user/' + u.id, { method: 'DELETE' }); toast('已删除'); openAdmin('users'); }
      catch (e) { toast(e.message, true); }
    });
  });
}

async function renderGroups(ap) {
  const data = await api('/api/admin/groups');
  const userChips = data.users.map(u => '<label class="toggle"><input type="checkbox" class="gu" value="' + u.id + '"> ' + escapeHtml(u.username) + '</label>').join('');
  let h = adminHead('群组管理') +
    '<table class="grid"><thead><tr><th>组名</th><th>成员</th><th>空间使用</th><th>操作</th></tr></thead><tbody>';
  data.groups.forEach(g => {
    const mnames = (g.members||[]).map(id => { const u = data.users.find(x => x.id === id); return u ? u.username : ''; }).filter(Boolean);
    h += '<tr><td>' + escapeHtml(g.name) + '</td><td>' +
      (mnames.length ? mnames.map(n => '<span class="chip">' + escapeHtml(n) + '</span>').join('') : '<span class="chip off">无成员</span>') +
      '</td><td>' + fmtSize(g.used) + ' / ' + fmtSize(g.quota) + '</td>' +
      '<td><button class="link-btn" data-gid="' + g.id + '">编辑</button><button class="link-btn danger" data-delgid="' + g.id + '">删除</button></td></tr>';
  });
  h += '</tbody></table>' +
    '<div class="form-row">' +
      '<div><label>组名</label><input id="ng_name" placeholder="例如：销售部"></div>' +
      '<div><label>空间(GB)</label><input id="ng_quota" type="number" value="5" min="1" style="width:90px"></div>' +
      '<button class="btn-primary" id="ng_add">＋ 创建群组</button>' +
    '</div></div>';
  ap.innerHTML = h;

  $('ng_add').onclick = async () => {
    try {
      await api('/api/admin/group', { method: 'POST', body: { name: $('ng_name').value, quota: Number($('ng_quota').value) * 1024 * 1024 * 1024 } });
      toast('已创建'); openAdmin('groups');
    } catch (e) { toast(e.message, true); }
  };
  ap.querySelectorAll('button[data-gid]').forEach(b => b.onclick = () => {
    const g = data.groups.find(x => x.id === b.dataset.gid);
    const checks = data.users.map(u => '<label class="toggle"><input type="checkbox" class="gm" value="' + u.id + '" ' + ((g.members||[]).includes(u.id)?'checked':'') + '> ' + escapeHtml(u.username) + '</label>').join('');
    $('modalTitle').textContent = '编辑群组 · ' + g.name;
    $('modalBody').innerHTML =
      '<label>组名</label><input id="eg_name" value="' + escapeHtml(g.name) + '">' +
      '<label>空间 (GB)</label><input id="eg_quota" type="number" min="1" value="' + Math.max(1, Math.round(g.quota/1024/1024/1024)) + '">' +
      '<div class="check-field"><span class="check-label">成员</span><div class="check-list">' + (checks || '<span style="color:#999">暂无用户</span>') + '</div></div>';
    showModal(async () => {
      try {
        await api('/api/admin/group/' + g.id, { method: 'PUT', body: {
          name: $('eg_name').value, quota: Number($('eg_quota').value) * 1024 * 1024 * 1024,
          members: Array.from(document.querySelectorAll('.gm:checked')).map(x => x.value)
        }});
        hideModal(); toast('已保存'); openAdmin('groups');
      } catch (e) { toast(e.message, true); }
    });
  });
  ap.querySelectorAll('button[data-delgid]').forEach(b => b.onclick = () => {
    const g = data.groups.find(x => x.id === b.dataset.delgid);
    confirmModal('删除群组', '删除「' + g.name + '」及其组空间全部文件？不可恢复。', async () => {
      try { await api('/api/admin/group/' + g.id, { method: 'DELETE' }); toast('已删除'); openAdmin('groups'); }
      catch (e) { toast(e.message, true); }
    });
  });
}

async function renderSettings(ap) {
  const data = await api('/api/admin/settings');
  const s = data.settings;
  const used = data.publicUsed || 0;
  const quota = s.publicQuota || 0;
  const avail = Math.max(0, quota - used);
  const diskFree = data.diskFree || 0;
  const diskTotal = data.diskTotal || 0;
  ap.innerHTML = adminHead('系统设置') +
    '<div class="form-row"><div><label>网盘名称</label><input id="st_name" value="' + escapeHtml(s.siteName) + '"></div></div>' +
    '<div class="form-row"><div><label>公共空间配额 (GB)</label><input id="st_quota" type="number" min="1" value="' + Math.max(1, Math.round(s.publicQuota/1024/1024/1024)) + '" style="width:100px"></div></div>' +
    '<div class="form-row"><label class="toggle"><input type="checkbox" id="st_upload" ' + (s.publicUpload?'checked':'') + '> 允许普通用户向公共空间上传文件</label></div>' +
    '<div class="form-row"><button class="btn-primary" id="st_save">保存设置</button></div>' +
    '<div class="storage-stats">' +
      '<div class="stat-card"><div class="stat-label">公共空间已使用</div><div class="stat-value">' + fmtSize(used) + '</div></div>' +
      '<div class="stat-card"><div class="stat-label">公共空间可用</div><div class="stat-value ok">' + fmtSize(avail) + '</div></div>' +
      '<div class="stat-card"><div class="stat-label">公共空间总配额</div><div class="stat-value">' + fmtSize(quota) + '</div></div>' +
      '<div class="stat-card"><div class="stat-label">服务器磁盘剩余</div><div class="stat-value ok">' + fmtSize(diskFree) + '</div><div class="stat-sub">共 ' + fmtSize(diskTotal) + '</div></div>' +
    '</div>' +
    '<div class="migrate-panel">' +
      '<h3>存储目录</h3>' +
      '<div class="hint">当前网盘数据（所有用户、空间文件、回收站）存放在以下目录，程序文件本身不在此列：</div>' +
      '<div class="dir-box"><div class="dir-path" id="st_dataRoot">' + escapeHtml(data.dataRoot || '') + '</div>' +
        '<div class="stat-sub">当前数据总量 ' + fmtSize(data.dataSize || 0) + ' · 程序目录 ' + escapeHtml(data.appDir || '') + '</div></div>' +
      '<div class="hint" style="margin-top:16px"><b>更改存储目录</b><br>' +
        '填写一个新的<b>空目录</b>（或尚不存在的目录），确认后会把上面全部数据迁移过去，新目录将成为整个网盘的数据根目录。<br>' +
        '<span class="warn">迁移期间网盘暂停服务；原目录会保留为 .migrate-bak 备份，确认新目录正常后可手动删除。请务必确保目标磁盘空间充足。</span></div>' +
      '<div class="form-row"><div style="flex:1;min-width:260px"><label>新目录完整路径</label><input type="text" id="st_newroot" placeholder="例如 D:\\netdisk-data"></div></div>' +
      '<div class="form-row"><button class="btn-danger-solid" id="st_migrate">迁移并切换目录</button></div>' +
    '</div></div>';
  $('st_save').onclick = async () => {
    try {
      const r = await api('/api/admin/settings', { method: 'PUT', body: {
        siteName: $('st_name').value, publicQuota: Number($('st_quota').value) * 1024 * 1024 * 1024,
        publicUpload: $('st_upload').checked
      }});
      settings = r.settings; applySettings(); toast('已保存');
    } catch (e) { toast(e.message, true); }
  };
  $('st_migrate').onclick = () => {
    const target = $('st_newroot').value.trim();
    if (!target) { toast('请填写新目录路径', true); return; }
    // 点击「迁移并切换目录」后弹出二次确认框：输入管理员密码
    $('modalTitle').textContent = '确认迁移存储目录';
    $('modalBody').innerHTML =
      '<div style="line-height:1.7;margin-bottom:12px">即将把全部数据迁移到：<br>' +
      '<b style="word-break:break-all">' + escapeHtml(target) + '</b><br>' +
      '<span class="warn">迁移期间网盘将暂停服务，原目录会保留为备份。请确认目标磁盘空间充足。</span></div>' +
      '<label>管理员密码（二次确认）</label>' +
      '<input id="modalInput" type="password" placeholder="请输入管理员密码" autocomplete="current-password">';
    showModal(async () => {
      const password = $('modalInput').value;
      if (!password) { toast('请输入管理员密码确认', true); return; }
      const btn = $('st_migrate');
      btn.disabled = true; btn.textContent = '迁移中…';
      try {
        const r = await api('/api/admin/migrate-root', { method: 'POST', body: { target, password } });
        $('st_dataRoot').textContent = r.dataRoot;
        $('st_newroot').value = '';
        toast('迁移完成，新目录已生效');
        setTimeout(() => renderSettings(ap), 800);
      } catch (e) {
        toast(e.message, true);
        btn.disabled = false; btn.textContent = '迁移并切换目录';
      }
    });
    setTimeout(() => { const el = $('modalInput'); if (el) el.focus(); }, 0);
  };
}

function renderPassword(ap) {
  ap.innerHTML = adminHead('修改密码') +
    '<div style="max-width:320px">' +
    '<label style="color:#8a9099">原密码</label><input id="pw_old" type="password" style="width:100%;padding:9px;border:1px solid #e3e6ea;border-radius:7px">' +
    '<label style="color:#8a9099;display:block;margin-top:12px">新密码（至少 6 位）</label><input id="pw_new" type="password" style="width:100%;padding:9px;border:1px solid #e3e6ea;border-radius:7px">' +
    '<div style="margin-top:16px"><button class="btn-primary" id="pw_save">修改密码</button></div></div></div>';
  $('pw_save').onclick = async () => {
    try {
      await api('/api/changePassword', { method: 'POST', body: { oldPassword: $('pw_old').value, newPassword: $('pw_new').value } });
      toast('密码已修改，请重新登录'); setTimeout(logoutLocal, 1200);
    } catch (e) { toast(e.message, true); }
  };
}

// ---------- Modal ----------
let modalCb = null;
function showModal(cb) { modalCb = cb; $('modal').classList.remove('hidden'); }
function hideModal() { $('modal').classList.add('hidden'); modalCb = null; }
function confirmModal(title, msg, cb) {
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = '<div style="line-height:1.6">' + escapeHtml(msg) + '</div>';
  showModal(cb);
}
function promptModal(title, label, value, cb) {
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = '<label>' + escapeHtml(label) + '</label><input id="modalInput" value="' + escAttr(value) + '">';
  showModal(() => cb($('modalInput').value.trim()));
}
$('modalOk').onclick = () => {
  const cb = modalCb;
  hideModal();
  if (cb) cb();
};
$('modalCancel').onclick = hideModal;

$('logoutBtn').onclick = async () => { try { await api('/api/logout', { method: 'POST' }); } catch {} logoutLocal(); };

function escapeHtml(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function escAttr(s) { return escapeHtml(s); }

// 浏览器回退/前进：按历史快照恢复对应层级/视图
window.addEventListener('popstate', e => {
  if (!token || !$('appView') || $('appView').classList.contains('hidden')) return;  // 未登录不处理
  const v = e.state && e.state.nd === 1 ? e.state : null;
  applyView(v);
});

// boot
if (token) enterApp();
