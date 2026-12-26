#!/usr/bin/env bash
# Run serially on a disposable Linux test computer, from the checkout root. Never on the installed Mac.
set -eu
umask 022
out=${1:?give an output directory}; shift
export TMPDIR=${TMPDIR:?use a short private TMPDIR}
for mode in profile counts; do
 dir="$out/$mode"; mkdir -p "$dir"
 for n in "$@"; do
  args=(); flags=(); if [[ $mode = profile ]]; then flags=(--cpu-prof "--cpu-prof-dir=$dir"); else args=(--counts-only); fi
  uptime
  nice -n 10 taskset -c 0-7 timeout 150 node "${flags[@]}" --expose-gc --import tsx tests/perf/populated-control.ts "$n" "$dir" "${args[@]}" >"$dir/log$n" 2>&1 || { cat "$dir/log$n"; exit 1; }
  cat "$dir/log$n"; test -s "$dir/$n.json"
  if [[ $mode = profile ]]; then node tests/perf/control-profile.mjs "$dir" "$n"; fi
 done
done
