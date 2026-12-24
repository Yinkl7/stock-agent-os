#!/usr/bin/env bash
set -euo pipefail

host='127.0.0.1'
port="${AKTOOLS_PORT:-8080}"
timeout_seconds="${AKTOOLS_HEALTH_TIMEOUT_SECONDS:-3}"
interface_name='stock_zh_a_hist_em'
url="http://${host}:${port}/api/interfaces?q=${interface_name}"

if ! command -v curl >/dev/null 2>&1; then
  echo '健康检查失败：找不到 curl' >&2
  exit 1
fi

body="$(curl --fail --silent --show-error --max-time "$timeout_seconds" "$url")" || {
  echo "健康检查失败：无法访问 ${url}" >&2
  exit 1
}

if ! grep -Fq "$interface_name" <<<"$body"; then
  echo "健康检查失败：接口目录中没有 ${interface_name}" >&2
  exit 1
fi

echo "AKTools 健康检查通过：${url}"
