# 局域网网盘 · Linux 部署包

本仓库是纯源码，不含运行时数据（`data/` 和 `storage/` 已被 `.gitignore` 排除）。在 Linux 部署时：

- **全新部署**：直接 `git clone` 后执行 `./install.sh`,账号从零开始创建（默认 `admin / admin123`）。
- **从 Windows 迁移数据**：把原 Windows 上的 `data/`（账号数据库）和 `storage/`（用户文件）一并拷到 Linux 程序目录下，再启动。`data/` 里含 SQLite 数据库，`storage/` 里是文件本体，两者要配套拷贝。注意原 Windows 的 `data-root.json` 存的是盘符路径，**不要拷过去**，否则 Linux 上会读不到数据。

---

## 一、三步启动

```bash
# 1. 上传到 Linux（任选一种）
scp netdisk-linux.zip user@server:/opt/
# 或者在服务器上直接解压

# 2. 解压并进入
cd /opt
unzip netdisk-linux.zip
cd netdisk-linux

# 3. 安装依赖（只需一次）
chmod +x install.sh start.sh stop.sh
./install.sh

# 4. 启动
./start.sh              # 前台运行，Ctrl+C 停止
./start.sh -d           # 后台运行，日志在 logs/netdisk.log
```

访问 `http://服务器IP:3000`，管理员账号沿用原网盘（`admin` / `admin123`，如果之前没改过的话），**登录后立刻改密码**。原 Windows 上创建的其他用户和群组也都在，可以直接用原密码登录。

---

## 二、包里有什么

| 文件/目录 | 说明 |
|---|---|
| `server.js` | 后端主程序（Node.js + Express + SQLite） |
| `public/` | 前端页面 + 离线预览库（mammoth / xlsx / jszip） |
| `package.json` / `package-lock.json` | 依赖清单 |
| `data/netdisk.db` | **账号、群组、设置**（原 Windows 数据），回收站记录已清空 |
| `storage/` | 空的目录结构：公共区 / 个人区 / 群组区 / 回收站，**无任何用户文件** |
| `install.sh` | 一键安装依赖 |
| `start.sh` / `stop.sh` | 启动 / 停止脚本 |
| `netdisk.service` | systemd 开机自启模板 |
| `README-Linux.md` | 本文档 |

**没有 included**：`node_modules`（Windows 编译的原生模块不能跨系统用，install.sh 会在 Linux 上重新生成）、`data-root.json`（存的是 Windows 盘符路径，已移除）。

---

## 三、防火墙放行

```bash
# Ubuntu / Debian (ufw)
sudo ufw allow 3000/tcp

# CentOS / RHEL (firewalld)
sudo firewall-cmd --permanent --add-port=3000/tcp
sudo firewall-cmd --reload
```

---

## 四、开机自启（systemd）

```bash
# 1. 确认安装路径，编辑 netdisk.service 里的 WorkingDirectory 和 ExecStart
#    默认假设装在 /opt/netdisk

sudo cp netdisk.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable netdisk
sudo systemctl start netdisk

# 查看状态 / 日志
sudo systemctl status netdisk
journalctl -u netdisk -f
```

改端口：编辑 service 里的 `Environment=PORT=3000`，或启动脚本里 `PORT=8080 ./start.sh`。

---

## 五、数据目录

默认数据放在**程序目录**下的 `data/` 和 `storage/`。想放到别处（比如大容量数据盘）：

```bash
# 方式 A：启动脚本里设置环境变量
export NETDISK_DATA_ROOT=/mnt/bigdisk/netdisk-data
mkdir -p $NETDISK_DATA_ROOT
# 把现有的 data/ 和 storage/ 拷过去
cp -r data storage $NETDISK_DATA_ROOT/
./start.sh

# 方式 B：systemd 里设置
# 编辑 netdisk.service，取消 Environment=NETDISK_DATA_ROOT=... 的注释
```

也可以用网盘管理界面里的「系统设置 → 更改存储目录」在线迁移（需管理员密码）。迁移后会在程序目录生成 `data-root.json` 记录新路径——**这是 Linux 路径，以后别再拷回 Windows 用**。

---

## 六、备份

直接打包整个目录即可（含数据库和文件）：

```bash
cd /opt
tar czf netdisk-backup-$(date +%F).tar.gz netdisk/
```

建议加个定时任务：

```bash
crontab -e
# 每天凌晨 3 点备份，保留 7 天
0 3 * * * cd /opt && tar czf /backup/netdisk-$(date +\%F).tar.gz netdisk/ && find /backup -name 'netdisk-*.tar.gz' -mtime +7 -delete
```

---

## 七、注意事项

1. **不要暴露到公网**。这是局域网工具，HTTP 明文传输，没有 HTTPS。外网访问请用 VPN / Tailscale / WireGuard 组网，或放到反向代理后加 HTTPS。
2. **默认密码必须改**。admin / admin123 是公开的默认值。
3. **中文文件名**：Linux 文件系统用 UTF-8，Node.js 也按 UTF-8 处理，正常显示。老浏览器或特殊终端可能有乱码，但功能不受影响。
4. **文件名非法字符**：代码沿用 Windows 规则（`\ / : * ? " < > |` 禁止），Linux 上会更严格一些，不影响正常使用。
5. **Node 版本**：需 18.15+，推荐 20 LTS。版本太低 `fs.statfsSync` 不可用。
6. **从 Linux 搬回 Windows**：反方向迁移时要重新 `npm install`（换回 Windows 原生模块），并删除 `data-root.json` 里的 Linux 路径。

---

## 八、技术信息

- 后端：Node.js + Express，元数据存 SQLite（better-sqlite3），文件本体直接落盘
- 前端：原生 HTML/CSS/JS，无框架，预览库本地加载
- 端口：3000（server.js 里 `PORT` 或环境变量可改）
- 监听：`::` 双栈，IPv4/IPv6 都能访问
