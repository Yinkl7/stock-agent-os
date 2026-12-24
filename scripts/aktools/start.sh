#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
runtime_dir="${AKTOOLS_RUNTIME_DIR:-${PWD}/.runtime/aktools}"
pid_file="${AKTOOLS_PID_FILE:-${runtime_dir}/aktools.pid}"
# AKTools 自身按日轮转；Uvicorn 的标准输出单独追加到同一目录。
export AKTOOLS_LOG_DIR="${AKTOOLS_LOG_DIR:-${PWD}/log}"
log_file="${AKTOOLS_LOG_FILE:-${AKTOOLS_LOG_DIR}/aktools.log}"
python="${AKTOOLS_PYTHON:-python}"
export AKTOOLS_HOST=127.0.0.1
port="${AKTOOLS_PORT:-8080}"
attempts="${AKTOOLS_HEALTH_ATTEMPTS:-150}"
interval_ms="${AKTOOLS_HEALTH_INTERVAL_MS:-200}"
sleep_seconds="$(printf '0.%03d' "$interval_ms")"

mkdir -p "$runtime_dir" "$(dirname "$pid_file")" "$AKTOOLS_LOG_DIR" "$(dirname "$log_file")"

if [[ -f "$pid_file" ]]; then
  existing_pid="$(cat "$pid_file" 2>/dev/null || true)"
  if [[ "$existing_pid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$existing_pid" 2>/dev/null; then
    if [[ ! -s "$pid_file.owner" || "$(LC_ALL=C ps -ww -p "$existing_pid" -o pid=,lstart=,command=)" != "$(cat "$pid_file.owner")" ]]; then
      echo '启动失败：PID 与服务身份不匹配，请先运行 stop.sh 清理过期记录' >&2
      exit 1
    fi
    if AKTOOLS_PORT="$port" bash "$script_dir/health.sh" >/dev/null 2>&1; then
      echo "AKTools 已在运行：pid=${existing_pid} port=${port}"
      exit 0
    fi
    echo "启动失败：已有服务健康检查失败，日志见 $log_file" >&2
    exit 1
  fi
  rm -f "$pid_file" "$pid_file.owner"
fi

if [[ "$python" == */* ]]; then
  [[ -x "$python" ]] || { echo "启动失败：Python 不可执行 ${python}" >&2; exit 1; }
else
  command -v "$python" >/dev/null 2>&1 || { echo "启动失败：找不到 Python ${python}" >&2; exit 1; }
fi

if ! "$python" -c 'import importlib.util, sys; sys.exit(not all(importlib.util.find_spec(m) for m in ("aktools", "uvicorn")))' >/dev/null 2>&1; then
  echo "启动失败：请检查当前 Python 环境中的 aktools 和 uvicorn" >&2
  exit 1
fi

export AKTOOLS_PORT="$port"
if [[ -n "${PYTHONPATH:-}" ]]; then
  export PYTHONPATH="$script_dir:$PYTHONPATH"
else
  export PYTHONPATH="$script_dir"
fi
if bash "$script_dir/health.sh" >/dev/null 2>&1; then
  echo "启动失败：端口 $port 已有其他 AKTools 服务" >&2
  exit 1
fi
# AKTools CLI 另起 uvicorn 子进程。直接启动同一应用，使 PID 就是监听进程。
nohup "$python" -m uvicorn aktools.main:app --host 127.0.0.1 --port "$port" </dev/null >>"$log_file" 2>&1 &
pid=$!
printf '%s\n' "$pid" >"$pid_file"

for ((attempt = 1; attempt <= attempts; attempt++)); do
  kill -0 "$pid" 2>/dev/null || break
  if bash "$script_dir/health.sh" >/dev/null 2>&1 && LC_ALL=C ps -ww -p "$pid" -o pid=,lstart=,command= >"$pid_file.owner"; then
    echo "AKTools 已启动：pid=${pid} host=127.0.0.1 port=${port} log=${log_file}"
    exit 0
  fi
  sleep "$sleep_seconds"
done

kill -TERM "$pid" 2>/dev/null || true
rm -f "$pid_file" "$pid_file.owner"
echo "启动失败：健康检查失败，日志见 ${log_file}" >&2
exit 1
