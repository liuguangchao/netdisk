#!/usr/bin/env bash
# ============================================================
# 局域网网盘 · Linux 一键安装脚本
# 用法：chmod +x install.sh && ./install.sh
# ============================================================
set -euo pipefail
cd "$(dirname "$0")"

echo "=========================================="
echo "  局域网网盘 · Linux 安装"
echo "=========================================="

# ---------- 1. 检查 Node.js ----------
if ! command -v node >/dev/null 2>&1; then
  cat <<'EOF'
未检测到 Node.js。请先安装 Node.js 20 LTS：

  Ubuntu / Debian:
    curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
    sudo apt-get install -y nodejs

  CentOS / RHEL:
    curl -fsSL https://rpm.nodesource.com/setup_20.x | sudo -E bash -
    sudo yum install -y nodejs

  Arch:
    sudo pacman -S nodejs npm
EOF
  exit 1
fi

NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
NODE_MINOR=$(node -p "process.versions.node.split('.')[1]")
if [ "$NODE_MAJOR" -lt 18 ] || { [ "$NODE_MAJOR" -eq 18 ] && [ "$NODE_MINOR" -lt 15 ]; }; then
  echo "Node.js 版本过低：当前 $(node -v)，需要 18.15+（推荐 20 LTS）"
  exit 1
fi
echo "[1/5] Node.js $(node -v)  OK"

# ---------- 2. 清理 Windows 残留配置 ----------
# 部署包已排除 Windows 编译的 node_modules 和 data-root.json，这里做保险清理
if [ -d node_modules ]; then
  echo "[2/5] 清除 Windows 编译的 node_modules ..."
  rm -rf node_modules
fi
if [ -f data-root.json ]; then
  echo "[2/5] 移除 Windows 盘符配置 data-root.json ..."
  rm -f data-root.json
fi
echo "[2/5] 清理完成  OK"

# ---------- 3. 编译工具链（better-sqlite3 需要） ----------
echo "[3/5] 检查编译工具链 (python3 / make / g++) ..."
NEED_INSTALL=0
if command -v apt-get >/dev/null 2>&1; then
  for p in python3 make g++; do
    if ! dpkg -s "$p" >/dev/null 2>&1; then NEED_INSTALL=1; break; fi
  done
  if [ "$NEED_INSTALL" -eq 1 ]; then
    echo "缺少编译工具，正在安装（需要 sudo 权限）..."
    sudo apt-get update
    sudo apt-get install -y python3 make g++
  fi
elif command -v yum >/dev/null 2>&1; then
  if ! rpm -q python3 make gcc-c++ >/dev/null 2>&1; then
    echo "缺少编译工具，正在安装（需要 sudo 权限）..."
    sudo yum install -y python3 make gcc-c++
  fi
elif command -v dnf >/dev/null 2>&1; then
  if ! rpm -q python3 make gcc-c++ >/dev/null 2>&1; then
    echo "缺少编译工具，正在安装（需要 sudo 权限）..."
    sudo dnf install -y python3 make gcc-c++
  fi
elif command -v pacman >/dev/null 2>&1; then
  if ! pacman -Q python3 make gcc >/dev/null 2>&1; then
    echo "缺少编译工具，正在安装（需要 sudo 权限）..."
    sudo pacman -S --noconfirm python3 make gcc
  fi
else
  echo "未识别的包管理器，请手动安装 python3 make g++ 后重试"
fi
echo "[3/5] 工具链就绪  OK"

# ---------- 4. 安装依赖 ----------
echo "[4/5] 安装 npm 依赖（首次需编译 better-sqlite3，约 1-3 分钟）..."
npm install --no-audit --no-fund

if ! node -e "require('better-sqlite3')" >/dev/null 2>&1; then
  echo "better-sqlite3 加载失败，尝试强制重编译..."
  npm rebuild better-sqlite3
fi

# 逐个验证核心依赖，任何一个缺失就直接报错退出
node -e "require('express');require('multer');require('archiver');require('jszip');require('better-sqlite3');console.log('核心依赖验证通过')"
echo "[4/5] 依赖安装完成  OK"

# ---------- 5. 目录与权限 ----------
chmod +x start.sh stop.sh 2>/dev/null || true
mkdir -p data storage/public storage/personal storage/groups storage/trash/personal storage/trash/admin
echo "[5/5] 目录和权限就绪  OK"

echo ""
echo "=========================================="
echo "  安装完成"
echo "=========================================="
echo "前台启动：  ./start.sh"
echo "后台启动：  ./start.sh -d"
echo "停止服务：  ./stop.sh"
echo "开机自启：  见 README-Linux.md 的 systemd 章节"
echo ""
echo "数据目录：data/ (账号数据库，含原用户和群组) + storage/ (空目录，等待上传)"
echo "管理员：admin / admin123（若未改过）—— 登录后立即改密码！"
