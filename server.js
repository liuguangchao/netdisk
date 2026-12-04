'use strict';
const express = require('express');
const multer = require('multer');
const archiver = require('archiver');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ROOT=程序目录（代码/前端，固定不动）；DATA_ROOT=数据根目录（可迁移，存 data/ 与 storage/）
const ROOT = __dirname;
const ROOT_CONFIG_FILE = path.join(ROOT, 'data-root.json');
const DEFAULT_DATA_ROOT = process.env.NETDISK_DATA_ROOT || ROOT;
// 读取上次的迁移目标；配置损坏时回退到默认
let DATA_ROOT = DEFAULT_DATA_ROOT;
try {
  const cfg = JSON.parse(fs.readFileSync(ROOT_CONFIG_FILE, 'utf8'));
  if (cfg && typeof cfg.dataRoot === 'string' && cfg.dataRoot && fs.existsSync(cfg.dataRoot)) {
    DATA_ROOT = path.resolve(cfg.dataRoot);
  }
} catch {}

let DATA_DIR, STORAGE_DIR, PUBLIC_DIR, PERSONAL_DIR, GROUP_DIR, TRASH_DIR, TRASH_PERSONAL_DIR, TRASH_ADMIN_DIR, USERS_FILE;
function applyDataRoot(newRoot) {
  DATA_ROOT = path.resolve(newRoot);
  DATA_DIR = path.join(DATA_ROOT, 'data');
  STORAGE_DIR = path.join(DATA_ROOT, 'storage');
  PUBLIC_DIR = path.join(STORAGE_DIR, 'public');
  PERSONAL_DIR = path.join(STORAGE_DIR, 'personal');
  GROUP_DIR = path.join(STORAGE_DIR, 'groups');
  TRASH_DIR = path.join(STORAGE_DIR, 'trash');
  TRASH_PERSONAL_DIR = path.join(TRASH_DIR, 'personal');
  TRASH_ADMIN_DIR = path.join(TRASH_DIR, 'admin');
  USERS_FILE = path.join(DATA_DIR, 'users.json');
}
applyDataRoot(DATA_ROOT);
// 数据迁移期间为 true，拦截其它 API 请求，避免读写到一半的数据
let migrating = false;
const PORT = process.env.PORT || 3000;

// ---------- 回收站规则（常量） ----------
const DAY = 24 * 60 * 60 * 1000;
// 保留天数可用环境变量覆盖（便于测试/自定义）；默认 30/30/7
const PERSONAL_TRASH_TTL = Number(process.env.TRASH_PERSONAL_DAYS || 30) * DAY;  // 个人垃圾站：默认 30 天未恢复自动永久删除
const ADMIN_TRASH_TTL = Number(process.env.TRASH_ADMIN_DAYS || 30) * DAY;        // 管理员回收站：默认 30 天未恢复自动永久删除
const MANUAL_DELETE_TO_ADMIN_DAYS = Number(process.env.TRASH_TO_ADMIN_DAYS || 7); // 入个人垃圾站 N 天内手动永久删除 → 转入管理员回收站

for (const d of [DATA_DIR, PUBLIC_DIR, PERSONAL_DIR, GROUP_DIR, TRASH_PERSONAL_DIR, TRASH_ADMIN_DIR, path.join(ROOT, 'public')]) {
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
  pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8',
  csv: 'text/csv; charset=utf-8', json: 'application/json; charset=utf-8', xml: 'application/xml; charset=utf-8',
  log: 'text/plain; charset=utf-8', ini: 'text/plain; charset=utf-8', yaml: 'text/plain; charset=utf-8', yml: 'text/plain; charset=utf-8',
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xls: 'application/vnd.ms-excel',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ppt: 'application/vnd.ms-powerpoint',
  doc: 'application/msword'
};
function mimeOf(file) { return MIME[(file.split('.').pop() || '').toLowerCase()] || 'application/octet-stream'; }
function isPreviewable(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  return ['jpg','jpeg','png','gif','webp','bmp','svg','mp4','webm','ogg','mov','mkv','mp3','wav','flac','aac','m4a',
    'pdf','txt','md','csv','json','xml','log','ini','yaml','yml','html','htm',
    'doc','docx','xls','xlsx','ppt','pptx'].includes(ext);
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
    trash: { personal: {}, admin: [] },
    settings: { siteName: '我的网盘', publicUpload: true, publicQuota: 5 * 1024 * 1024 * 1024 }
  };
}
// ---------- 数据存储层：SQLite（文件本体仍存 storage/，不入库） ----------
// db 文件放在 DATA_DIR 下，随存储目录迁移一起搬走；路径随 applyDataRoot 动态变化。
const Database = require('better-sqlite3');
let _sqlDb = null, _sqlDbPath = null;
function sqlDb() {
  const p = path.join(DATA_DIR, 'netdisk.db');
  if (_sqlDb && _sqlDbPath === p) return _sqlDb;
  if (_sqlDb) { try { _sqlDb.close(); } catch {} }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  _sqlDb = new Database(p);
  _sqlDb.pragma('journal_mode = WAL');
  _sqlDb.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
      role TEXT NOT NULL, groups_json TEXT NOT NULL DEFAULT '[]', quota INTEGER NOT NULL DEFAULT 0,
      disabled INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS groups (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, quota INTEGER NOT NULL DEFAULT 0,
      members_json TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS trash_personal (user_id TEXT PRIMARY KEY, items_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS trash_admin (id INTEGER PRIMARY KEY CHECK(id=1), items_json TEXT NOT NULL);
  `);
  _sqlDbPath = p;
  return _sqlDb;
}
function loadFromSql() {
  const d = sqlDb();
  const users = d.prepare('SELECT * FROM users').all().map(r => ({
    id: r.id, username: r.username, passwordHash: r.password_hash, role: r.role,
    groups: JSON.parse(r.groups_json || '[]'), quota: r.quota, disabled: !!r.disabled, createdAt: r.created_at
  }));
  const groups = d.prepare('SELECT * FROM groups').all().map(r => ({
    id: r.id, name: r.name, quota: r.quota, members: JSON.parse(r.members_json || '[]'), createdAt: r.created_at
  }));
  const settings = {};
  for (const r of d.prepare('SELECT key, value_json FROM settings').all()) {
    try { settings[r.key] = JSON.parse(r.value_json); } catch {}
  }
  const trash = { personal: {}, admin: [] };
  for (const r of d.prepare('SELECT user_id, items_json FROM trash_personal').all()) {
    try { trash.personal[r.user_id] = JSON.parse(r.items_json); } catch {}
  }
  const adminRow = d.prepare('SELECT items_json FROM trash_admin WHERE id=1').get();
  if (adminRow) { try { trash.admin = JSON.parse(adminRow.items_json); } catch {} }
  return { users, groups, settings, trash };
}
function writeToSql() {
  const d = sqlDb();
  const tx = d.transaction(() => {
    d.prepare('DELETE FROM users').run();
    d.prepare('DELETE FROM groups').run();
    d.prepare('DELETE FROM settings').run();
    d.prepare('DELETE FROM trash_personal').run();
    d.prepare('DELETE FROM trash_admin').run();
    const iu = d.prepare('INSERT INTO users (id,username,password_hash,role,groups_json,quota,disabled,created_at) VALUES (?,?,?,?,?,?,?,?)');
    for (const u of db.users) iu.run(u.id, u.username, u.passwordHash, u.role, JSON.stringify(u.groups || []), u.quota || 0, u.disabled ? 1 : 0, u.createdAt || Date.now());
    const ig = d.prepare('INSERT INTO groups (id,name,quota,members_json,created_at) VALUES (?,?,?,?,?)');
    for (const g of db.groups) ig.run(g.id, g.name, g.quota || 0, JSON.stringify(g.members || []), g.createdAt || Date.now());
    const ins = d.prepare('INSERT INTO settings (key,value_json) VALUES (?,?)');
    for (const k of Object.keys(db.settings || {})) ins.run(k, JSON.stringify(db.settings[k]));
    const it = d.prepare('INSERT INTO trash_personal (user_id,items_json) VALUES (?,?)');
    for (const uid of Object.keys(db.trash.personal || {})) it.run(uid, JSON.stringify(db.trash.personal[uid]));
    d.prepare('INSERT INTO trash_admin (id,items_json) VALUES (1,?)').run(JSON.stringify(db.trash.admin || []));
  });
  tx();
}
// 启动加载：SQLite 有用户则用它；否则尝试从旧 users.json 迁移一次
let db;
const sqlHasData = sqlDb().prepare('SELECT COUNT(*) AS n FROM users').get().n > 0;
if (sqlHasData) {
  db = loadFromSql();
} else {
  let migrated = false;
  try {
    if (fs.existsSync(USERS_FILE)) {
      db = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
      migrated = true;
    }
  } catch {}
  if (!migrated) db = defaultData();
  // 兼容/补齐结构
  if (!db.trash || typeof db.trash !== 'object') db.trash = {};
  if (!db.trash.personal || typeof db.trash.personal !== 'object') db.trash.personal = {};
  if (!Array.isArray(db.trash.admin)) db.trash.admin = [];
  if (!db.settings || typeof db.settings !== 'object') db.settings = defaultData().settings;
  writeToSql();
  if (migrated) {
    try { fs.renameSync(USERS_FILE, USERS_FILE + '.json-bak'); } catch {}
    console.log('[数据迁移] 已将 users.json 导入 SQLite，原文件备份为 users.json.json-bak');
  }
}
// 兼容旧数据：补齐 trash 结构
if (!db.trash || typeof db.trash !== 'object') db.trash = {};
if (!db.trash.personal || typeof db.trash.personal !== 'object') db.trash.personal = {};
if (!Array.isArray(db.trash.admin)) db.trash.admin = [];
function save() { writeToSql(); }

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
// 管理员可通过 ownerId 代理访问指定用户的个人空间（完全管理权限）。
// 仅管理员生效：普通用户即使传 ownerId 也只作用于自己的空间，防止越权。
// 仅挂在个人空间相关路由上；这些路由内部不依赖 req.user.role 做管理员判断。
function authAsActor(req, res, next) {
  auth(req, res, () => {
    if (req.user.role === 'admin') {
      const ownerId = (req.query && req.query.ownerId) || (req.body && req.body.ownerId);
      if (ownerId) {
        const target = db.users.find(u => u.id === ownerId);
        if (target) req.user = target;  // 目标不存在则保持管理员本人
      }
    }
    next();
  });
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
// 跨盘/跨设备移动：优先 rename，失败则复制后删除
function moveRecursive(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try { fs.renameSync(src, dest); return; } catch (e) { if (e.code !== 'EXDEV') throw e; }
  copyRecursive(src, dest);
  fs.rmSync(src, { recursive: true, force: true });
}

// ---------- 回收站辅助 ----------
function personalTrashItems(userId) { return db.trash.personal[userId] || (db.trash.personal[userId] = []); }
function trashSizeOf(items) { return (items || []).reduce((s, it) => s + (it.size || 0), 0); }
// 个人空间"已用" = 个人目录 + 个人垃圾站（共用同一配额）
function personalUsed(userId) { return dirSize(path.join(PERSONAL_DIR, userId)) + trashSizeOf(db.trash.personal[userId]); }
function usedFor(space, user, groupId) {
  if (space === 'personal') return personalUsed(user.id);
  if (space === 'group') return dirSize(path.join(GROUP_DIR, groupId));
  return dirSize(PUBLIC_DIR);
}
function personalItemDir(userId, id) { return path.join(TRASH_PERSONAL_DIR, userId, id); }
function adminItemDir(id) { return path.join(TRASH_ADMIN_DIR, id); }
function itemDataPath(area, item) {
  return path.join(area === 'admin' ? adminItemDir(item.id) : personalItemDir(item.ownerId, item.id), 'data');
}
// 把一个文件或文件夹移入当前用户的个人垃圾站
function moveToPersonalTrash(user, space, groupId, rel) {
  const root = spaceRoot(space, user, groupId);
  const target = resolveSafe(root, rel);
  if (target === root) throw new Error('不能删除根目录');
  if (!fs.existsSync(target)) throw new Error('文件不存在');
  const st = fs.statSync(target);
  const item = {
    id: uid('tr'),
    name: path.basename(target),
    kind: st.isDirectory() ? 'dir' : 'file',
    size: calcSize(target),
    fromSpace: space,
    fromGroupId: groupId || '',
    fromPath: rel,
    deletedAt: Date.now(),
    ownerId: user.id,
    ownerName: user.username
  };
  // 从非个人空间删除会占用个人垃圾站配额；删除个人空间内的文件只是内部转移，总量不变
  if (space !== 'personal' && user.quota && personalUsed(user.id) + item.size > user.quota)
    throw new Error('个人空间配额不足（回收站与个人空间共用配额），无法移入垃圾站');
  const destDir = personalItemDir(user.id, item.id);
  fs.mkdirSync(destDir, { recursive: true });
  moveRecursive(target, path.join(destDir, 'data'));
  personalTrashItems(user.id).push(item);
  save();
  return item;
}
// 生成恢复目标的不冲突路径
function uniqueDest(dest) {
  if (!fs.existsSync(dest)) return dest;
  const ext = path.extname(dest);
  const base = ext ? dest.slice(0, -ext.length) : dest;
  let i = 1;
  while (fs.existsSync(base + '(' + i + ')' + ext)) i++;
  return base + '(' + i + ')' + ext;
}
// 定时清理：个人垃圾站 30 天、管理员回收站 30 天
function cleanupTrash() {
  const now = Date.now();
  let changed = false;
  for (const uid of Object.keys(db.trash.personal)) {
    const keep = [];
    for (const it of db.trash.personal[uid]) {
      if (now - it.deletedAt >= PERSONAL_TRASH_TTL) {
        try { fs.rmSync(personalItemDir(uid, it.id), { recursive: true, force: true }); } catch {}
        changed = true;
      } else keep.push(it);
    }
    db.trash.personal[uid] = keep;
  }
  const keepAdmin = [];
  for (const it of db.trash.admin) {
    if (now - (it.adminAt || it.deletedAt) >= ADMIN_TRASH_TTL) {
      try { fs.rmSync(adminItemDir(it.id), { recursive: true, force: true }); } catch {}
      changed = true;
    } else keepAdmin.push(it);
  }
  db.trash.admin = keepAdmin;
  if (changed) save();
}
cleanupTrash();
setInterval(cleanupTrash, 10 * 60 * 1000).unref();

const app = express();
app.use(express.json({ limit: '1mb' }));
// 迁移过程中拒绝其它 API（登录/迁移接口本身除外），防止读写半途数据
app.use((req, res, next) => {
  if (migrating && req.path.startsWith('/api/') && req.path !== '/api/admin/migrate-root' && req.path !== '/api/login') {
    return res.status(503).json({ error: '正在迁移存储目录，请稍后再试' });
  }
  next();
});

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

app.get('/api/files', authAsActor, (req, res) => {
  try {
    const { space, groupId = '', path: rel = '' } = req.query;
    if (!['public', 'personal', 'group'].includes(space)) return res.status(400).json({ error: '空间类型错误' });
    const root = spaceRoot(space, req.user, groupId);
    fs.mkdirSync(root, { recursive: true });
    const target = resolveSafe(root, rel);
    if (!fs.existsSync(target)) return res.json({ items: [], write: false, quota: quotaFor(space, req.user, groupId), used: usedFor(space, req.user, groupId) });
    if (!fs.statSync(target).isDirectory()) return res.status(400).json({ error: '目标不是文件夹' });
    const items = fs.readdirSync(target, { withFileTypes: true }).map(e => {
      const full = path.join(target, e.name);
      const st = fs.statSync(full);
      // 文件夹返回其下所有文件的实际总大小（递归），前端才能展示目录大小
      const size = e.isDirectory() ? dirSize(full) : st.size;
      return { name: e.name, type: e.isDirectory() ? 'dir' : 'file', size, mtime: st.mtimeMs };
    });
    items.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-CN');
    });
    res.json({ items, write: canWrite(space, req.user, groupId), del: canDelete(space, req.user, groupId), quota: quotaFor(space, req.user, groupId), used: usedFor(space, req.user, groupId) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// 流式落盘：文件直接写临时目录（不进内存），校验通过后再移动/重命名到目标。
// 临时目录放在数据根下，与 storage 同一文件系统，rename 是 O(1)；跟随数据迁移动态取路径。
function uploadTmpDir() { return path.join(DATA_ROOT, '.upload-tmp'); }
function ensureUploadTmp() { const d = uploadTmpDir(); fs.mkdirSync(d, { recursive: true }); return d; }
// 启动时清理上次遗留的临时文件（上传中断/崩溃残留）
try {
  const td = uploadTmpDir();
  if (fs.existsSync(td)) for (const f of fs.readdirSync(td)) { try { fs.unlinkSync(path.join(td, f)); } catch {} }
} catch {}
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => { try { cb(null, ensureUploadTmp()); } catch (e) { cb(e); } },
    filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex') + '.part')
  }),
  limits: { fileSize: 5 * 1024 * 1024 * 1024, files: 2000 }
});
// 同盘 rename，跨盘(EXDEV)降级为复制后删除
function moveFile(src, dest) {
  try { fs.renameSync(src, dest); return; }
  catch (e) {
    if (e.code !== 'EXDEV') throw e;
    fs.copyFileSync(src, dest);
    try { fs.unlinkSync(src); } catch {}
  }
}
// 清洗相对路径：统一 / 分隔符，去掉开头 ./ 与首尾 /，拒绝空段与 . / ..（防目录穿越）
function safeRelPath(raw) {
  const s = String(raw || '').replace(/\\/g, '/');
  const parts = s.split('/').filter(p => p !== '' && p !== '.');
  if (!parts.length) return '';
  if (parts.some(p => p === '..')) throw new Error('非法路径');
  if (parts.some(p => /[\\:*?"<>|]/.test(p))) throw new Error('文件名含非法字符');
  return parts.join('/');
}
app.post('/api/upload', authAsActor, upload.array('files'), (req, res) => {
  const files = req.files || [];
  const cleanup = () => { for (const f of files) { try { if (f.path) fs.unlinkSync(f.path); } catch {} } };
  try {
    const { space, groupId = '', path: rel = '' } = req.body || {};
    if (!['public', 'personal', 'group'].includes(space)) { cleanup(); return res.status(400).json({ error: '空间类型错误' }); }
    if (!canWrite(space, req.user, groupId)) { cleanup(); return res.status(403).json({ error: '没有上传权限' }); }
    // 允许「只有空目录、没有文件」的请求（前端逐文件上传后，空目录会单独提交一次）
    const hasEmptyDirs = req.body.emptyDirs !== undefined && req.body.emptyDirs !== '';
    if (!files.length && !hasEmptyDirs) return res.status(400).json({ error: '没有选择文件' });
    // 前端为每个文件附带 relPath（浏览器 File.webkitRelativePath / 拖拽目录递归得到的路径）
    // multer 的 req.body 里同名 field 会以数组形式出现
    let relPaths = req.body.relPaths;
    if (relPaths !== undefined && !Array.isArray(relPaths)) relPaths = [relPaths];
    const root = spaceRoot(space, req.user, groupId);
    const target = resolveSafe(root, rel);
    fs.mkdirSync(target, { recursive: true });
    const incoming = files.reduce((s, f) => s + (f.size || 0), 0);
    const quota = quotaFor(space, req.user, groupId);
    if (quota && usedFor(space, req.user, groupId) + incoming > quota) { cleanup(); return res.status(413).json({ error: '空间配额不足（回收站也占用空间），请先清理垃圾站或联系管理员' }); }
    let count = 0;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      // 优先用前端给的目录相对路径；没有则退回原文件名（兼容旧客户端/单文件上传）
      const relFromFile = relPaths && relPaths[i] !== undefined ? relPaths[i] : decodeName(f.originalname);
      const relPart = safeRelPath(relFromFile) || path.basename(decodeName(f.originalname));
      const dest = resolveSafe(target, relPart);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      moveFile(f.path, dest);   // 流式落盘的临时文件移动到目标，不再 f.buffer
      count++;
    }
    // 空文件夹：前端把目录树里没有任何文件的空目录列出来，这里补建
    let emptyDirs = req.body.emptyDirs;
    if (emptyDirs !== undefined && !Array.isArray(emptyDirs)) emptyDirs = [emptyDirs];
    for (const d of emptyDirs || []) {
      const relPart = safeRelPath(d);
      if (relPart) fs.mkdirSync(resolveSafe(target, relPart), { recursive: true });
    }
    res.json({ ok: true, count });
  } catch (e) {
    cleanup();  // 出错时清掉所有临时文件，避免残留
    res.status(400).json({ error: e.message });
  }
});

// multer 层错误（如单文件超限 LIMIT_FILE_SIZE、文件数超限）：仍需清理已落盘的临时文件
app.use('/api/upload', (err, req, res, next) => {
  for (const f of (req.files || [])) { try { if (f.path) fs.unlinkSync(f.path); } catch {} }
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: '单个文件超过 5GB 上限' });
  if (err && err.code === 'LIMIT_FILE_COUNT') return res.status(413).json({ error: '单次上传文件数超过 2000 个' });
  next(err);
});

app.get('/api/download', authAsActor, (req, res) => {
  try {
    const { space, groupId = '', path: rel = '' } = req.query;
    const root = spaceRoot(space, req.user, groupId);
    const target = resolveSafe(root, rel);
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return res.status(404).json({ error: '文件不存在' });
    res.download(target, path.basename(target));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/mkdir', authAsActor, (req, res) => {
  try {
    const { space, groupId = '', path: rel = '', name } = req.body || {};
    if (!canWrite(space, req.user, groupId)) return res.status(403).json({ error: '没有权限' });
    if (!name || /[\\/:*?"<>|]/.test(name)) return res.status(400).json({ error: '文件夹名称含非法字符' });
    const root = spaceRoot(space, req.user, groupId);
    const target = resolveSafe(root, path.join(rel, name));
    if (fs.existsSync(target)) return res.status(400).json({ error: '名称已存在' });
    fs.mkdirSync(target, { recursive: true });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/delete', authAsActor, (req, res) => {
  try {
    const { space, groupId = '', path: rel = '' } = req.body || {};
    if (!canDelete(space, req.user, groupId)) return res.status(403).json({ error: '没有删除权限' });
    moveToPersonalTrash(req.user, space, groupId, rel);
    res.json({ ok: true, trashed: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/rename', authAsActor, (req, res) => {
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
app.post('/api/batchDelete', authAsActor, (req, res) => {
  try {
    const { space, groupId = '', paths = [] } = req.body || {};
    if (!['public', 'personal', 'group'].includes(space)) return res.status(400).json({ error: '空间类型错误' });
    if (!canDelete(space, req.user, groupId)) return res.status(403).json({ error: '没有删除权限' });
    if (!Array.isArray(paths) || !paths.length) return res.status(400).json({ error: '未选择项目' });
    let ok = 0, fail = 0;
    for (const rel of paths) {
      try { moveToPersonalTrash(req.user, space, groupId, rel); ok++; }
      catch { fail++; }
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
app.post('/api/batchMove', authAsActor, (req, res) => {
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
    const destUsed = usedFor(toSpace, req.user, toGroupId);
    if (quota && (space !== toSpace ? destUsed : destUsed - incoming) + incoming > quota)
      return res.status(413).json({ error: '目标空间配额不足（回收站也占用空间），请先清理文件或联系管理员' });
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
app.post('/api/batchCopy', authAsActor, (req, res) => {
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
    if (quota && usedFor(toSpace, req.user, toGroupId) + incoming > quota)
      return res.status(413).json({ error: '目标空间配额不足（回收站也占用空间），请先清理文件或联系管理员' });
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
app.post('/api/batchDownload', authAsActor, (req, res) => {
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

    // 只打包不压缩：网盘里多是 JPG/MP4 等已压缩格式，再压缩几乎无收益却极慢
    const archive = archiver('zip', { store: true });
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

// ---------- 回收站 ----------
function trashConfig() {
  return {
    personalTtlDays: PERSONAL_TRASH_TTL / DAY,
    adminTtlDays: ADMIN_TRASH_TTL / DAY,
    manualToAdminDays: MANUAL_DELETE_TO_ADMIN_DAYS
  };
}
// 格式化垃圾站条目给前端：计算剩余天数
function presentTrashItem(it, area) {
  const ts = area === 'admin' ? (it.adminAt || it.deletedAt) : it.deletedAt;
  const ttl = area === 'admin' ? ADMIN_TRASH_TTL : PERSONAL_TRASH_TTL;
  const leftMs = Math.max(0, ttl - (Date.now() - ts));
  const grp = it.fromGroupId ? (db.groups || []).find(g => g.id === it.fromGroupId) : null;
  return {
    id: it.id, name: it.name, kind: it.kind, size: it.size,
    fromSpace: it.fromSpace, fromGroupId: it.fromGroupId || '', fromGroupName: grp ? grp.name : '',
    fromPath: it.fromPath || it.name,
    ownerId: it.ownerId, ownerName: it.ownerName,
    deletedAt: it.deletedAt, adminAt: it.adminAt || null,
    daysLeft: Math.ceil(leftMs / DAY)
  };
}
// 还原单个条目到原空间
function restoreOne(item, area, actor) {
  const src = itemDataPath(area, item);
  if (!fs.existsSync(src)) return { ok: false, error: '文件已不存在' };
  const targetUser = db.users.find(u => u.id === item.ownerId) || actor;
  let root;
  try { root = spaceRoot(item.fromSpace, targetUser, item.fromGroupId); }
  catch { return { ok: false, error: '原位置已不可用' }; }
  if (actor.role !== 'admin' && !canWrite(item.fromSpace, actor, item.fromGroupId))
    return { ok: false, error: '没有恢复到目标空间的权限' };
  const quota = quotaFor(item.fromSpace, targetUser, item.fromGroupId);
  // 从个人垃圾站还原回同一用户的个人空间：总量不变，不重复计配额
  const samePersonal = area === 'personal' && item.fromSpace === 'personal' && targetUser.id === item.ownerId;
  const projected = usedFor(item.fromSpace, targetUser, item.fromGroupId) + (samePersonal ? 0 : item.size);
  if (quota && projected > quota) return { ok: false, error: '目标空间配额不足' };
  fs.mkdirSync(root, { recursive: true });
  const dest = uniqueDest(resolveSafe(root, item.fromPath || item.name));
  moveRecursive(src, dest);
  return { ok: true };
}
// 对单个个人垃圾站条目执行永久删除：7 天内转入管理员回收站，否则彻底删除
function purgePersonalOne(item, user) {
  const dir = personalItemDir(user.id, item.id);
  if (Date.now() - item.deletedAt <= MANUAL_DELETE_TO_ADMIN_DAYS * DAY) {
    // 转入管理员回收站（不占个人配额）
    const destDir = adminItemDir(item.id);
    if (fs.existsSync(destDir)) fs.rmSync(destDir, { recursive: true, force: true });
    moveRecursive(dir, destDir);
    const adminItem = Object.assign({}, item, { adminAt: Date.now() });
    db.trash.admin.push(adminItem);
  } else {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 我的垃圾站列表
app.get('/api/trash', authAsActor, (req, res) => {
  cleanupTrash();
  const items = personalTrashItems(req.user.id);
  const list = items.slice().sort((a, b) => b.deletedAt - a.deletedAt).map(it => presentTrashItem(it, 'personal'));
  const personalDirUsed = dirSize(path.join(PERSONAL_DIR, req.user.id));
  res.json({ items: list, used: trashSizeOf(items), personalDirUsed, personalUsed: personalUsed(req.user.id), quota: req.user.quota, config: trashConfig() });
});
// 批量恢复（我的垃圾站）
app.post('/api/trash/restore', authAsActor, (req, res) => {
  try {
    const { ids = [] } = req.body || {};
    const items = personalTrashItems(req.user.id);
    let ok = 0, fail = 0; const errors = [];
    for (const id of ids) {
      const idx = items.findIndex(x => x.id === id);
      if (idx < 0) { fail++; continue; }
      const r = restoreOne(items[idx], 'personal', req.user);
      if (r.ok) { items.splice(idx, 1); ok++; }
      else { fail++; errors.push((items[idx].name || '') + '：' + r.error); }
    }
    if (ok) save();
    res.json({ ok, fail, errors: errors.slice(0, 10) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// 批量永久删除（我的垃圾站）：7 天内转入管理员回收站
app.post('/api/trash/delete', authAsActor, (req, res) => {
  try {
    const { ids = [] } = req.body || {};
    const items = personalTrashItems(req.user.id);
    let ok = 0, fail = 0;
    for (const id of ids) {
      const idx = items.findIndex(x => x.id === id);
      if (idx < 0) { fail++; continue; }
      try { purgePersonalOne(items[idx], req.user); items.splice(idx, 1); ok++; }
      catch { fail++; }
    }
    if (ok) save();
    res.json({ ok, fail });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// 清空我的垃圾站
app.post('/api/trash/empty', authAsActor, (req, res) => {
  try {
    const items = personalTrashItems(req.user.id);
    let ok = 0;
    for (const item of items.slice()) {
      try { purgePersonalOne(item, req.user); ok++; } catch {}
    }
    db.trash.personal[req.user.id] = [];
    save();
    res.json({ ok });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// 下载垃圾站中的单个文件
app.get('/api/trash/download', authAsActor, (req, res) => {
  try {
    const { area = 'personal', id } = req.query;
    let item;
    if (area === 'admin') {
      if (req.user.role !== 'admin') return res.status(403).json({ error: '需要管理员权限' });
      item = db.trash.admin.find(x => x.id === id);
    } else {
      item = personalTrashItems(req.user.id).find(x => x.id === id);
    }
    if (!item) return res.status(404).json({ error: '文件不存在' });
    const target = itemDataPath(area, item);
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return res.status(400).json({ error: '仅文件可下载，文件夹请先恢复' });
    res.download(target, item.name);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// 管理员回收站列表
app.get('/api/admin/trash', auth, adminOnly, (req, res) => {
  cleanupTrash();
  const list = db.trash.admin.slice().sort((a, b) => (b.adminAt || b.deletedAt) - (a.adminAt || a.deletedAt)).map(it => presentTrashItem(it, 'admin'));
  res.json({ items: list, used: trashSizeOf(db.trash.admin), config: trashConfig() });
});
// 批量恢复（管理员回收站）——还原给原所有者
app.post('/api/admin/trash/restore', auth, adminOnly, (req, res) => {
  try {
    const { ids = [] } = req.body || {};
    let ok = 0, fail = 0; const errors = [];
    for (const id of ids) {
      const idx = db.trash.admin.findIndex(x => x.id === id);
      if (idx < 0) { fail++; continue; }
      const item = db.trash.admin[idx];
      const r = restoreOne(item, 'admin', req.user);
      if (r.ok) { db.trash.admin.splice(idx, 1); ok++; }
      else { fail++; errors.push((item.name || '') + '：' + r.error); }
    }
    if (ok) save();
    res.json({ ok, fail, errors: errors.slice(0, 10) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// 批量永久删除（管理员回收站）
app.post('/api/admin/trash/delete', auth, adminOnly, (req, res) => {
  try {
    const { ids = [] } = req.body || {};
    let ok = 0, fail = 0;
    for (const id of ids) {
      const idx = db.trash.admin.findIndex(x => x.id === id);
      if (idx < 0) { fail++; continue; }
      try { fs.rmSync(adminItemDir(id), { recursive: true, force: true }); db.trash.admin.splice(idx, 1); ok++; }
      catch { fail++; }
    }
    if (ok) save();
    res.json({ ok, fail });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// 清空管理员回收站
app.post('/api/admin/trash/empty', auth, adminOnly, (req, res) => {
  try {
    let ok = 0;
    for (const item of db.trash.admin.slice()) {
      try { fs.rmSync(adminItemDir(item.id), { recursive: true, force: true }); ok++; } catch {}
    }
    db.trash.admin = [];
    save();
    res.json({ ok });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// 列出空间内所有文件夹（供批量移动选择目标）
app.get('/api/folders', authAsActor, (req, res) => {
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
// 公共：把本地文件按 Range 流式输出（普通空间 / 回收站共用）
function streamPreview(req, res, target, type) {
  const size = fs.statSync(target).size;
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
}
app.get('/api/preview', authAsActor, (req, res) => {
  try {
    const { space, groupId = '', path: rel = '' } = req.query;
    const root = spaceRoot(space, req.user, groupId);
    const target = resolveSafe(root, rel);
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return res.status(404).send('文件不存在');
    streamPreview(req, res, target, mimeOf(target));
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// 回收站文件预览（个人 / 管理员回收站，复用同一套 Range 逻辑）
app.get('/api/trash/preview', authAsActor, (req, res) => {
  try {
    const { area = 'personal', id } = req.query;
    let item;
    if (area === 'admin') {
      if (req.user.role !== 'admin') return res.status(403).json({ error: '需要管理员权限' });
      item = db.trash.admin.find(x => x.id === id);
    } else {
      item = personalTrashItems(req.user.id).find(x => x.id === id);
    }
    if (!item) return res.status(404).json({ error: '文件不存在' });
    const target = itemDataPath(area, item);
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return res.status(400).json({ error: '仅文件可预览，文件夹请先恢复' });
    streamPreview(req, res, target, mimeOf(item.name));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ---------- 管理员：用户 ----------
app.get('/api/admin/users', auth, adminOnly, (req, res) => {
  const users = db.users.map(u => ({ ...publicUser(u), used: personalUsed(u.id), trashUsed: trashSizeOf(db.trash.personal[u.id]) }));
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
  fs.rmSync(path.join(TRASH_PERSONAL_DIR, req.params.id), { recursive: true, force: true });
  delete db.trash.personal[req.params.id];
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
    diskFree: disk.free,
    dataRoot: DATA_ROOT,
    appDir: ROOT,
    dataSize: dirSize(DATA_DIR) + dirSize(STORAGE_DIR)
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

// ---------- 管理员：迁移存储目录 ----------
// 目标必须是一个已存在的空目录，或不存在（会自动创建）。迁移后成为新的数据根目录，
// data/ 与 storage/ 会整体搬过去；旧目录保留为 data.migrate-bak / storage.migrate-bak 以便回滚。
function isInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
app.post('/api/admin/migrate-root', auth, adminOnly, (req, res) => {
  if (migrating) return res.status(409).json({ error: '已有迁移任务正在进行' });
  const { target, password } = req.body || {};
  // 1. 密码二次确认
  if (!verifyPassword(password || '', req.user.passwordHash)) return res.status(400).json({ error: '密码错误，无法迁移' });
  // 2. 目标路径校验
  if (!target || typeof target !== 'string') return res.status(400).json({ error: '请填写目标目录' });
  let dest;
  try { dest = path.resolve(target); } catch { return res.status(400).json({ error: '目标目录无效' }); }
  if (dest === DATA_ROOT) return res.status(400).json({ error: '目标目录与当前目录相同' });
  if (isInside(dest, DATA_ROOT) || isInside(DATA_ROOT, dest))
    return res.status(400).json({ error: '目标目录不能是当前存储目录本身或其上级/子目录，请选择相互独立的目录' });
  // 绝对盘符根目录不允许（防止误写到 C:\ 下）
  if (path.dirname(dest) === dest) return res.status(400).json({ error: '不能直接选择磁盘根目录，请在其中新建一个子目录' });
  // 目标若已存在，必须是空目录
  if (fs.existsSync(dest)) {
    let st;
    try { st = fs.statSync(dest); } catch { return res.status(400).json({ error: '无法访问目标目录' }); }
    if (!st.isDirectory()) return res.status(400).json({ error: '目标路径不是目录' });
    if (fs.readdirSync(dest).length > 0) return res.status(400).json({ error: '目标目录非空，请选择空目录或新建一个目录' });
  }
  // 3. 磁盘空间检查（复制需要 data+storage 两倍以内的临时空间，保守按 1.2 倍）
  const need = dirSize(DATA_DIR) + dirSize(STORAGE_DIR);
  const free = diskUsage(dest).free || 0;
  if (free && need * 1.2 > free) return res.status(400).json({
    error: '目标磁盘可用空间不足（需要约 ' + fmtBytes(need) + '，可用 ' + fmtBytes(free) + '）'
  });

  migrating = true;
  const stamp = Date.now();
  const prevDataDir = DATA_DIR, prevStorageDir = STORAGE_DIR; // 切换前记住旧路径，用于备份
  const newData = path.join(dest, 'data');
  const newStorage = path.join(dest, 'storage');
  try {
    // 4. 复制 data 与 storage 到目标目录（先把 SQLite WAL 合并进主文件，保证复制完整）
    try { sqlDb().pragma('wal_checkpoint(TRUNCATE)'); } catch {}
    fs.mkdirSync(dest, { recursive: true });
    fs.cpSync(prevDataDir, newData, { recursive: true });
    fs.cpSync(prevStorageDir, newStorage, { recursive: true });
    // 5. 校验复制完整性（SQLite 数据库 + 关键目录；数据存于 netdisk.db，不是旧的 users.json）
    const newDbFile = path.join(newData, 'netdisk.db');
    if (!fs.existsSync(newDbFile) || fs.statSync(newDbFile).size === 0)
      throw new Error('迁移校验失败：数据库 netdisk.db 未复制成功');
    // 只读校验新库结构完整、用户数据非空，避免把空库迁移过去把用户锁在外面
    try {
      const Sqlite = require('better-sqlite3');
      const chk = new Sqlite(newDbFile, { readonly: true, fileMustExist: true });
      const cnt = chk.prepare('SELECT COUNT(*) AS c FROM users').get().c;
      chk.close();
      if (!cnt) throw new Error('用户数据为空');
    } catch (e) { throw new Error('迁移校验失败：新数据库不可用（' + e.message + '）'); }
    // 6. 写配置并原子切换运行时路径
    fs.writeFileSync(ROOT_CONFIG_FILE, JSON.stringify({ dataRoot: dest, migratedAt: stamp }, null, 2), 'utf8');
    applyDataRoot(dest);
    // 7. 把旧目录改名备份（不删除，便于回滚）
    const oldData = path.join(path.dirname(prevDataDir), path.basename(prevDataDir) + '.migrate-bak-' + stamp);
    const oldStorage = path.join(path.dirname(prevStorageDir), path.basename(prevStorageDir) + '.migrate-bak-' + stamp);
    const backups = [];
    try { if (fs.existsSync(prevDataDir)) { fs.renameSync(prevDataDir, oldData); backups.push(oldData); } } catch {}
    try { if (fs.existsSync(prevStorageDir)) { fs.renameSync(prevStorageDir, oldStorage); backups.push(oldStorage); } } catch {}
    res.json({ ok: true, dataRoot: DATA_ROOT, backups, movedBytes: need });
  } catch (e) {
    // 回滚：清理目标目录中本次复制的内容
    try { fs.rmSync(newData, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(newStorage, { recursive: true, force: true }); } catch {}
    res.status(500).json({ error: '迁移失败：' + e.message });
  } finally {
    migrating = false;
  }
});

function fmtBytes(n) {
  n = Number(n) || 0;
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toFixed(1) + u[i];
}

app.use(express.static(path.join(ROOT, 'public')));

// 监听 :: 双栈：同时接受 IPv4 与 IPv6 连接（Windows/Linux 默认 IPV6_V6ONLY=0）
// 仅绑 0.0.0.0 会导致有公网 IPv6 也无法从 IPv6 访问网盘
app.listen(PORT, '::', () => {
  const os = require('os');
  const nets = os.networkInterfaces();
  const candidates = [];
  const v6Candidates = [];
  for (const name of Object.keys(nets)) {
    if (/docker|wsl|vethernet|singbox|tun|loopback|virtual|hyper-v/i.test(name)) continue;
    for (const n of nets[name] || []) {
      const fam = n.family;
      if (fam === 'IPv4' && !n.internal) candidates.push(n.address);
      // 只收公网 IPv6（2000::/3），排除 fe80 链路本地 与 ::1
      if ((fam === 'IPv6' || fam === 6) && !n.internal &&
          !/^fe80/i.test(n.address) && /^[23][0-9a-f]{1,3}:/i.test(n.address)) {
        v6Candidates.push(n.address);
      }
    }
  }
  const lan = candidates[0] || '';
  const v6 = v6Candidates[0] || '';
  console.log('=========================================');
  console.log('  网盘已启动');
  console.log('  本机访问: http://localhost:' + PORT);
  if (lan) console.log('  局域网访问: http://' + lan + ':' + PORT);
  if (v6) console.log('  IPv6 访问: http://[' + v6 + ']:' + PORT);
  console.log('  默认管理员: admin / admin123（登录后请立即修改密码）');
  console.log('=========================================');
});
