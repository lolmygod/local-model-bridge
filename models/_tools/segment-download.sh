#!/usr/bin/env bash
# 分段并行下载器（curl + Range，可断点续传）
# 用法: segment-download.sh <url> <输出路径> <总字节数> [段数] [并发] [期望SHA256]
# 说明: 段文件留在 <输出>.parts/ 里；全部段完整后合并并校验，校验通过才删除段目录。
#       中途失败/中断后重跑同一条命令即可续传。MSYS 路径转换已禁用，避免 -r 参数被改写。
export MSYS_NO_PATHCONV=1

set -u
URL="$1"; OUT="$2"; TOTAL="$3"; SEGS="${4:-8}"; CONC="${5:-4}"; WANT_SHA="${6:-}"

PART_DIR="${OUT}.parts"
mkdir -p "$PART_DIR"
SEG=$(( (TOTAL + SEGS - 1) / SEGS ))

log() { printf '%s %s\n' "$(date '+%H:%M:%S')" "$*"; }

fetch_one() {
  local i="$1"
  local base=$(( i * SEG ))
  local end=$(( base + SEG - 1 ))
  [ "$end" -ge "$TOTAL" ] && end=$(( TOTAL - 1 ))
  local want=$(( end - base + 1 ))
  local f="${PART_DIR}/part.$(printf '%03d' "$i")"

  local have=0
  [ -f "$f" ] && have=$(stat -c %s "$f" 2>/dev/null || echo 0)
  if [ "$have" -eq "$want" ]; then log "[skip] part $i 已完整"; return 0; fi

  local attempt=0
  while [ "$attempt" -lt 60 ]; do
    attempt=$(( attempt + 1 ))
    have=$(stat -c %s "$f" 2>/dev/null || echo 0)
    curl -s --ssl-no-revoke -L --max-time 1800 \
         -r "$(( base + have ))-${end}" "$URL" >> "$f" 2>/dev/null
    have=$(stat -c %s "$f" 2>/dev/null || echo 0)
    if [ "$have" -eq "$want" ]; then
      log "[ok]   part $i ($want bytes, 第 $attempt 次)"
      return 0
    fi
    # 追加过多（服务端返回整文件等异常）就重来这一段
    if [ "$have" -gt "$want" ]; then log "[warn] part $i 超长 $have/$want，重置"; rm -f "$f"; fi
    sleep 2
  done
  log "[FAIL] part $i"
  return 1
}

log "开始下载：$TOTAL bytes / $SEGS 段 / 并发 $CONC"
pids=""
failed=0
for (( i=0; i<SEGS; i++ )); do
  fetch_one "$i" &
  pids="$pids $!"
  while [ "$(jobs -rp | wc -l)" -ge "$CONC" ]; do sleep 1; done
done
for p in $pids; do wait "$p" || failed=1; done
[ "$failed" -ne 0 ] && { log "存在失败段，重跑本命令可续传"; exit 1; }

log "合并分段…"
: > "${OUT}.merging"
for (( i=0; i<SEGS; i++ )); do
  cat "${PART_DIR}/part.$(printf '%03d' "$i")" >> "${OUT}.merging"
done
mv -f "${OUT}.merging" "$OUT"
log "合并完成：$(stat -c %s "$OUT") bytes"

if [ -n "$WANT_SHA" ]; then
  log "校验 SHA256…"
  GOT=$(sha256sum "$OUT" | cut -d' ' -f1)
  if [ "$GOT" != "$WANT_SHA" ]; then
    log "[FAIL] SHA256 不符：得到 $GOT，期望 $WANT_SHA"
    exit 2
  fi
  log "[ok]   SHA256 一致：$GOT"
fi

rm -rf "$PART_DIR"
log "全部完成：$OUT"
