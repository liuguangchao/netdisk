'use strict';
const express = require('express');
const multer = require('multer');
const archiver = require('archiver');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const STORAGE_DIR = path.join(ROOT, 'storage');
const PUBLIC_DIR = path.join(STORAGE_DIR, 'public');
const PERSONAL_DIR = path.join(STORAGE_DIR, 'personal');
const GROUP_DIR = path.join(STORAGE_DIR, 'groups');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const PORT = process.env.PORT || 3000;

for (const d of [DATA_DIR, PUBLIC_DIR, PERSONAL_DIR, GROUP_DIR, path.join(ROOT, 'public')]) {
  fs.mkdirSync(d, { recursive: true });
}

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  return salt + ':' + hash;
}
function verifyPassword(pw, stored) {
  try {
    const [salt, hash] = stored.split(':');
    const h = crypto.scryptSync(pw, salt, 64).toString('hex');
    return crypto.timingSafeEqual(Buffer.from(h, 'hex'), Buffer.from(hash, 'hex'));
  } catch { return false; }
}
function uid(prefix) { return prefix + '_' + crypto.randomBytes(6).toString('hex'); }
const MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml', ico: 'image/x-icon',
  mp4: 'video/mp4', webm: 'video/webm', ogg: 'video/ogg', mov: 'video/quicktime', mkv: 'video/x-matroska',
  mp3: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac', aac: 'audio/aac', m4a: 'audio/mp4',
  pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8'
};
function mimeOf(file) { return MIME[(file.split('.').pop() || '').toLowerCase()] || 'application/octet-stream'; }
function isPreviewable(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  return ['jpg','jpeg','png','gif','webp','bmp','svg','mp4','webm','ogg','mov','mkv','mp3','wav','flac','aac','m4a','pdf','txt','md'].includes(ext);
}
function decodeName(name) {
  try {
    const buf = Buffer.from(name, 'latin1');
    const utf8 = buf.toString('utf8');
    return utf8.includes('\ufffd') ? name : utf8;
  } catch { return name; }
}

function defaultData() {
  const adminId = uid('u');
  return {
    users: [{
      id: adminId,
      username: 'admin',
      passwordHash: hashPassword('admin123'),
      role: 'admin',
      groups: [],
      quota: 2 * 1024 * 1024 * 1024,
      disabled: false,
      createdAt: Date.now()
    }],
    groups: [],
    settings: { siteName: '我的网盘', publicUpload: true, publicQuota: 5 * 1024 * 1024 * 1024 }
  };
}
let db;
try { db = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); }
catch { db = defaultData(); }
function save() { fs.writeFileSync(USERS_FILE, JSON.stringify(db, null, 2), 'utf8'); }

// ---------- 组成员关系：user.groups 与 group.members 双向同步 ----------
function isMemberOf(user, groupId) {
  if ((user.groups || []).includes(groupId)) return true;
  const g = db.groups.find(x => x.id === groupId);
  return !!(g && (g.members || []).includes(user.id));
}
function visibleGroups(user) {
  return user.role === 'admin' ? db.groups.slice() : db.groups.filter(g => isMemberOf(user, g.id));
}
// 设置某用户所属的组，同时更新每个组的 members
function setUserGroups(userId, groupIds) {
  const u = db.users.find(x => x.id === userId);
  if (!u) return;
  const target = new Set(Array.isArray(groupIds) ? groupIds.filter(Boolean) : []);
  for (const g of db.groups) {
    g.members = (g.members || []).filter(id => id !== userId);
    if (target.has(g.id)) g.members.push(userId);
  }
  u.groups = Array.from(target).filter(id => db.groups.some(g => g.id === id));
}
// 设置某组的成员，同时更新每个用户的 groups
function setGroupMembers(groupId, userIds) {
  const g = db.groups.find(x => x.id === groupId);
  if (!g) return;
  const target = new Set(Array.isArray(userIds) ? userIds.filter(Boolean) : []);
  for (const u of db.users) {
    u.groups = (u.groups || []).filter(id => id !== groupId);
    if (target.has(u.id)) u.groups.push(groupId);
  }
  g.members = Array.from(target).filter(id => db.users.some(u => u.id === id));
}
// 启动时兼容旧数据：把两边的关系取并集补齐
function reconcileMembership() {
  for (const u of db.users) {
    const gs = new Set(u.groups || []);
    for (const g of db.groups) if ((g.members || []).includes(u.id)) gs.add(g.id);
    u.groups = Array.from(gs);
  }
  for (const g of db.groups) {
    const ms = new Set(g.members || []);
    for (const u of db.users) if ((u.groups || []).includes(g.id)) ms.add(u.id);
    g.members = Array.from(ms);
  }
}
reconcileMembership();
save();

function publicUser(u) {
  return { id: u.id, username: u.username, role: u.role, groups: u.groups || [], quota: u.quota, disabled: !!u.disabled, createdAt: u.createdAt };
}

const sessions = new Map();
function newToken(userId) {
  const t = crypto.randomBytes(24).toString('hex');
  sessions.set(t, userId);
  return t;
}
function auth(req, res, next) {
  // 允许 URL 参数传 token，供 <img>/<video>/<audio> 直接引用预览接口
  const t = req.headers['x-token'] || req.query.token;
  const userId = sessions.get(t);
  if (!userId) return res.status(401).json({ error: '未登录或登录已过期，请重新登录' });
  const user = db.users.find(u => u.id === userId);
  if (!user || user.disabled) return res.status(401).json({ error: '账号已被禁用' });
  req.user = user;
  req.token = t;
  next();
}
function adminOnly(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: '需要管理员权限' });
  next();
}

function resolveSafe(root, rel) {
  const target = path.resolve(root, rel || '.');
  if (target !== root && !target.startsWith(root + path.sep)) throw new Error('非法路径');
  return target;
}
function spaceRoot(space, user, groupId) {
  if (space === 'public') return PUBLIC_DIR;
  if (space === 'personal') return path.join(PERSONAL_DIR, user.id);
  if (space === 'group') {
    if (!groupId) throw new Error('缺少组 ID');
    const g = db.groups.find(x => x.id === groupId);
    if (!g) throw new Error('组不存在');
    if (!isMemberOf(user, groupId)) throw new Error('无权访问该组');
    return path.join(GROUP_DIR, groupId);
  }
  throw new Error('未知空间类型');
}
function canWrite(space, user, groupId) {
  if (space === 'public') return user.role === 'admin' || db.settings.publicUpload;
  if (space === 'group') return isMemberOf(user, groupId);
  return true;
}
function canDelete(space, user, groupId) {
  if (space === 'public') return user.role === 'admin';
  if (space === 'group') return isMemberOf(user, groupId);
  return true;
}
function quotaFor(space, user, groupId) {
  if (space === 'personal') return user.quota || 0;
  if (space === 'group') {
    const g = db.groups.find(x => x.id === groupId);
    return g ? g.quota : 0;
  }
  return db.settings.publicQuota || 0;
}
function dirSize(dir) {
  let total = 0;
  function walk(d) {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else { try { total += fs.statSync(p).size; } catch {} }
    }
  }
  walk(dir);
  return total;
}
function calcSize(p) {
  try {
    const st = fs.statSync(p);
    return st.isDirectory() ? dirSize(p) : st.size;
  } catch { return 0; }
}
function copyRecursive(src, dest) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const e of fs.readdirSync(src)) copyRecursive(path.join(src, e), path.join(dest, e));
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

const app = express();
app.use(express.json({ limit: '1mb' }));

// ---------- 认证 ----------
app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  const user = db.users.find(u => u.username === username);
  if (!user || user.disabled || !verifyPassword(password || '', user.passwordHash)) {
    return res.status(401).json({ error: '用户名或密码错误' });
  }
  res.json({ token: newToken(user.id), user: publicUser(user), settings: db.settings });
});
app.post('/api/logout', auth, (req, res) => {
  sessions.delete(req.token);
  res.json({ ok: true });
});
app.get('/api/me', auth, (req, res) => {
  res.json({ user: publicUser(req.user), settings: db.settings });
});
app.post('/api/changePassword', auth, (req, res) => {
  const { oldPassword, newPassword } = req.body || {};
  if (!verifyPassword(oldPassword || '', req.user.passwordHash)) return res.status(400).json({ error: '原密码错误' });
  if (!newPassword || newPassword.length < 6) return res.status(400).json({ error: '新密码至少 6 位' });
  req.user.passwordHash = hashPassword(newPassword);
  save();
  res.json({ ok: true });
});
app.put('/api/profile', auth, (req, res) => {
  if (req.body.siteName) db.settings.siteName = String(req.body.siteName);
  save();
  res.json({ ok: true, settings: db.settings });
});

// ---------- 空间 ----------
app.get('/api/spaces', auth, (req, res) => {
  const groups = visibleGroups(req.user).map(g => ({ id: g.id, name: g.name }));
  res.json({ public: true, personal: true, groups });
});

app.get('/api/files', auth, (req, res) => {
  try {
    const { space, groupId = '', path: rel = '' } = req.query;
    if (!['public', 'personal', 'group'].includes(space)) return res.status(400).json({ error: '空间类型错误' });
    const root = spaceRoot(space, req.user, groupId);
    fs.mkdirSync(root, { recursive: true });
    const target = resolveSafe(root, rel);
    if (!fs.existsSync(target)) return res.json({ items: [], write: false, quota: quotaFor(space, req.user, groupId), used: dirSize(root) });
    if (!fs.statSync(target).isDirectory()) return res.status(400).json({ error: '目标不是文件夹' });
    const items = fs.readdirSync(target, { withFileTypes: true }).map(e => {
      const full = path.join(target, e.name);
      const st = fs.statSync(full);
      return { name: e.name, type: e.isDirectory() ? 'dir' : 'file', size: st.size, mtime: st.mtimeMs };
    });
    items.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-CN');
    });
    res.json({ items, write: canWrite(space, req.user, groupId), del: canDelete(space, req.user, groupId), quota: quotaFor(space, req.user, groupId), used: dirSize(root) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 500 * 1024 * 1024, files: 100 } });
app.post('/api/upload', auth, upload.array('files'), (req, res) => {
  try {
    const { space, groupId = '', path: rel = '' } = req.body || {};
    if (!['public', 'personal', 'group'].includes(space)) return res.status(400).json({ error: '空间类型错误' });
    if (!canWrite(space, req.user, groupId)) return res.status(403).json({ error: '没有上传权限' });
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: '没有选择文件' });
    const root = spaceRoot(space, req.user, groupId);
    const target = resolveSafe(root, rel);
    fs.mkdirSync(target, { recursive: true });
    const incoming = files.reduce((s, f) => s + f.size, 0);
    const quota = quotaFor(space, req.user, groupId);
    if (quota && dirSize(root) + incoming > quota) return res.status(413).json({ error: '空间配额不足，请先清理文件或联系管理员' });
    let count = 0;
    for (const f of files) {
      const dest = path.join(target, path.basename(decodeName(f.originalname)));
      fs.writeFileSync(dest, f.buffer);
      count++;
    }
    res.json({ ok: true, count });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/api/download', auth, (req, res) => {
  try {
    const { space, groupId = '', path: rel = '' } = req.query;
    const root = spaceRoot(space, req.user, groupId);
    const target = resolveSafe(root, rel);
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return res.status(404).json({ error: '文件不存在' });
    res.download(target, path.basename(target));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/mkdir', auth, (req, res) => {
  try {
    const { space, groupId = '', path: rel = '', name } = req.body || {};
    if (!canWrite(space, req.user, groupId)) return res.status(403).json({ error: '没有权限' });
    if (!name || /[\\/:*?"<>|]/.test(name)) return res.status(400).json({ error: '文件夹名称含非法字符' });
    const root = spaceRoot(space, req.user, groupId);
    const target = resolveSafe(root, path.join(rel, name));
    if (fs.existsSync(target)) return res.status(400).json({ error: '名称已存在' });
    fs.mkdirSync(target, { recursive: false });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/delete', auth, (req, res) => {
  try {
    const { space, groupId = '', path: rel = '' } = req.body || {};
    if (!canDelete(space, req.user, groupId)) return res.status(403).json({ error: '没有删除权限' });
    const root = spaceRoot(space, req.user, groupId);
    const target = resolveSafe(root, rel);
    if (target === root) return res.status(400).json({ error: '不能删除根目录' });
    fs.rmSync(target, { recursive: true, force: true });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/rename', auth, (req, res) => {
  try {
    const { space, groupId = '', from, to } = req.body || {};
    if (!canWrite(space, req.user, groupId)) return res.status(403).json({ error: '没有权限' });
    if (!from || !to) return res.status(400).json({ error: '参数错误' });
    const root = spaceRoot(space, req.user, groupId);
    const src = resolveSafe(root, from);
    const dst = resolveSafe(root, to);
    if (src === root || dst === root) return res.status(400).json({ error: '非法路径' });
    if (!fs.existsSync(src)) return res.status(404).json({ error: '文件不存在' });
    if (fs.existsSync(dst)) return res.status(400).json({ error: '目标名称已存在' });
    if (path.dirname(src) !== path.dirname(dst)) return res.status(400).json({ error: '只能重命名，不能移动' });
    fs.renameSync(src, dst);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ---------- 批量操作 ----------
app.post('/api/batchDelete', auth, (req, res) => {
  try {
    const { space, groupId = '', paths = [] } = req.body || {};
    if (!['public', 'personal', 'group'].includes(space)) return res.status(400).json({ error: '空间类型错误' });
    if (!canDelete(space, req.user, groupId)) return res.status(403).json({ error: '没有删除权限' });
    if (!Array.isArray(paths) || !paths.length) return res.status(400).json({ error: '未选择项目' });
    const root = spaceRoot(space, req.user, groupId);
    let ok = 0, fail = 0;
    for (const rel of paths) {
      try {
        const target = resolveSafe(root, rel);
        if (target === root) { fail++; continue; }
        fs.rmSync(target, { recursive: true, force: true });
        ok++;
      } catch { fail++; }
    }
    res.json({ ok, fail });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// 列出当前用户可写的所有目标空间（供跨空间移动/复制选择）
app.get('/api/targets', auth, (req, res) => {
  const targets = [];
  if (canWrite('personal', req.user)) targets.push({ space: 'personal', groupId: '', label: '个人空间' });
  if (canWrite('public', req.user)) targets.push({ space: 'public', groupId: '', label: '公共空间' });
  for (const g of visibleGroups(req.user)) {
    if (canWrite('group', req.user, g.id)) targets.push({ space: 'group', groupId: g.id, label: '组：' + g.name });
  }
  res.json({ targets });
});

// 跨空间移动：从源空间移到目标空间（个人 / 公共 / 组 互移）
app.post('/api/batchMove', auth, (req, res) => {
  try {
    const {
      space, groupId = '', paths = [],
      toSpace, toGroupId = '', target: relTarget = ''
    } = req.body || {};
    if (!['public', 'personal', 'group'].includes(space) || !['public', 'personal', 'group'].includes(toSpace))
      return res.status(400).json({ error: '空间类型错误' });
    if (!canWrite(space, req.user, groupId)) return res.status(403).json({ error: '没有源空间操作权限' });
    if (!canWrite(toSpace, req.user, toGroupId)) return res.status(403).json({ error: '没有目标空间写入权限' });
    if (!Array.isArray(paths) || !paths.length) return res.status(400).json({ error: '未选择项目' });
    const srcRoot = spaceRoot(space, req.user, groupId);
    const dstRoot = spaceRoot(toSpace, req.user, toGroupId);
    fs.mkdirSync(dstRoot, { recursive: true });
    const targetDir = resolveSafe(dstRoot, relTarget);
    if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) return res.status(400).json({ error: '目标文件夹不存在' });
    const sameSpace = srcRoot === dstRoot;
    const quota = quotaFor(toSpace, req.user, toGroupId);
    const incoming = paths.reduce((s, rel) => { try { return s + calcSize(resolveSafe(srcRoot, rel)); } catch { return s; } }, 0);
    if (quota && (space !== toSpace ? dirSize(dstRoot) : dirSize(dstRoot) - incoming) + incoming > quota)
      return res.status(413).json({ error: '目标空间配额不足，请先清理文件或联系管理员' });
    let ok = 0, fail = 0; const errors = [];
    for (const rel of paths) {
      const src = resolveSafe(srcRoot, rel);
      if (src === srcRoot) { fail++; continue; }
      // 同空间移动时，不能把文件夹移动到自己或自己的子目录
      if (sameSpace && (src === targetDir || targetDir.startsWith(src + path.sep))) { fail++; errors.push('不能移动到自身内部'); continue; }
      const dest = path.join(targetDir, path.basename(src));
      if (fs.existsSync(dest)) { fail++; errors.push('目标已存在：' + path.basename(src)); continue; }
      try { fs.renameSync(src, dest); ok++; } catch { fail++; errors.push('移动失败：' + path.basename(src)); }
    }
    res.json({ ok, fail, errors: errors.slice(0, 10) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// 跨空间复制：从源空间复制到目标空间（源不动）
app.post('/api/batchCopy', auth, (req, res) => {
  try {
    const {
      space, groupId = '', paths = [],
      toSpace, toGroupId = '', target: relTarget = ''
    } = req.body || {};
    if (!['public', 'personal', 'group'].includes(space) || !['public', 'personal', 'group'].includes(toSpace))
      return res.status(400).json({ error: '空间类型错误' });
    if (!canWrite(toSpace, req.user, toGroupId)) return res.status(403).json({ error: '没有目标空间写入权限' });
    if (!Array.isArray(paths) || !paths.length) return res.status(400).json({ error: '未选择项目' });
    const srcRoot = spaceRoot(space, req.user, groupId);
    const dstRoot = spaceRoot(toSpace, req.user, toGroupId);
    fs.mkdirSync(dstRoot, { recursive: true });
    const targetDir = resolveSafe(dstRoot, relTarget);
    if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) return res.status(400).json({ error: '目标文件夹不存在' });
    const sameSpace = srcRoot === dstRoot;
    const quota = quotaFor(toSpace, req.user, toGroupId);
    const incoming = paths.reduce((s, rel) => { try { return s + calcSize(resolveSafe(srcRoot, rel)); } catch { return s; } }, 0);
    if (quota && dirSize(dstRoot) + incoming > quota)
      return res.status(413).json({ error: '目标空间配额不足，请先清理文件或联系管理员' });
    let ok = 0, fail = 0; const errors = [];
    for (const rel of paths) {
      const src = resolveSafe(srcRoot, rel);
      if (src === srcRoot) { fail++; continue; }
      if (sameSpace) {
        const dest = path.join(targetDir, path.basename(src));
        if (dest === src || src.startsWith(dest + path.sep)) { fail++; errors.push('不能复制到自身内部'); continue; }
      }
      let dest = path.join(targetDir, path.basename(src));
      if (fs.existsSync(dest)) { fail++; errors.push('目标已存在：' + path.basename(src)); continue; }
      try { copyRecursive(src, dest); ok++; } catch { fail++; errors.push('复制失败：' + path.basename(src)); }
    }
    res.json({ ok, fail, errors: errors.slice(0, 10) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// 批量下载：把选中的文件/文件夹打包成 ZIP 流式下载
app.post('/api/batchDownload', auth, (req, res) => {
  try {
    const { space, groupId = '', paths = [] } = req.body || {};
    if (!['public', 'personal', 'group'].includes(space)) return res.status(400).json({ error: '空间类型错误' });
    if (!Array.isArray(paths) || !paths.length) return res.status(400).json({ error: '未选择项目' });
    const root = spaceRoot(space, req.user, groupId);
    // 先校验全部目标存在，避免流式响应中途出错
    const entries = [];
    for (const rel of paths) {
      const abs = resolveSafe(root, rel);
      if (abs === root || !fs.existsSync(abs)) continue;
      entries.push(abs);
    }
    if (!entries.length) return res.status(400).json({ error: '没有可下载的项目' });

    const d = new Date();
    const p2 = x => String(x).padStart(2, '0');
    const stamp = d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '_' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
    const zipName = 'netdisk_' + stamp + '.zip';
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="' + zipName + '"');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const archive = archiver('zip', { zlib: { level: 6 } });
    archive.on('error', err => { try { res.destroy(err); } catch {} });
    archive.pipe(res);

    const usedNames = new Map();
    for (const abs of entries) {
      let name = path.basename(abs);
      // 避免同名冲突：追加序号后缀
      if (usedNames.has(name)) {
        const n = usedNames.get(name) + 1;
        usedNames.set(name, n);
        const ext = path.extname(name);
        name = (ext ? name.slice(0, -ext.length) : name) + '(' + n + ')' + ext;
      } else {
        usedNames.set(name, 0);
      }
      const st = fs.statSync(abs);
      if (st.isDirectory()) archive.directory(abs, name);
      else archive.file(abs, { name });
    }
    archive.finalize();
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// 列出空间内所有文件夹（供批量移动选择目标）
app.get('/api/folders', auth, (req, res) => {
  try {
    const { space, groupId = '' } = req.query;
    if (!['public', 'personal', 'group'].includes(space)) return res.status(400).json({ error: '空间类型错误' });
    const root = spaceRoot(space, req.user, groupId);
    fs.mkdirSync(root, { recursive: true });
    const folders = [''];
    (function walk(dir, rel) {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const r = rel ? rel + '/' + e.name : e.name;
        folders.push(r);
        walk(path.join(dir, e.name), r);
      }
    })(root, '');
    res.json({ folders });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ---------- 在线预览（支持 Range，可拖动播放视频） ----------
app.get('/api/preview', auth, (req, res) => {
  try {
    const { space, groupId = '', path: rel = '' } = req.query;
    const root = spaceRoot(space, req.user, groupId);
    const target = resolveSafe(root, rel);
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return res.status(404).send('文件不存在');
    const size = fs.statSync(target).size;
    const type = mimeOf(target);
    const range = req.headers.range;
    const headers = {
      'Content-Type': type,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff'
    };
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      if (m) {
        let start = m[1] ? parseInt(m[1], 10) : 0;
        let end = m[2] ? parseInt(m[2], 10) : size - 1;
        if (isNaN(start) || start >= size) {
          res.writeHead(416, { 'Content-Range': 'bytes */' + size });
          return res.end();
        }
        end = Math.min(end, size - 1);
        res.writeHead(206, Object.assign({}, headers, {
          'Content-Range': 'bytes ' + start + '-' + end + '/' + size,
          'Content-Length': (end - start + 1)
        }));
        return fs.createReadStream(target, { start, end }).pipe(res);
      }
    }
    res.writeHead(200, Object.assign({}, headers, { 'Content-Length': size }));
    fs.createReadStream(target).pipe(res);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ---------- 管理员：用户 ----------
app.get('/api/admin/users', auth, adminOnly, (req, res) => {
  const users = db.users.map(u => ({ ...publicUser(u), used: dirSize(path.join(PERSONAL_DIR, u.id)) }));
  res.json({ users, groups: db.groups.map(g => ({ id: g.id, name: g.name })) });
});
app.post('/api/admin/user', auth, adminOnly, (req, res) => {
  const { username, password, role, quota, groups } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: '用户名和密码必填' });
  if (db.users.some(u => u.username === username)) return res.status(400).json({ error: '用户名已存在' });
  const u = {
    id: uid('u'), username, passwordHash: hashPassword(password),
    role: role === 'admin' ? 'admin' : 'user',
    groups: [],
    quota: Number(quota) > 0 ? Number(quota) : 1024 * 1024 * 1024,
    disabled: false, createdAt: Date.now()
  };
  db.users.push(u);
  fs.mkdirSync(path.join(PERSONAL_DIR, u.id), { recursive: true });
  if (Array.isArray(groups) && groups.length) setUserGroups(u.id, groups);
  save();
  res.json({ ok: true, user: publicUser(u) });
});
app.put('/api/admin/user/:id', auth, adminOnly, (req, res) => {
  const u = db.users.find(x => x.id === req.params.id);
  if (!u) return res.status(404).json({ error: '用户不存在' });
  const b = req.body || {};
  if (b.username && b.username !== u.username) {
    if (db.users.some(x => x.username === b.username && x.id !== u.id)) return res.status(400).json({ error: '用户名已存在' });
    u.username = b.username;
  }
  if (b.password) u.passwordHash = hashPassword(b.password);
  if (b.role) u.role = b.role === 'admin' ? 'admin' : 'user';
  if (b.quota !== undefined) u.quota = Number(b.quota) > 0 ? Number(b.quota) : u.quota;
  if (b.groups !== undefined) setUserGroups(u.id, b.groups);
  if (b.disabled !== undefined) u.disabled = !!b.disabled;
  save();
  res.json({ ok: true, user: publicUser(u) });
});
app.delete('/api/admin/user/:id', auth, adminOnly, (req, res) => {
  if (req.params.id === req.user.id) return res.status(400).json({ error: '不能删除当前登录的账号' });
  const idx = db.users.findIndex(x => x.id === req.params.id);
  if (idx < 0) return res.status(404).json({ error: '用户不存在' });
  db.users.splice(idx, 1);
  for (const g of db.groups) g.members = (g.members || []).filter(id => id !== req.params.id);
  fs.rmSync(path.join(PERSONAL_DIR, req.params.id), { recursive: true, force: true });
  for (const [t, uid] of sessions) if (uid === req.params.id) sessions.delete(t);
  save();
  res.json({ ok: true });
});

// ---------- 管理员：组 ----------
app.get('/api/admin/groups', auth, adminOnly, (req, res) => {
  const groups = db.groups.map(g => ({ ...g, used: dirSize(path.join(GROUP_DIR, g.id)) }));
  res.json({ groups, users: db.users.map(u => ({ id: u.id, username: u.username, role: u.role })) });
});
app.post('/api/admin/group', auth, adminOnly, (req, res) => {
  const { name, quota, members } = req.body || {};
  if (!name) return res.status(400).json({ error: '组名必填' });
  const g = {
    id: uid('g'), name,
    members: [],
    quota: Number(quota) > 0 ? Number(quota) : 5 * 1024 * 1024 * 1024,
    createdAt: Date.now()
  };
  db.groups.push(g);
  fs.mkdirSync(path.join(GROUP_DIR, g.id), { recursive: true });
  if (Array.isArray(members) && members.length) setGroupMembers(g.id, members);
  save();
  res.json({ ok: true, group: g });
});
app.put('/api/admin/group/:id', auth, adminOnly, (req, res) => {
  const g = db.groups.find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: '组不存在' });
  const b = req.body || {};
  if (b.name) g.name = b.name;
  if (b.quota !== undefined) g.quota = Number(b.quota) > 0 ? Number(b.quota) : g.quota;
  if (b.members !== undefined) setGroupMembers(g.id, b.members);
  save();
  res.json({ ok: true, group: g });
});
app.delete('/api/admin/group/:id', auth, adminOnly, (req, res) => {
  const idx = db.groups.findIndex(x => x.id === req.params.id);
  if (idx < 0) return res.status(404).json({ error: '组不存在' });
  db.groups.splice(idx, 1);
  for (const u of db.users) u.groups = (u.groups || []).filter(id => id !== req.params.id);
  fs.rmSync(path.join(GROUP_DIR, req.params.id), { recursive: true, force: true });
  save();
  res.json({ ok: true });
});

// ---------- 管理员：设置 ----------
// 服务器所在磁盘的总容量与可用容量（statfs 需 Node 18.15+）
function diskUsage(dir) {
  try {
    const st = fs.statfsSync(dir);
    return {
      total: st.blocks * st.bsize,          // 总容量
      free: st.bavail * st.bsize            // 普通用户可用容量
    };
  } catch { return { total: 0, free: 0 }; }
}
app.get('/api/admin/settings', auth, adminOnly, (req, res) => {
  const disk = diskUsage(STORAGE_DIR);
  res.json({
    settings: db.settings,
    publicUsed: dirSize(PUBLIC_DIR),
    diskTotal: disk.total,
    diskFree: disk.free
  });
});
app.put('/api/admin/settings', auth, adminOnly, (req, res) => {
  const b = req.body || {};
  if (b.siteName) db.settings.siteName = String(b.siteName);
  if (b.publicUpload !== undefined) db.settings.publicUpload = !!b.publicUpload;
  if (b.publicQuota !== undefined) db.settings.publicQuota = Number(b.publicQuota) > 0 ? Number(b.publicQuota) : db.settings.publicQuota;
  save();
  res.json({ ok: true, settings: db.settings });
});

app.use(express.static(path.join(ROOT, 'public')));

app.listen(PORT, '0.0.0.0', () => {
  const os = require('os');
  const nets = os.networkInterfaces();
  const candidates = [];
  for (const name of Object.keys(nets)) {
    if (/docker|wsl|vethernet|singbox|tun|loopback|virtual/i.test(name)) continue;
    for (const n of nets[name] || []) {
      if (n.family === 'IPv4' && !n.internal) candidates.push(n.address);
    }
  }
  const lan = candidates[0] || '';
  console.log('=========================================');
  console.log('  网盘已启动');
  console.log('  本机访问: http://localhost:' + PORT);
  if (lan) console.log('  局域网访问: http://' + lan + ':' + PORT);
  console.log('  默认管理员: admin / admin123（登录后请立即修改密码）');
  console.log('=========================================');
});
