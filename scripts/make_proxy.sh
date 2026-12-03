#!/bin/zsh
# 使用 Apple Silicon 硬件加速 (h264_videotoolbox) 极速生成密集关键帧审片代理 MP4
# 用法: ./scripts/make_proxy.sh <源视频.mp4> <输出路径.mp4>

set -euo pipefail

if [ $# -lt 2 ]; then
  echo "用法: $0 <源视频路径> <输出MP4路径>"
  exit 1
fi

SRC="$1"
OUT_PATH="$2"
FFMPEG="${FFMPEG_BIN:-$(command -v ffmpeg || true)}"

if [ -z "$FFMPEG" ] || [ ! -x "$FFMPEG" ]; then
  echo "错误: 未找到 ffmpeg，请先安装 ffmpeg (例如 brew install ffmpeg) 或设置 FFMPEG_BIN 环境变量。"
  exit 1
fi

mkdir -p "$(dirname "$OUT_PATH")"

echo "⚡ 正在生成每 0.5 秒关键帧的极速审片代理..."
"$FFMPEG" -hide_banner -loglevel warning -y \
  -i "$SRC" \
  -vf "scale=540:-2,fps=30" \
  -c:v h264_videotoolbox -b:v 1800k -g 15 -pix_fmt yuv420p \
  -c:a aac -b:a 128k -ar 48000 -ac 2 \
  -movflags +faststart \
  "$OUT_PATH"

echo "✅ 完成: $OUT_PATH"
