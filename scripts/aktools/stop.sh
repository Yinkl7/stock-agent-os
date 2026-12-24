#!/usr/bin/env bash
set -euo pipefail

runtime_dir="${AKTOOLS_RUNTIME_DIR:-${PWD}/.runtime/aktools}"
pid_file="${AKTOOLS_PID_FILE:-${runtime_dir}/aktools.pid}"

if [[ ! -f "$pid_file" ]]; then
  echo 'AKTools 未运行'
  exit 0
fi

pid="$(cat "$pid_file" 2>/dev/null || true)"
is_owner() {
  [[ "$pid" =~ ^[1-9][0-9]*$ && -s "$pid_file.owner" ]] &&
    [[ "$(LC_ALL=C ps -ww -p "$pid" -o pid=,lstart=,command= 2>/dev/null)" == "$(cat "$pid_file.owner")" ]]
}

if ! is_owner; then
  rm -f "$pid_file" "$pid_file.owner"
  echo 'AKTools PID 记录已失效，已清理，未向进程发送信号'
  exit 0
fi

if kill -0 "$pid" 2>/dev/null; then
  kill -TERM "$pid" 2>/dev/null || true
  for _ in {1..50}; do
    kill -0 "$pid" 2>/dev/null || break
    process_state="$(ps -o stat= -p "$pid" 2>/dev/null | tr -d '[:space:]' || true)"
    [[ "$process_state" == Z* ]] && break
    sleep 0.1
  done
  process_state="$(ps -o stat= -p "$pid" 2>/dev/null | tr -d '[:space:]' || true)"
  if [[ "$process_state" != Z* ]] && is_owner; then
    kill -KILL "$pid"
  fi
fi

rm -f "$pid_file" "$pid_file.owner"
echo "AKTools 已停止：pid=${pid}"
