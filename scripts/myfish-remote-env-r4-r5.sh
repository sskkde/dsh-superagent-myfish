#!/usr/bin/env bash
# Bounded R4/R5 remote helper: only manifest-bound run paths and listed process identities.
# No SSH/network, installs, deploys, profile access, broad process discovery or wildcard deletion.
set -euo pipefail

RUN_RE='^r4r5-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$'
PHASE_RE='^(preflight|create|stop|cleanup)$'
MANIFEST=''
PHASE=''
EXECUTE=0

usage() { echo 'usage: myfish-remote-env-r4-r5.sh --manifest <path> --phase preflight|create|stop|cleanup [--execute]' >&2; }
die() { echo "myfish-remote-env-r4-r5: $*" >&2; exit 1; }

while (($#)); do
  case "$1" in
    --manifest) (($# >= 2)) || { usage; die 'missing --manifest value'; }; MANIFEST="$2"; shift 2 ;;
    --phase) (($# >= 2)) || { usage; die 'missing --phase value'; }; PHASE="$2"; shift 2 ;;
    --execute) EXECUTE=1; shift ;;
    *) usage; die 'unknown argument' ;;
  esac
done
[[ -n "$MANIFEST" && -f "$MANIFEST" ]] || { usage; die 'manifest is missing or unreadable'; }
[[ "$PHASE" =~ $PHASE_RE ]] || { usage; die 'phase is missing or unknown'; }
if ((EXECUTE == 1)) && [[ "$PHASE" != cleanup ]]; then die '--execute is only valid for cleanup'; fi

# One file read, one JSON parse. Only the fields needed by this helper leave Node;
# all other manifest values (including credentials) remain unprinted and unused.
MANIFEST_DATA="$(node - "$MANIFEST" 2>/dev/null <<'NODE'
const fs = require('node:fs')
const path = require('node:path')
try {
  const doc = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
  const run = doc?.run_id
  const rootRaw = doc?.target?.isolated_root
  const clean = doc?.cleanup ?? {}
  const paths = clean.paths ?? []
  const createPaths = clean.create_paths === undefined ? null : clean.create_paths
  const processes = clean.processes ?? []
  const safeText = value => typeof value === 'string' && value.length > 0 && !/[\0\r\n]/.test(value)
  const within = (root, target) => { const rel = path.relative(root, target); return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) }
  if (typeof run !== 'string' || !/^r4r5-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/.test(run)) process.exit(3)
  if (!safeText(rootRaw) || !path.isAbsolute(rootRaw)) process.exit(4)
  const root = path.resolve(rootRaw)
  if (!Array.isArray(paths) || (createPaths !== null && !Array.isArray(createPaths)) || !Array.isArray(processes)) process.exit(5)
  const validatePaths = list => list.every(item => {
    if (!safeText(item) || !path.isAbsolute(item)) return false
    const target = path.resolve(item)
    return within(root, target) && target.includes(run)
  })
  if (!validatePaths(paths) || (createPaths !== null && !validatePaths(createPaths))) process.exit(6)
  const normalizedProcesses = processes.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) process.exit(7)
    const pid = Number(item.pid)
    const starttime = String(item.starttime ?? '')
    const uid = String(item.uid ?? '')
    const cwd = item.cwd
    if (!Number.isSafeInteger(pid) || pid <= 1 || !/^[0-9]+$/.test(starttime) || !/^[0-9]+$/.test(uid) || !safeText(cwd) || !path.isAbsolute(cwd)) process.exit(8)
    const resolvedCwd = path.resolve(cwd)
    if (!within(root, resolvedCwd) || !resolvedCwd.includes(run)) process.exit(9)
    return { pid, starttime, uid, cwd: resolvedCwd }
  })
  process.stdout.write(JSON.stringify({ run_id: run, isolated_root: root, cleanup_paths: paths.map(value => path.resolve(value)),
    create_paths: createPaths === null ? null : createPaths.map(value => path.resolve(value)), processes: normalizedProcesses }))
} catch { process.exit(2) }
NODE
)" || die 'manifest JSON/binding validation failed'
[[ -n "$MANIFEST_DATA" ]] || die 'manifest JSON/binding validation failed'

manifest_string() {
  node -e 'const d=JSON.parse(require("node:fs").readFileSync(0,"utf8")); const v=d[process.argv[1]]; if(typeof v!=="string")process.exit(2); process.stdout.write(v)' "$1" <<<"$MANIFEST_DATA"
}
manifest_array_lines() {
  node -e 'const d=JSON.parse(require("node:fs").readFileSync(0,"utf8")); const v=d[process.argv[1]]; if(!Array.isArray(v))process.exit(2); for(const x of v)process.stdout.write(JSON.stringify(x)+"\n")' "$1" <<<"$MANIFEST_DATA"
}
RUN_ID="$(manifest_string run_id)" || die 'manifest run_id unavailable'
ROOT="$(manifest_string isolated_root)" || die 'manifest isolated_root unavailable'
[[ "$RUN_ID" =~ $RUN_RE ]] || die 'manifest run_id is invalid'
[[ "$ROOT" = /* ]] || die 'isolated_root is not absolute'

path_has_symlink_component() {
  local path="$1" current='/' part
  local -a parts=()
  IFS='/' read -r -a parts <<< "${path#/}"
  for part in "${parts[@]}"; do
    [[ -n "$part" ]] || continue
    current="${current%/}/$part"
    [[ ! -L "$current" ]] || return 0
  done
  return 1
}

check_no_symlink_ancestors() {
  local path="$1" include_leaf="${2:-1}" probe
  probe="$path"
  if [[ "$include_leaf" == 0 ]]; then probe="$(dirname -- "$path")"; fi
  if path_has_symlink_component "$probe"; then die 'refusing a path with a symlink component'; fi
}

root_exists() { [[ -d "$ROOT" && ! -L "$ROOT" ]]; }

case "$PHASE" in
  preflight)
    if [[ -e "$ROOT" || -L "$ROOT" ]]; then ROOT_EXISTS=true; else ROOT_EXISTS=false; fi
    check_no_symlink_ancestors "$ROOT" 1
    DF_TARGET="$ROOT"
    while [[ ! -e "$DF_TARGET" ]]; do
      PARENT="$(dirname -- "$DF_TARGET")"
      [[ "$PARENT" != "$DF_TARGET" ]] || break
      DF_TARGET="$PARENT"
    done
    [[ -e "$DF_TARGET" ]] || die 'cannot find an existing filesystem ancestor for isolated_root'
    AVAILABLE_BYTES="$(awk '/^MemAvailable:[[:space:]]+[0-9]+[[:space:]]+kB$/ {print $2 * 1024; found=1} END {if(!found) exit 1}' /proc/meminfo)" || die 'MemAvailable is unavailable'
    echo "HOSTNAME $(hostname)"
    echo "UNAME $(uname -a)"
    echo 'DF_BYTES_BEGIN'
    df -B1 -P -- "$DF_TARGET"
    echo 'DF_BYTES_END'
    echo "MEM_AVAILABLE_BYTES $AVAILABLE_BYTES"
    echo "NODE_VERSION $(node -v)"
    echo "ISOLATED_ROOT_EXISTS $ROOT_EXISTS"
    ;;

  create)
    if [[ "$MANIFEST_DATA" == *'"create_paths":null'* ]]; then
      DIRS=("$ROOT/home" "$ROOT/ev" "$ROOT/logs" "$ROOT/control" "$ROOT/tmp")
    else
      mapfile -t CREATE_ROWS < <(manifest_array_lines create_paths)
      DIRS=()
      for row in "${CREATE_ROWS[@]}"; do
        DIRS+=("$(node -e 'process.stdout.write(JSON.parse(process.argv[1]))' "$row")")
      done
    fi
    ((${#DIRS[@]} > 0)) || { echo 'CREATE no paths configured'; exit 0; }
    # The root may be created only when it is itself an exact create_paths entry.
    if [[ ! -d "$ROOT" ]]; then
      [[ ! -L "$ROOT" ]] || die 'isolated_root is a symlink'
      found_root=0
      for dir in "${DIRS[@]}"; do [[ "$dir" = "$ROOT" ]] && found_root=1; done
      ((found_root == 1)) || die 'isolated_root is missing and is not an exact create_paths entry'
      [[ -d "$(dirname -- "$ROOT")" ]] || die 'isolated_root parent must already exist'
      check_no_symlink_ancestors "$ROOT" 0
    fi
    for dir in "${DIRS[@]}"; do
      [[ "$dir" = "$ROOT" || "$dir" = "$ROOT/"* ]] || die 'create path escaped isolated_root'
      [[ "$dir" == *"$RUN_ID"* ]] || die 'create path does not contain RUN_ID'
      check_no_symlink_ancestors "$dir" 1
      parent="$(dirname -- "$dir")"
      while [[ "$parent" != "$ROOT" && "$parent" = "$ROOT/"* ]]; do
        if [[ ! -d "$parent" ]]; then
          listed=0
          for candidate in "${DIRS[@]}"; do [[ "$candidate" = "$parent" ]] && listed=1; done
          ((listed == 1)) || die 'create path has an unlisted missing parent'
        fi
        parent="$(dirname -- "$parent")"
      done
    done
    # Create shallow-to-deep so mkdir -p cannot introduce unlisted missing parents.
    mapfile -t SORTED_DIRS < <(printf '%s\n' "${DIRS[@]}" | awk '{ n=split($0,a,"/"); print n "\t" $0 }' | sort -n | cut -f2-)
    for dir in "${SORTED_DIRS[@]}"; do
      mkdir -p -- "$dir"
      [[ -d "$dir" && ! -L "$dir" ]] || die 'create target is not a real directory'
      chmod 700 -- "$dir"
      echo "CREATE_DONE $dir mode=0700"
    done
    ;;

  stop)
    mapfile -t PROCESS_ROWS < <(manifest_array_lines processes)
    if ((${#PROCESS_ROWS[@]} == 0)); then echo 'STOP no listed processes'; exit 0; fi
    stop_failures=0
    proc_starttime() {
      local raw tail
      raw="$(<"/proc/$1/stat")" 2>/dev/null || return 1
      tail="${raw##*) }"
      local -a fields=()
      read -r -a fields <<< "$tail"
      [[ "${fields[19]:-}" =~ ^[0-9]+$ ]] || return 1
      printf '%s' "${fields[19]}"
    }
    identity_matches() {
      local pid="$1" expected_start="$2" expected_uid="$3" expected_cwd="$4" current_start current_uid current_cwd
      [[ -d "/proc/$pid" ]] || return 1
      current_start="$(proc_starttime "$pid" 2>/dev/null)" || return 1
      current_uid="$(stat -c '%u' "/proc/$pid" 2>/dev/null)" || return 1
      current_cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null)" || return 1
      [[ "$current_start" = "$expected_start" && "$current_uid" = "$expected_uid" && "$current_cwd" = "$expected_cwd" ]]
    }
    for row in "${PROCESS_ROWS[@]}"; do
      pid="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).pid))' "$row")"
      start="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).starttime))' "$row")"
      uid="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).uid))' "$row")"
      cwd="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).cwd)' "$row")"
      if ! identity_matches "$pid" "$start" "$uid" "$cwd"; then
        echo "STOP_REFUSED pid=$pid reason=identity_mismatch"
        stop_failures=$((stop_failures + 1))
        continue
      fi
      if ! kill -TERM "$pid" 2>/dev/null; then
        echo "STOP_FAILED pid=$pid signal=TERM"
        stop_failures=$((stop_failures + 1))
        continue
      fi
      sleep 1
      if [[ ! -d "/proc/$pid" ]]; then
        echo "STOP_DONE pid=$pid"
        continue
      fi
      if ! identity_matches "$pid" "$start" "$uid" "$cwd"; then
        echo "STOP_REFUSED pid=$pid reason=identity_changed_after_TERM"
        stop_failures=$((stop_failures + 1))
        continue
      fi
      if ! kill -KILL "$pid" 2>/dev/null; then
        echo "STOP_FAILED pid=$pid signal=KILL"
        stop_failures=$((stop_failures + 1))
        continue
      fi
      sleep 0.1
      if [[ ! -d "/proc/$pid" ]]; then
        echo "STOP_DONE pid=$pid"
      elif identity_matches "$pid" "$start" "$uid" "$cwd"; then
        echo "STOP_FAILED pid=$pid reason=still_running"
        stop_failures=$((stop_failures + 1))
      else
        echo "STOP_REFUSED pid=$pid reason=identity_changed_after_KILL"
        stop_failures=$((stop_failures + 1))
      fi
    done
    ((stop_failures == 0)) || exit 1
    ;;

  cleanup)
    root_exists || die 'isolated_root must exist to preserve cleanup-shell.json'
    mapfile -t CLEANUP_ROWS < <(manifest_array_lines cleanup_paths)
    declare -a RESULT_ARGS=()
    cleanup_failures=0
    for row in "${CLEANUP_ROWS[@]}"; do
      target="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]))' "$row")"
      if ((EXECUTE == 0)); then
        echo "CLEANUP_PLANNED $target status=pending"
        RESULT_ARGS+=("$target" pending dry_run)
        continue
      fi
      # The root itself holds counters and this cleanup receipt; retain it rather than destroy evidence.
      if [[ "$target" = "$ROOT" ]]; then
        echo "CLEANUP_FAILED $target status=pending reason=evidence_root_retained"
        RESULT_ARGS+=("$target" failed evidence_root_retained)
        cleanup_failures=$((cleanup_failures + 1))
        continue
      fi
      check_no_symlink_ancestors "$target" 0
      if [[ ! -e "$target" && ! -L "$target" ]]; then
        echo "CLEANUP_DONE $target status=done reason=already_absent"
        RESULT_ARGS+=("$target" done already_absent)
        continue
      fi
      if [[ -L "$target" || -f "$target" ]]; then
        if rm -f -- "$target"; then RESULT_ARGS+=("$target" done removed); echo "CLEANUP_DONE $target status=done"
        else RESULT_ARGS+=("$target" failed remove_failed); echo "CLEANUP_FAILED $target status=pending reason=remove_failed"; cleanup_failures=$((cleanup_failures + 1)); fi
      elif [[ -d "$target" ]]; then
        if rm -r -- "$target"; then RESULT_ARGS+=("$target" done removed); echo "CLEANUP_DONE $target status=done"
        else RESULT_ARGS+=("$target" failed remove_failed); echo "CLEANUP_FAILED $target status=pending reason=remove_failed"; cleanup_failures=$((cleanup_failures + 1)); fi
      else
        RESULT_ARGS+=("$target" failed unsupported_file_type); echo "CLEANUP_FAILED $target status=pending reason=unsupported_file_type"; cleanup_failures=$((cleanup_failures + 1))
      fi
    done
    RESULTS_JSON="$(node -e '
      const a=process.argv.slice(1); const out=[];
      for(let i=0;i<a.length;i+=3) out.push({path:a[i],status:a[i+1],...(a[i+2]==="removed"||a[i+2]==="already_absent"?{}:{reason:a[i+2]})});
      process.stdout.write(JSON.stringify(out));
    ' "${RESULT_ARGS[@]}")"
    if ((EXECUTE == 1 && cleanup_failures == 0)); then RELEASED=true; STATUS=done
    else RELEASED=false; STATUS=pending; fi
    ROOT="$ROOT" RUN_ID="$RUN_ID" EXECUTE="$EXECUTE" RELEASED="$RELEASED" STATUS="$STATUS" RESULTS_JSON="$RESULTS_JSON" node -e '
      const fs=require("node:fs"), path=require("node:path");
      const file=path.join(process.env.ROOT,"cleanup-shell.json");
      const doc={run_id:process.env.RUN_ID,at:new Date().toISOString(),execute:process.env.EXECUTE==="1",status:process.env.STATUS,
        released:process.env.RELEASED==="true",paths:JSON.parse(process.env.RESULTS_JSON)};
      const tmp=file+".tmp-"+process.pid;
      try { fs.writeFileSync(tmp,JSON.stringify(doc,null,2)+"\n",{mode:0o600,flag:"wx"}); fs.chmodSync(tmp,0o600); fs.renameSync(tmp,file); }
      catch { try{fs.rmSync(tmp,{force:true})}catch{}; process.exit(2); }
    ' || die 'could not atomically write cleanup-shell.json'
    echo "CLEANUP_RECEIPT $ROOT/cleanup-shell.json status=$STATUS released=$RELEASED"
    ((cleanup_failures == 0)) || exit 1
    ;;
esac
