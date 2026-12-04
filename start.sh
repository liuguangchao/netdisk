#!/usr/bin/env bash
# ============================================================
# 局域网网盘 · 启动脚本
#   ./start.sh          前台运行（Ctrl+C 停止）
#   ./start.sh -d       后台运行（PID 写入 netdisk.pid）
# ============================================================
set -euo pipefail
cd "$(dirname "$0")"

PORT="${PORT:-3000}"
export PORT

# 如需把数据放到程序目录之外，取消下一行注释并改成你的路径
# export NETDISK_DATA_ROOT=/opt/netdisk-data

if ! node -e "require('better-sqlite3')" >/dev/null 2>&1; then
  echo "依赖未就绪，请先执行 ./install.sh"
  exit 1
fi

DAEMON=0
case "${1:-}" in
  -d|--daemon) DAEMON=1 ;;
esac

IP=$(hostname -I 2>/dev/null | awk '{print $1}')
[ -z "$IP" ] && IP=$(ip -4 addr show 2>/dev/null | grep -oE '([0-9]{1,3}\.){3}[0-9]{1,3}' | grep -v '^127\.' | head -1)
[ -z "$IP" ] && IP="服务器IP"

echo "=========================================="
echo "  局域网网盘"
echo "=========================================="
echo "本机访问：   http://localhost:$PORT"
echo "局域网访问： http://$IP:$PORT"
echo "数据目录：   ${NETDISK_DATA_ROOT:-$(pwd)}"
echo "停止服务：   ./stop.sh  或  Ctrl+C"
echo "=========================================="

if [ "$DAEMON" -eq 1 ]; then
  mkdir -p logs
  nohup node server.js > logs/netdisk.log 2>&1 &
  echo $! > netdisk.pid
  echo "已后台启动，PID $(cat netdisk.pid)，日志：logs/netdisk.log"
else
  exec node server.js
fi
