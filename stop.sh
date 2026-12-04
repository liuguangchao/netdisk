#!/usr/bin/env bash
# 停止后台运行的网盘（对应 ./start.sh -d）
cd "$(dirname "$0")"

if [ -f netdisk.pid ]; then
  PID=$(cat netdisk.pid)
  if kill -0 "$PID" 2>/dev/null; then
    kill "$PID" && echo "已停止网盘，PID $PID"
  else
    echo "进程 $PID 已不存在"
  fi
  rm -f netdisk.pid
else
  if pkill -f "node server.js" 2>/dev/null; then
    echo "已停止 node server.js"
  else
    echo "未找到运行中的网盘进程"
  fi
fi
