#!/usr/bin/env bash
# Builds video/hookradar-demo.mp4 from the recorded clips (out/clips) and any voiceover files
# 1.wav … 6.wav (or .mp3/.m4a) in this folder. Without voice files it uses the script's timings
# and a silent track, so you can preview now.
#   AUDIO_DIR=/path   look for N.wav there instead
#   OUT_FILE=/path    write the mp4 somewhere else
set -euo pipefail
cd "$(dirname "$0")"
command -v ffmpeg >/dev/null && command -v ffprobe >/dev/null || { echo "need ffmpeg + ffprobe"; exit 1; }
for n in 1 2 3 4 5 6; do
  f=""; for e in wav mp3 m4a; do [[ -f "${AUDIO_DIR:-.}/$n.$e" ]] && { f="${AUDIO_DIR:-.}/$n.$e"; break; }; done
  if [[ -n "$f" ]]; then printf "  voice %s: %ss\n" "$n" "$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$f")"; else echo "  voice $n: none (script timing, silent)"; fi
done
nice -n 10 node lib/build.mjs
