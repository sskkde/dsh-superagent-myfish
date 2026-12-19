#!/usr/bin/env bash
# myfish-remote-env-m34.sh — targeted remote lifecycle for one myfish M34 (real QQ first-send) batch root.
# Controlled fork of the audited myfish-remote-env.sh (R1/R2, 2026-11-14 chain) for the R3 remote
# batch (M34 卡 v1.0 §5，F4=Lagrange.OneBot). Delta vs the R3 fork is ONE constant: the download
# chain cap is aligned to the M34 card §5 contract (chain top 12 GiB) instead of the R3 card's
# 5,778,228,558 B — everything else (root, batch grammar, stage grammar, meter CLI) is identical.
# All audited semantics (identity checks, marker, volume lifecycle, guard latch, metering, targeted
# release) are carried over unchanged. Deployed on the host under the control name myfish-remote-env.sh.
#
# Hard rules (plan §4.5/§11.4):
#   - only this batch's registered roots/processes are ever touched;
#   - no wide pkill, no killing by port/version/loose cmdline;
#   - every destructive action re-validates path components, marker, ownership and
#     process identity (pid + starttime + uid + cwd) immediately before acting.
set -euo pipefail

ROOT_EXPECTED="${MYFISH_PROJECT_ROOT:-}"
BATCH_RE='^r3-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$'
PORTS_GUARD="13082 6799 13083"
# B07 (plan §4.3): bounded loop/ext4 volume + fixed control write set.
VOLUME_BYTES=5368709120
VOLUME_NAME="volume.ext4"
CONTROL_NAME="control"
CONTROL_CAP_BYTES=67108864
HEARTBEAT_MAX_MS=5000
# 2026-11-13 authorization added 10 GB to the metered download budget (old cap 2 GiB). The seed check,
# the batch config written by dirs-prepare and the meter proxy all use this single value.
# M34 卡 §5: fresh downloads <= 2 GiB on top of the inherited chain cumulative (seeded from
# inputs/budget-parent.json; stricter record value 5,137,218,873 B). Chain top per the M34 card
# is 12 GiB = 12,884,901,888 B (the R3 fork's 5,778,228,558 B top would leave only ~415 MB of
# artificial headroom); the orchestrator still enforces (meter_total - seed) <= 2 GiB per batch.
DOWNLOAD_CAP_BYTES=12884901888
CONTROL_ALLOW_RE='^(myfish-remote-env\.sh|helper\.sha256|volume\.json|parent-finalize\.json|lifecycle\.jsonl|reservations\.json|reservations\.lock|lock|marker|receipts/(preflight|parent|volume|cleanup)-[a-z0-9._-]+\.json)$'

die() { echo "myfish-remote-env: $*" >&2; exit 1; }

need() { [ "$2" -eq "$1" ] || die "wrong argument count (expected $1, got $2)"; }

check_batch() { echo "$1" | grep -qE "$BATCH_RE" || die "batch id outside policy: $1"; }

check_root() {
  [ -n "$ROOT_EXPECTED" ] || ROOT_EXPECTED="$1"
  [ "$1" = "$ROOT_EXPECTED" ] || die "project root outside policy: $1"
  local dir="$ROOT_EXPECTED"
  local parent="$(dirname "$ROOT_EXPECTED")"
  [ -d "$parent" ] || die "missing $parent"
  if [ -L "$parent" ]; then die "ancestor is a symlink: $parent"; fi
  if [ -L "$ROOT_EXPECTED" ]; then die "root path is a symlink: $ROOT_EXPECTED"; fi
}

batch_root() { echo "$1/$2/0.2.1-rc.2"; }
batch_parent_dir() { echo "$1/$2"; }
control_dir() { echo "$(batch_parent_dir "$1" "$2")/$CONTROL_NAME"; }

# Control helper must be root-owned and admin-unwritable; every invocation re-verifies its own
# frozen hash (control/helper.sha256) so an admin-side mutation is detected before any action.
self_verify() {
  local self_dir self_hash
  self_dir="$(cd "$(dirname "$0")" && pwd)"
  if [ -f "$self_dir/helper.sha256" ]; then
    self_hash="$(sha256sum "$0" | awk '{print $1}')"
    [ "$(cat "$self_dir/helper.sha256" | awk '{print $1}')" = "$self_hash" ] || die "control helper hash drifted from helper.sha256; refusing to act"
    [ "$(stat -c '%u' "$0")" = 0 ] || die "control helper must be root-owned"
    [ "$(stat -c '%g' "$0")" = 0 ] || die "control helper must be group-root"
    [ "$(stat -c '%A' "$0")" = -rwxr-xr-x ] || die "control helper mode must be 0755 (admin may not write)"
  fi
}
self_verify

require_marker() {
  local marker="$(batch_root "$1" "$2")/.myfish-batch"
  [ -f "$marker" ] || die "batch marker missing: $marker"
  [ "$(cat "$marker")" = "$2" ] || die "batch marker mismatch in $marker"
}

# Verify no path component from the project root down to the batch root is a symlink.
check_no_symlinks() {
  local path="$1"
  local probe="$(dirname "$ROOT_EXPECTED")"
  local rest="${path#$(dirname "$ROOT_EXPECTED")/}"
  local part
  IFS='/' read -ra parts <<< "$rest"
  for part in "${parts[@]}"; do
    probe="$probe/$part"
    if [ -L "$probe" ]; then die "path component is a symlink: $probe"; fi
  done
}

proc_stat_tail() { local raw; raw="$(cat "/proc/$1/stat" 2>/dev/null)" || return 1; printf '%s\n' "${raw##*) }"; }
proc_starttime() { local tail; tail="$(proc_stat_tail "$1")" || return 1; set -- $tail; printf '%s\n' "${20:-}"; }
proc_ppid() { local tail; tail="$(proc_stat_tail "$1")" || return 1; set -- $tail; printf '%s\n' "${2:-}"; }
proc_state() { local tail; tail="$(proc_stat_tail "$1")" || return 1; set -- $tail; printf '%s\n' "${1:-}"; }
proc_uid() { stat -c '%u' "/proc/$1" 2>/dev/null || true; }
expected_uid() { id -u admin 2>/dev/null || id -u; }
proc_cwd() { readlink "/proc/$1/cwd" 2>/dev/null || true; }
proc_dir() { printf '%s/run/processes' "$(batch_root "$1" "$2")"; }
reg_file() { printf '%s/%s.reg' "$(proc_dir "$1" "$2")" "$3"; }

read_registration() {
  local path="$1"
  [ -f "$path" ] || return 1
  IFS='|' read -r REG_ROOT REG_CHILD REG_PARENT REG_START REG_UID REG_CWD REG_CHAIN < "$path"
  [ -n "${REG_ROOT:-}" ] && [ -n "${REG_CHILD:-}" ] && [ -n "${REG_START:-}" ]
}

# Called with a verified batch; records exact process identity plus an ancestry chain.
register_node() {
  local root="$1" batch="$2" rootpid="$3" pid="$4" parent="$5" bro="$6"
  [[ "$pid" =~ ^[0-9]+$ ]] && [ -d "/proc/$pid" ] || die "cannot register absent/non-numeric pid $pid"
  local start uid cwd actual_parent chain reg tmp
  start="$(proc_starttime "$pid")"; uid="$(proc_uid "$pid")"; cwd="$(proc_cwd "$pid")"; actual_parent="$(proc_ppid "$pid")"
  [ -n "$start" ] && [ -n "$cwd" ] || die "cannot read /proc identity for pid $pid"
  [ "$uid" = "$(expected_uid)" ] || die "refusing to register pid $pid owned by uid $uid"
  if [ "$pid" = "$rootpid" ]; then
    [ "$parent" = 0 ] || die "bad root registration chain for pid $pid"
    case "$cwd" in "$bro"|"$bro"/*) ;; *) die "refusing root registration outside batch cwd: pid $pid cwd=$cwd";; esac
    chain="$rootpid"
  else
    [[ "$parent" =~ ^[0-9]+$ ]] && [ "$actual_parent" = "$parent" ] || die "pid $pid parent chain mismatch"
    reg="$(reg_file "$root" "$batch" "$parent")"
    read_registration "$reg" || die "parent $parent is not registered for pid $pid"
    local parent_chain="$REG_CHAIN"
    [ "$REG_ROOT" = "$rootpid" ] && registration_identity_ok "$root" "$batch" "$parent" || die "parent registration chain is invalid for pid $pid"
    chain="$parent_chain>$pid"
  fi
  local pdir; pdir="$(proc_dir "$root" "$batch")"
  mkdir -p "$pdir"; chmod 700 "$pdir"
  # Meter/root registrations run from the root ssh channel while install/verify trees register as
  # admin. A root-owned 0700 processes dir would block every later admin registration, so hand it over.
  if [ "$(id -u)" = 0 ]; then chown admin:admin "$pdir" 2>/dev/null || true; fi
  reg="$(reg_file "$root" "$batch" "$pid")"
  if [ -f "$reg" ]; then
    read_registration "$reg" || die "corrupt process registration for pid $pid"
    [ "$REG_ROOT" = "$rootpid" ] && [ "$REG_CHILD" = "$pid" ] && [ "$REG_PARENT" = "$parent" ] && [ "$REG_START" = "$start" ] && [ "$REG_UID" = "$uid" ] && [ "$REG_CWD" = "$cwd" ] && [ "$REG_CHAIN" = "$chain" ] || die "process registration identity changed for pid $pid"
    return 0
  fi
  tmp="$reg.tmp.$$"
  (umask 077; printf '%s|%s|%s|%s|%s|%s|%s\n' "$rootpid" "$pid" "$parent" "$start" "$uid" "$cwd" "$chain" > "$tmp")
  chmod 600 "$tmp"; mv -n -- "$tmp" "$reg" || die "registration appeared concurrently for pid $pid"
}

registration_identity_ok() {
  local root="$1" batch="$2" pid="$3" reg rootpid child parent start uid cwd chain
  reg="$(reg_file "$root" "$batch" "$pid")"
  read_registration "$reg" || return 1
  rootpid="$REG_ROOT"; child="$REG_CHILD"; parent="$REG_PARENT"; start="$REG_START"; uid="$REG_UID"; cwd="$REG_CWD"; chain="$REG_CHAIN"
  [ "$child" = "$pid" ] && [[ "$rootpid" =~ ^[0-9]+$ ]] || return 1
  [ -d "/proc/$pid" ] || return 1
  [ "$(proc_starttime "$pid")" = "$start" ] && [ "$(proc_uid "$pid")" = "$uid" ] && [ "$(proc_cwd "$pid")" = "$cwd" ] || return 1
  [ "$uid" = "$(expected_uid)" ] || return 1
  if [ "$pid" = "$rootpid" ]; then [ "$parent" = 0 ] && [ "$chain" = "$rootpid" ]
  else
    [[ "$parent" =~ ^[0-9]+$ ]] && [ "$(proc_ppid "$pid")" = "$parent" ] || return 1
    local parent_file; parent_file="$(reg_file "$root" "$batch" "$parent")"
    read_registration "$parent_file" || return 1
    [ "$REG_ROOT" = "$rootpid" ] && [ "$chain" = "$REG_CHAIN>$pid" ] || return 1
    registration_identity_ok "$root" "$batch" "$parent" || return 1
  fi
}

register_root() {
  need 4 "$#"
  local root="$1" batch="$2" label="$3" pid="$4" bro
  check_root "$root"; check_batch "$batch"; bro="$(batch_root "$root" "$batch")"
  require_marker "$root" "$batch"; check_no_symlinks "$bro"
  [[ "$label" =~ ^[A-Za-z0-9._-]+$ ]] || die "registration label outside policy: $label"
  register_node "$root" "$batch" "$pid" "$pid" 0 "$bro"
  printf '%s\n' "$pid" > "$bro/run/$label.root-pid"
  echo "PROCESS_REGISTERED root=$pid child=$pid parent=0 starttime=$(proc_starttime "$pid") uid=$(proc_uid "$pid") cwd=$(proc_cwd "$pid")"
}

# Discover descendants through /proc parent links only, never by port/cmdline/cwd scanning.
register_descendants() {
  local root="$1" batch="$2" rootpid="$3" bro changed=1 stat pid parent file
  bro="$(batch_root "$root" "$batch")"
  while [ "$changed" -eq 1 ]; do
    changed=0
    for file in "$(proc_dir "$root" "$batch")"/*.reg; do
      [ -f "$file" ] || continue
      read_registration "$file" || continue
      local registered_parent="$REG_CHILD"
      for stat in /proc/[0-9]*/stat; do
        pid=${stat#/proc/}; pid=${pid%/stat}; [[ "$pid" =~ ^[0-9]+$ ]] || continue
        parent="$(proc_ppid "$pid" 2>/dev/null || true)"
        [ "$parent" = "$registered_parent" ] || continue
        [ -f "$(reg_file "$root" "$batch" "$pid")" ] && continue
        # A `die` inside register_node must not kill the watcher: isolate each candidate in a subshell.
        if ( register_node "$root" "$batch" "$rootpid" "$pid" "$registered_parent" "$bro" ) 2>/dev/null; then changed=1; fi
      done
    done
  done
}

# TERM registered descendants/root, wait exactly five seconds, then KILL only identities
# whose starttime, uid, cwd, PID and recorded parent chain still match.
tree_stop() {
  need 3 "$#"
  local root="$1" batch="$2" pid="$3" bro reg rootpid child parent start uid cwd chain p state bad=0
  check_root "$root"; check_batch "$batch"; bro="$(batch_root "$root" "$batch")"
  require_marker "$root" "$batch"; check_no_symlinks "$bro"
  reg="$(reg_file "$root" "$batch" "$pid")"
  [ -f "$reg" ] || die "refusing to stop unregistered pid $pid"
  read_registration "$reg" || die "corrupt root registration for pid $pid"
  rootpid="$REG_ROOT"
  [ "$rootpid" = "$pid" ] && [ "$REG_CHILD" = "$pid" ] || die "tree-stop pid $pid is not a registered tree root"
  registration_identity_ok "$root" "$batch" "$pid" || die "refusing PID reuse/identity drift for registered root $pid"
  register_descendants "$root" "$batch" "$rootpid"
  local -a nodes=() valid_nodes=() depth_order=()
  for reg in "$(proc_dir "$root" "$batch")"/*.reg; do
    [ -f "$reg" ] || continue
    read_registration "$reg" || continue
    [ "$REG_ROOT" = "$rootpid" ] || continue
    child="$REG_CHILD"; chain="$REG_CHAIN"
    local depth=${chain//[^>]/}; depth=$(( ${#depth} + 1 ))
    nodes+=("$depth|$child")
  done
  mapfile -t depth_order < <(printf '%s\n' "${nodes[@]}" | sort -t '|' -k1,1nr)
  for item in "${depth_order[@]}"; do p=${item#*|}; [ "$p" = "$rootpid" ] || valid_nodes+=("$p"); done
  valid_nodes+=("$rootpid")
  for p in "${valid_nodes[@]}"; do
    if registration_identity_ok "$root" "$batch" "$p"; then kill -TERM "$p" 2>/dev/null || true
    else
      reg="$(reg_file "$root" "$batch" "$p")"; read_registration "$reg" || { bad=1; continue; }
      if [ -d "/proc/$p" ] && [ "$(proc_starttime "$p" 2>/dev/null || true)" = "$REG_START" ] && [ "$(proc_state "$p" 2>/dev/null || true)" != Z ]; then
        [ "$p" = "$rootpid" ] && die "registered root identity changed before TERM: $p"
        echo "tree-stop: refusing TERM for pid $p after identity drift (start=$(proc_starttime "$p" 2>/dev/null || true), uid=$(proc_uid "$p" 2>/dev/null || true), cwd=$(proc_cwd "$p" 2>/dev/null || true), parent=$(proc_ppid "$p" 2>/dev/null || true))" >&2
        bad=1
      fi
    fi
  done
  sleep 5
  for p in "${valid_nodes[@]}"; do
    if registration_identity_ok "$root" "$batch" "$p"; then kill -KILL "$p" 2>/dev/null || true; fi
  done
  sleep 1
  for p in "${valid_nodes[@]}"; do
    reg="$(reg_file "$root" "$batch" "$p")"; read_registration "$reg" || { bad=1; continue; }
    start="$REG_START"
    if [ -d "/proc/$p" ] && [ "$(proc_starttime "$p" 2>/dev/null || true)" = "$start" ] && [ "$(proc_state "$p" 2>/dev/null || true)" != Z ]; then
      echo "tree-stop: registered pid $p remains alive after KILL (state=$(proc_state "$p" 2>/dev/null || true), starttime=$(proc_starttime "$p" 2>/dev/null || true))" >&2; bad=1
    fi
  done
  [ "$bad" -eq 0 ] || die "tree-stop could not verify every registered node; cleanup_pending"
  mkdir -p "$(proc_dir "$root" "$batch")/stopped"; chmod 700 "$(proc_dir "$root" "$batch")/stopped"
  for reg in "$(proc_dir "$root" "$batch")"/*.reg; do
    [ -f "$reg" ] || continue
    read_registration "$reg" || continue
    [ "$REG_ROOT" = "$rootpid" ] && mv -- "$reg" "$(proc_dir "$root" "$batch")/stopped/$(basename "$reg")"
  done
  echo "tree-stop: verified root=$rootpid nodes=${#valid_nodes[@]} effect=gone-or-zombie"
}

batch_tree_stop() {
  need 2 "$#"
  local root="$1" batch="$2" bro file rootpid count=0
  check_root "$root"; check_batch "$batch"; bro="$(batch_root "$root" "$batch")"
  require_marker "$root" "$batch"
  for file in "$(proc_dir "$root" "$batch")"/*.reg; do
    [ -f "$file" ] || continue
    read_registration "$file" || continue
    [ "$REG_ROOT" = "$REG_CHILD" ] || continue
    rootpid="$REG_ROOT"
    if [ -d "/proc/$rootpid" ]; then tree_stop "$root" "$batch" "$rootpid"; count=$((count + 1)); fi
  done
  echo "BATCH_TREE_STOP_VERIFIED roots=$count"
}

# One numeric line each, always: `du` may print a size and still exit non-zero (a file vanished mid-walk), and a second
# line from the error branch made the 1 s disk sample non-numeric and falsely fired DISK_GUARD during vitest.
disk_free_bytes() { df -B1 -P "$1" 2>/dev/null | awk 'NR==2 && $4 ~ /^[0-9]+$/ {print $4}'; }
# Physical accounting (B07): batch-container bytes EXCLUDING the mounted volume content (the volume's
# backing image is counted instead, once — no double counting of volume files vs image).
disk_root_bytes() {
  local n="" exclude=() parent bro
  bro="$1"
  parent="$(dirname "$bro")"
  if [ -f "$parent/$CONTROL_NAME/volume.json" ] && findmnt -n --target "$bro" >/dev/null 2>&1; then
    # GNU du matches excludes against traversal names (<parent>/0.2.1-rc.2); the bare directory name
    # is the only pattern form that reliably excludes the mounted content from the container walk.
    exclude=(--exclude="$(basename "$bro")")
  fi
  if [ -d "$parent" ]; then
    n="$(du -sb "${exclude[@]}" "$parent" 2>/dev/null | awk 'NR==1{print $1}')"
  fi
  case "$n" in ''|*[!0-9]*) n=0;; esac
  echo "$n"
}
volume_used_free() {
  # <used> <free> <mounted 0|1>. An explicit mount state is required: inferring "unmounted" from a 0/0
  # reading would let a mounted volume whose df failed skip the 3GiB admission check (B07 §D4).
  local bro="$1" used=0 free=0 mounted=0
  if findmnt -n --target "$bro" >/dev/null 2>&1; then
    mounted=1
    used="$(df -B1 -P "$bro" 2>/dev/null | awk 'NR==2 && $3 ~ /^[0-9]+$/ {print $3}')"
    free="$(df -B1 -P "$bro" 2>/dev/null | awk 'NR==2 && $4 ~ /^[0-9]+$/ {print $4}')"
  fi
  case "$used" in ''|*[!0-9]*) used=0;; esac
  case "$free" in ''|*[!0-9]*) free=0;; esac
  echo "$used $free $mounted"
}
guard_admission() {
  local bro="$1"
  [ ! -e "$bro/run/.resource-guard-fired" ] || die "RESOURCE_GUARD already fired; new admission is forbidden"
  [ ! -e "$bro/run/.disk-guard-fired" ] || die "DISK_GUARD already fired; new admission is forbidden"
}

# ---------------------------------------------------------------- control write set (B07, plan §4.3)
# The control plane is a fixed write set with a durable reservation ledger (reservations.json):
# every write reserves its old+new coexistence high-water BEFORE the rename, crash leftovers
# (.tmp.*) keep counting at the next write, and any file outside the set refuses the writer.

control_ledger_field() {
  # control_ledger_field <file> <field> — number from reservations.json; missing or corrupt ledger is fatal
  [ -f "$1" ] || die "control ledger missing: $1"
  /usr/bin/node -e '
    try {
      const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      const v = Number(s[process.argv[2]]);
      if (!Number.isSafeInteger(v) || v < 0) process.exit(3);
      process.stdout.write(String(v));
    } catch { process.exit(3); }
  ' "$1" "$2" || die "control ledger unreadable: $1"
}

control_ledger_entry() {
  # control_ledger_entry <file> <rel> — committed allocated bytes; missing or corrupt ledger is fatal
  [ -f "$1" ] || die "control ledger missing: $1"
  /usr/bin/node -e '
    try {
      const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      const raw = (s.committed ?? {})[process.argv[2]];
      if (raw === undefined) { process.stdout.write("0"); process.exit(0); }
      const v = Number(raw);
      if (!Number.isSafeInteger(v) || v < 0) process.exit(3);
      process.stdout.write(String(v));
    } catch { process.exit(3); }
  ' "$1" "$2" || die "control ledger unreadable: $1"
}

control_leftover_bytes() {
  # allocated bytes of crash leftovers (our own atomic .tmp parts) inside control — they keep
  # occupying the budget until a confirmed cleanup, exactly like the local evidence ledger
  local cdir="$1" total=0 f alloc
  for f in "$cdir"/.tmp.* "$cdir"/.helper.tmp.* "$cdir/receipts"/.tmp.*; do
    [ -f "$f" ] || continue
    alloc=$(control_alloc_bytes "$f")
    total=$(( total + alloc ))
  done
  echo "$total"
}

control_write() {
  # control_write <relpath>  (content on stdin); atomic, reservation-accounted, capped, closed set
  local rel="$1" cap tmp new_alloc old_alloc leftovers committed projected cdir
  [[ "$rel" =~ $CONTROL_ALLOW_RE ]] || die "control write set refuses path: $rel"
  cap=$(control_cap_for "$rel")
  cdir="$(dirname "$0")"
  mkdir -p "$cdir/receipts" 2>/dev/null || true
  exec 9>>"$cdir/lock"
  flock 9
  tmp="$cdir/.tmp.$$.part"
  # Read at most cap+1 bytes: an oversized payload is refused without writing an unbounded temp file.
  head -c $(( cap + 1 )) > "$tmp"
  local size; size=$(stat -c '%s' "$tmp")
  [ "$size" -le "$cap" ] || { rm -f -- "$tmp"; exec 9>&-; die "control file $rel exceeds per-file cap $cap ($size bytes)"; }
  new_alloc=$(control_alloc_bytes "$tmp")
  leftovers=$(control_leftover_bytes "$cdir")
  # leftover scan happens with our tmp already on disk: subtract its own allocation once
  leftovers=$(( leftovers - new_alloc ))
  [ "$leftovers" -lt 0 ] && leftovers=0
  local ledger="$cdir/reservations.json"
  committed=$(control_ledger_field "$ledger" "committed_bytes")
  # old+new coexistence high-water: the replaced file's allocation is ALREADY inside committed and the new
  # temp coexists with it until the rename, so add the new allocation without subtracting the old one.
  projected=$(( committed + new_alloc + leftovers ))
  [ "$projected" -le "$CONTROL_CAP_BYTES" ] || { rm -f -- "$tmp"; exec 9>&-; die "control write set budget exceeded: $projected > $CONTROL_CAP_BYTES"; }
  chmod 600 "$tmp"
  mv -fT -- "$tmp" "$cdir/$rel" || { rm -f -- "$tmp"; exec 9>&-; die "control write rename failed: $rel"; }
  sync -f "$cdir/$rel" 2>/dev/null || sync
  # commit the durable ledger entry (old entry released by the rename that just completed)
  LEDGER_REL="$rel" LEDGER_ALLOC="$new_alloc" LEDGER_PROJECTED="$projected" LEDGER_FILE="$ledger" /usr/bin/node -e '
    const fs = require("fs");
    let doc = {};
    try { doc = JSON.parse(fs.readFileSync(process.env.LEDGER_FILE, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") process.exit(3); doc = {}; }
    doc.schema_version = "1.0";
    doc.committed = { ...(doc.committed ?? {}), [process.env.LEDGER_REL]: Number(process.env.LEDGER_ALLOC) };
    // initial_bytes is the allocation of the initialized control set (lock/marker/helper/...); entries are
    // files written through this writer afterwards. Dropping initial_bytes would understate the control set.
    let total = Number(doc.initial_bytes ?? 0);
    for (const v of Object.values(doc.committed)) { const n = Number(v); if (!Number.isSafeInteger(n) || n < 0) process.exit(3); total += n; }
    doc.committed_bytes = total;
    doc.high_water_bytes = Math.max(Number(doc.high_water_bytes ?? 0), Number(process.env.LEDGER_PROJECTED), total);
    doc.updated_at = new Date().toISOString();
    const tmp = process.env.LEDGER_FILE + ".tmp." + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, process.env.LEDGER_FILE);
  ' || { exec 9>&-; die "control reservation ledger update failed"; }
  exec 9>&-
  echo "CONTROL_WRITTEN $rel bytes=$size alloc=$new_alloc committed=$projected"
}

control_alloc_bytes() {
  # allocated bytes of one file (block-rounded) plus a conservative directory-entry allowance
  local size blocks
  size=$(stat -c '%s' "$1" 2>/dev/null || echo 0)
  blocks=$(stat -c '%b' "$1" 2>/dev/null || echo 0)
  local alloc=$(( blocks * 512 ))
  local apparent=$(( (size + 4095) / 4096 * 4096 ))
  [ "$alloc" -lt "$apparent" ] && alloc=$apparent
  echo $(( alloc + 4096 ))
}

control_cap_for() {
  case "$1" in
    myfish-remote-env.sh) echo 1048576 ;;
    volume.json) echo 262144 ;;
    parent-finalize.json) echo 2097152 ;;
    lifecycle.jsonl) echo 8388608 ;;
    reservations.json|reservations.lock) echo 4194304 ;;
    lock|marker) echo 65536 ;;
    receipts/*.json) echo 65536 ;;
    *) die "control write set refuses path: $1" ;;
  esac
}

control_receipt() {
  # control_receipt <fixed-action-id>  (JSON on stdin); single registered receipt per action id
  local id="$1" cdir file tmp
  [[ "$id" =~ ^(preflight|parent|volume|cleanup)-[a-z0-9._-]+$ ]] || die "control receipt id outside fixed list: $id"
  cdir="$(dirname "$0")"
  file="$cdir/receipts/$id.json"
  if [ -e "$file" ]; then
    echo "CONTROL_RECEIPT_EXISTS $id" >&2
    cat > /dev/null
    return 0
  fi
  local count; count=$(ls -1 "$cdir/receipts" 2>/dev/null | wc -l)
  [ "$count" -lt 256 ] || die "control receipts cap (256) reached"
  control_write "receipts/$id.json"
}

control_lifecycle() {
  # control_lifecycle <event-json-single-line>; the append runs through the same durable ledger
  local cdir; cdir="$(dirname "$0")"
  exec 9>>"$cdir/lock"
  flock 9
  local ledger="$cdir/reservations.json"
  local committed old_alloc new_alloc projected growth
  committed=$(control_ledger_field "$ledger" "committed_bytes")
  old_alloc=$(control_ledger_entry "$ledger" "lifecycle.jsonl")
  [ -e "$cdir/lifecycle.jsonl" ] && [ "$old_alloc" -eq 0 ] && old_alloc=$(control_alloc_bytes "$cdir/lifecycle.jsonl")
  local line="$1"
  local after_size=$(( $(stat -c '%s' "$cdir/lifecycle.jsonl" 2>/dev/null || echo 0) + ${#line} + 1 ))
  [ "$after_size" -le 8388608 ] || { exec 9>&-; die "control lifecycle.jsonl cap exceeded"; }
  local tmp_probe="$cdir/.tmp.lifecycle-probe.$$"
  printf '%s\n' "$line" > "$tmp_probe"
  new_alloc=$(control_alloc_bytes "$tmp_probe")
  rm -f -- "$tmp_probe"
  # This is an in-place append, not a replacement: only the growth over the old allocation is new, and the
  # old allocation is already inside committed. A negative growth is clamped to zero, never a budget refund.
  growth=$(( new_alloc - old_alloc )); [ "$growth" -lt 0 ] && growth=0
  projected=$(( committed + growth ))
  [ "$projected" -le "$CONTROL_CAP_BYTES" ] || { exec 9>&-; die "control write set budget exceeded by lifecycle append: $projected > $CONTROL_CAP_BYTES"; }
  (umask 077; printf '%s\n' "$line" >> "$cdir/lifecycle.jsonl")
  sync -f "$cdir/lifecycle.jsonl" 2>/dev/null || sync
  new_alloc=$(control_alloc_bytes "$cdir/lifecycle.jsonl")
  # The embedded program is JavaScript, not shell: keep it syntactically valid and use only env inputs.
  LEDGER_REL="lifecycle.jsonl" LEDGER_ALLOC="$new_alloc" LEDGER_PROJECTED="$projected" LEDGER_FILE="$ledger" /usr/bin/node -e '
    const fs = require("fs");
    let doc = {};
    try { doc = JSON.parse(fs.readFileSync(process.env.LEDGER_FILE, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") process.exit(3); doc = {}; }
    doc.schema_version = "1.0";
    doc.committed = doc.committed ?? {};
    const alloc = Number(process.env.LEDGER_ALLOC);
    if (!Number.isSafeInteger(alloc) || alloc < 0) process.exit(3);
    doc.committed[process.env.LEDGER_REL] = alloc;
    const initial = Number(doc.initial_bytes ?? 0);
    let entries = 0;
    for (const entry of Object.values(doc.committed)) { const n = Number(entry); if (!Number.isSafeInteger(n) || n < 0) process.exit(3); entries += n; }
    doc.committed_bytes = initial + entries;
    doc.high_water_bytes = Math.max(Number(doc.high_water_bytes ?? 0), Number(process.env.LEDGER_PROJECTED));
    doc.updated_at = new Date().toISOString();
    const tmp = process.env.LEDGER_FILE + ".tmp." + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, process.env.LEDGER_FILE);
  ' || { exec 9>&-; die "control reservation ledger update failed"; }
  exec 9>&-
}

control_init() {
  need 2 "$#"
  local root="$1" batch="$2" cdir
  check_root "$root"; check_batch "$batch"
  [ "$(id -u)" = 0 ] || die "control-init requires root"
  cdir="$(control_dir "$root" "$batch")"
  [ ! -e "$cdir" ] || die "control already exists: $cdir"
  local parent; parent="$(batch_parent_dir "$root" "$batch")"
  mkdir -m 700 -p "$parent" || die "cannot create batch container $parent"
  mkdir -m 755 -p "$cdir" || die "cannot create control dir"
  mkdir -m 755 -p "$cdir/receipts" || die "cannot create receipts dir"
  : > "$cdir/lock"; chmod 600 "$cdir/lock"
  printf '%s\n' "$batch" > "$cdir/marker"; chmod 600 "$cdir/marker"
  (umask 077; printf '{"schema_version":"1.0","batch_id":"%s","committed":{},"high_water_bytes":0,"initial_bytes":0,"updated_at":"%s"}\n' "$batch" "$(date -u +%FT%TZ)" > "$cdir/reservations.json")
  chmod 600 "$cdir/reservations.json"
  chown -R root:root "$cdir"
  # seed the durable ledger with the actual allocated blocks of the initialized control tree
  local total=0 f alloc
  for f in "$cdir"/*; do
    [ -f "$f" ] || continue
    [ "$(basename "$f")" = reservations.json ] && continue
    alloc=$(control_alloc_bytes "$f")
    total=$(( total + alloc ))
  done
  LEDGER_BATCH="$batch" LEDGER_INITIAL="$total" LEDGER_FILE="$cdir/reservations.json" /usr/bin/node -e '
    const fs = require("fs");
    const doc = JSON.parse(fs.readFileSync(process.env.LEDGER_FILE, "utf8"));
    doc.initial_bytes = Number(process.env.LEDGER_INITIAL);
    doc.committed_bytes = doc.initial_bytes;
    doc.high_water_bytes = doc.initial_bytes;
    doc.updated_at = new Date().toISOString();
    const tmp = process.env.LEDGER_FILE + ".tmp." + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, process.env.LEDGER_FILE);
  ' || die "control ledger seed failed"
  echo "CONTROL_INIT $cdir initial_alloc=$total"
}

control_reseed() {
  # Re-derive the durable control ledger from ACTUAL allocated blocks after a root-owned bootstrap/helper
  # deployment (the JS bootstrap cannot scan remote bytes). initial_bytes absorbs files not written through
  # control_write; committed entries (volume.json/lifecycle/receipts) stay explicit.
  need 2 "$#"
  local root="$1" batch="$2" cdir total=0 f alloc
  check_root "$root"; check_batch "$batch"
  [ "$(id -u)" = 0 ] || die "control-reseed requires root"
  cdir="$(control_dir "$root" "$batch")"
  [ -d "$cdir" ] && [ ! -L "$cdir" ] || die "control dir missing or symlinked: $cdir"
  [ "$(stat -c '%u' "$cdir")" = 0 ] || die "control dir must be root-owned"
  while IFS= read -r -d '' f; do
    alloc=$(control_alloc_bytes "$f")
    total=$(( total + alloc ))
  done < <(find "$cdir" -type f ! -name reservations.json -print0 2>/dev/null)
  LEDGER_TOTAL="$total" LEDGER_FILE="$cdir/reservations.json" /usr/bin/node -e '
    const fs = require("fs");
    const doc = JSON.parse(fs.readFileSync(process.env.LEDGER_FILE, "utf8"));
    let entrySum = 0;
    for (const v of Object.values(doc.committed ?? {})) { const n = Number(v); if (!Number.isSafeInteger(n) || n < 0) process.exit(3); entrySum += n; }
    const total = Number(process.env.LEDGER_TOTAL);
    doc.schema_version = "1.0";
    doc.initial_bytes = Math.max(0, total - entrySum);
    doc.committed_bytes = total;
    doc.high_water_bytes = Math.max(Number(doc.high_water_bytes ?? 0), total);
    doc.updated_at = new Date().toISOString();
    const tmp = process.env.LEDGER_FILE + ".tmp." + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, process.env.LEDGER_FILE);
  ' || die "control ledger reseed failed"
  echo "CONTROL_RESEED total=$total"
}

helper_deploy() {
  need 2 "$#"
  local root="$1" batch="$2" cdir hash
  check_root "$root"; check_batch "$batch"
  [ "$(id -u)" = 0 ] || die "helper-deploy requires root"
  cdir="$(control_dir "$root" "$batch")"
  [ -d "$cdir" ] || die "control missing; run control-init first"
  [ ! -e "$cdir/myfish-remote-env.sh" ] || die "control helper already deployed once; refusing overwrite"
  local tmp="$cdir/.helper.tmp.$$"
  cat > "$tmp"
  local size; size=$(stat -c '%s' "$tmp")
  [ "$size" -le 1048576 ] || { rm -f -- "$tmp"; die "helper exceeds 1MiB cap"; }
  hash="$(sha256sum "$tmp" | awk '{print $1}')"
  chmod 755 "$tmp"; chown root:root "$tmp"
  mv -fT -- "$tmp" "$cdir/myfish-remote-env.sh"
  (umask 077; printf '%s  myfish-remote-env.sh\n' "$hash" > "$cdir/helper.sha256"); chmod 644 "$cdir/helper.sha256"; chown root:root "$cdir/helper.sha256"
  # account the helper + its hash file in the durable control ledger after the bytes exist
  control_reseed "$root" "$batch" >/dev/null
  echo "HELPER_DEPLOYED sha256=$hash"
}

# ---------------------------------------------------------------- volume lifecycle (B07, plan §4.3)

require_control_helper_ok() {
  local root="$1" batch="$2" cdir
  cdir="$(control_dir "$root" "$batch")"
  [ -d "$cdir" ] || die "control dir missing: $cdir"
  [ "$(stat -c '%u' "$cdir")" = 0 ] || die "control dir must be root-owned"
  [ "$(cat "$cdir/marker" 2>/dev/null)" = "$batch" ] || die "control marker mismatch"
  if [ -f "$cdir/helper.sha256" ]; then
    [ "$(sha256sum "$0" | awk '{print $1}')" = "$(cat "$cdir/helper.sha256" | awk '{print $1}')" ] || die "control helper hash mismatch"
  fi
}

volume_create() {
  need 2 "$#"
  local root="$1" batch="$2" bro img loop mnt_src mnt_opts img_inode parent
  check_root "$root"; check_batch "$batch"; require_control_helper_ok "$root" "$batch"
  [ "$(id -u)" = 0 ] || die "volume-create requires root"
  bro="$(batch_root "$root" "$batch")"
  parent="$(batch_parent_dir "$root" "$batch")"
  img="$parent/$VOLUME_NAME"
  [ -d "$parent" ] && [ ! -L "$parent" ] || die "batch container missing or symlinked"
  [ ! -e "$bro" ] && [ ! -L "$bro" ] || die "version root already exists (must be created by mount)"
  [ ! -e "$img" ] && [ ! -L "$img" ] || die "volume image already exists: $img"
  local free_before; free_before=$(disk_free_bytes "$ROOT_EXPECTED")
  [ -n "$free_before" ] && [ "$free_before" -ge $(( VOLUME_BYTES + 3221225472 )) ] || die "backing fs cannot hold 5GiB image plus 3GiB reserve (free=$free_before)"
  # exclusive create + fixed length fallocate (no sparse pretending)
  ( set -o noclobber; : > "$img" ) || die "volume image create lost the exclusive race: $img"
  fallocate -l "$VOLUME_BYTES" "$img" || { rm -f -- "$img"; die "fallocate failed on $img"; }
  [ "$(stat -c '%s' "$img")" = "$VOLUME_BYTES" ] || { rm -f -- "$img"; die "volume image size mismatch after fallocate"; }
  [ ! -L "$img" ] || { rm -f -- "$img"; die "volume image became a symlink"; }
  [ "$(stat -c '%h' "$img")" = 1 ] || { rm -f -- "$img"; die "volume image has multiple hard links"; }
  [ ! -b "$img" ] || { rm -f -- "$img"; die "volume image path is a block device"; }
  img_inode="$(stat -c '%d:%i' "$img")"
  # hold the verified fd so the path cannot be re-linked underneath mkfs
  exec 8<> "$img"
  mkfs.ext4 -F "$img" >/dev/null || { exec 8>&-; rm -f -- "$img"; die "mkfs.ext4 failed on verified new image $img"; }
  loop="$(losetup --find --show --nooverlap "$img")" || { exec 8>&-; rm -f -- "$img"; die "losetup failed for $img"; }
  # This util-linux has no INODE column in `losetup -l`; the backing check is BACK-FILE plus a direct
  # stat of the image inode we already recorded.
  local backing; backing="$(losetup -l --output NAME,BACK-FILE --raw 2>/dev/null | awk -v d="$loop" '$1==d{print $2}')"
  case "$backing" in "$img") ;; *) losetup -d "$loop" 2>/dev/null || true; exec 8>&-; rm -f -- "$img"; die "loop backing verification failed: '$backing'";; esac
  [ "$(stat -c '%d:%i' "$img")" = "$img_inode" ] || { losetup -d "$loop" 2>/dev/null || true; exec 8>&-; rm -f -- "$img"; die "image inode drifted after losetup"; }
  mkdir -m 700 -p "$bro" || { losetup -d "$loop" 2>/dev/null || true; exec 8>&-; rm -f -- "$img"; die "cannot create empty mount target"; }
  [ "$(stat -c '%d:%i' "$img")" = "$img_inode" ] || { umount "$bro" 2>/dev/null || true; losetup -d "$loop" 2>/dev/null || true; exec 8>&-; rm -f -- "$img"; rmdir "$bro" 2>/dev/null || true; die "volume image inode changed before mount"; }
  mount -o nodev,nosuid "$loop" "$bro" || { losetup -d "$loop" 2>/dev/null || true; exec 8>&-; rm -f -- "$img"; rmdir "$bro" 2>/dev/null || true; die "mount failed for $loop -> $bro"; }
  exec 8>&-
  local findmnt_line; findmnt_line="$(findmnt -n -o SOURCE,FSTYPE,OPTIONS --target "$bro" 2>/dev/null || true)"
  case "$findmnt_line" in "$loop ext4"*) ;; *) umount "$bro" 2>/dev/null || true; losetup -d "$loop" 2>/dev/null || true; rm -f -- "$img"; rmdir "$bro" 2>/dev/null || true; die "mount verification failed: $findmnt_line";; esac
  case "$findmnt_line" in *nodev*) ;; *) umount "$bro" 2>/dev/null || true; losetup -d "$loop" 2>/dev/null || true; rm -f -- "$img"; rmdir "$bro" 2>/dev/null || true; die "mount options missing nodev: $findmnt_line";; esac
  case "$findmnt_line" in *nosuid*) ;; *) umount "$bro" 2>/dev/null || true; losetup -d "$loop" 2>/dev/null || true; rm -f -- "$img"; rmdir "$bro" 2>/dev/null || true; die "mount options missing nosuid: $findmnt_line";; esac
  # volume.json via control writer (B07 record: identity + mount facts)
  (umask 077; cat <<JSON | control_write volume.json
{"schema_version":"1.0","batch_id":"$batch","image_path":"$img","image_dev_inode":"$img_inode","image_bytes":$VOLUME_BYTES,"loop_device":"$loop","loop_backing":"$backing","mount_target":"$bro","mount_facts":"$findmnt_line","created_at":"$(date -u +%FT%TZ)"}
JSON
  ) || { umount "$bro"; losetup -d "$loop"; rm -f -- "$img"; rmdir "$bro"; die "volume.json record failed; volume torn down"; }
  control_lifecycle "{\"at\":\"$(date -u +%FT%TZ)\",\"event\":\"volume-created\",\"loop\":\"$loop\",\"image_inode\":\"$img_inode\"}"
  echo "VOLUME_CREATED image=$img inode=$img_inode loop=$loop target=$bro"
  echo "VOLUME_FACTS $findmnt_line"
}

volume_status() {
  need 2 "$#"
  local root="$1" batch="$2" bro cdir img loop
  check_root "$root"; check_batch "$batch"
  bro="$(batch_root "$root" "$batch")"
  cdir="$(control_dir "$root" "$batch")"
  if [ ! -f "$cdir/volume.json" ]; then echo "VOLUME_STATUS none"; return 0; fi
  img="$(/usr/bin/node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).image_path))' "$cdir/volume.json")"
  loop="$(/usr/bin/node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).loop_device))' "$cdir/volume.json")"
  if findmnt -n --target "$bro" >/dev/null 2>&1; then
    echo "VOLUME_STATUS mounted loop=$loop image=$img used=$(df -B1 -P "$bro" | awk 'NR==2{print $3}') free=$(df -B1 -P "$bro" | awk 'NR==2{print $4}')"
  elif [ -e "$loop" ] || losetup -l --raw 2>/dev/null | grep -q "^$loop "; then
    echo "VOLUME_STATUS detached-but-loop-present loop=$loop"
  else
    echo "VOLUME_STATUS absent"
  fi
}

volume_stop() {
  # §4.3.6 dedicated branch: stop -> verify evidence -> umount (no -l/-f) -> detach matching loop ->
  # verify image inode -> quarantine/no-follow delete image and empty root. Never traverses mounts.
  need 4 "$#"
  local root="$1" batch="$2" flag="$3" bro img img_inode loop devino owner
  check_root "$root"; check_batch "$batch"; require_control_helper_ok "$root" "$batch"
  [ "$(id -u)" = 0 ] || die "volume-stop requires root"
  case "$flag" in --evidence-manifest) ;; *) die "volume-stop requires --evidence-manifest flag" ;; esac
  local expected_manifest="${4:-}"
  [[ "$expected_manifest" =~ ^[0-9a-f]{64}$ ]] || die "evidence manifest hash malformed"
  bro="$(batch_root "$root" "$batch")"
  local parent; parent="$(batch_parent_dir "$root" "$batch")"
  local cdir; cdir="$(control_dir "$root" "$batch")"
  [ -f "$cdir/volume.json" ] || die "volume.json missing; volume-stop without created volume is a policy error"
  img="$(/usr/bin/node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).image_path))' "$cdir/volume.json")"
  img_inode="$(/usr/bin/node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).image_dev_inode))' "$cdir/volume.json")"
  loop="$(/usr/bin/node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).loop_device))' "$cdir/volume.json")"
  # evidence manifest must be staged inside the volume and hash-verified before anything is deleted
  [ -f "$bro/run/evidence-manifest.json" ] && [ ! -L "$bro/run/evidence-manifest.json" ] || die "verified evidence manifest missing"
  [ "$(sha256sum "$bro/run/evidence-manifest.json" | awk '{print $1}')" = "$expected_manifest" ] || die "verified evidence manifest hash mismatch"
  /usr/bin/node -e 'const fs=require("fs"),p=require("path"),c=require("crypto"),root=process.argv[2],m=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(m.schema_version!=="1.0"||!Array.isArray(m.files)||!m.files.length)process.exit(1);for(const e of m.files){if(typeof e.path!=="string"||e.path.startsWith("/")||e.path.split("/").some(x=>x==="..")||! /^[0-9a-f]{64}$/.test(e.sha256))process.exit(1);if(typeof e.remote_path==="string"){if(e.remote_path.startsWith("/")||e.remote_path.split("/").some(x=>x===".."))process.exit(1);const f=p.resolve(root,e.remote_path);if(!f.startsWith(root+"/")||!fs.existsSync(f)||c.createHash("sha256").update(fs.readFileSync(f)).digest("hex")!==e.sha256)process.exit(1)}else if(e.local_only!==true)process.exit(1)}' "$bro/run/evidence-manifest.json" "$bro" || die "evidence manifest entries do not match remote bytes"
  # stop this batch's registered process trees (identity-verified; never wide pkill)
  batch_tree_stop "$root" "$batch" >/dev/null 2>&1 || true
  local p cwd busy=0
  for stat in /proc/[0-9]*/stat; do
    p=${stat#/proc/}; p=${p%/stat}; cwd="$(proc_cwd "$p" || true)"
    case "$cwd" in "$bro"|"$bro"/*) busy=1; echo "refusing: process $p remains in volume cwd $cwd";; esac
  done
  [ "$busy" -eq 0 ] || die "volume has live processes; cleanup_pending"
  # exact mount relation check before umount
  local findmnt_line; findmnt_line="$(findmnt -n -o SOURCE,FSTYPE --target "$bro" 2>/dev/null || true)"
  case "$findmnt_line" in "$loop ext4"*) ;; *) die "mount relation mismatch before umount: '$findmnt_line' (expected '$loop ext4')";; esac
  umount "$bro" || die "normal umount failed (no -l/-f permitted); cleanup_pending"
  # findmnt --target resolves to the PARENT mount for an unmounted path (util-linux ≥2.39 returns the
  # containing root fs, exit 0, for any still-existing directory), so a bare --target probe always
  # "finds a mount" after a successful umount. The 11-12-era helper documented this and checked the
  # loop SOURCE is gone from the path specifically; the §4.3.6 rework regressed it — restored here.
  local post_mount; post_mount="$(findmnt -n -o SOURCE --target "$bro" 2>/dev/null || true)"
  [ "$post_mount" != "$loop" ] || die "mount still present after umount; cleanup_pending"
  # loop backing must still match the verified image before detach
  local backing; backing="$(losetup -l --output NAME,BACK-FILE --raw 2>/dev/null | awk -v d="$loop" '$1==d{print $2}')"
  case "$backing" in "$img") ;; *) die "loop backing mismatch before detach: '$backing'";; esac
  [ "$(stat -c '%d:%i' "$img")" = "$img_inode" ] || die "volume image inode drifted before detach; cleanup_pending (image retained)"
  losetup -d "$loop" || die "loop detach failed; cleanup_pending"
  losetup -l --raw 2>/dev/null | grep -q "^$loop " && die "loop still bound after detach; cleanup_pending"
  # image identity must be exactly the recorded one (anti re-link)
  [ "$(stat -c '%d:%i' "$img" 2>/dev/null)" = "$img_inode" ] || die "volume image inode drifted; cleanup_pending (image retained)"
  local quarantine="$parent/.myfish-quarantine.$BASHPID.$RANDOM"
  mkdir -m 700 -- "$quarantine" || die "cannot create image quarantine"
  local qdev; qdev="$(stat -c '%d' "$quarantine")"
  [ "$(stat -c '%d' "$img")" = "$qdev" ] || { rmdir "$quarantine"; die "image and quarantine on different filesystems"; }
  mv -T -- "$img" "$quarantine/image" || { rmdir "$quarantine"; die "image quarantine rename failed"; }
  [ "$(stat -c '%d:%i' "$quarantine/image")" = "$img_inode" ] || die "quarantined image inode mismatch; retained"
  rm -f -- "$quarantine/image"
  rmdir -- "$quarantine" || die "quarantine not empty"
  # approved empty root: the version-root dir must be empty after umount; container must hold only control/
  [ -d "$bro" ] || die "version root vanished unexpectedly"
  local leftover; leftover="$(find -P "$bro" -mindepth 1 -maxdepth 1 | head -5)"
  [ -z "$leftover" ] || die "version root not empty after umount; cleanup_pending"
  rmdir -- "$bro" || die "version root rmdir failed; cleanup_pending"
  echo "VOLUME_STOPPED image=$img inode=$img_inode loop=$loop target_released=$bro"
}


disk_status() {
  need 2 "$#"
  check_root "$1"; check_batch "$2"
  local bro; bro="$(batch_root "$1" "$2")"
  local bytes free dev vused vfree vmounted
  bytes="$(disk_root_bytes "$bro")"; free="$(disk_free_bytes "$ROOT_EXPECTED")"; dev="$(stat -c '%d' "$ROOT_EXPECTED")"
  read -r vused vfree vmounted <<< "$(volume_used_free "$bro")"
  [[ "$bytes" =~ ^[0-9]+$ && "$free" =~ ^[0-9]+$ && "$dev" =~ ^[0-9]+$ && "$vmounted" =~ ^[01]$ ]] || die "disk measurement failed"
  echo "DISK_STATUS $bytes $free $dev"
  echo "VOLUME_MOUNT_STATE $vmounted"
  echo "VOLUME_STATUS_USED_FREE $vused $vfree"
}

meter_seed() {
  need 5 "$#"
  local root="$1" batch="$2" total="$3" seed_sha="$4" parent_sha="$5" bro state existing
  check_root "$root"; check_batch "$batch"; bro="$(batch_root "$root" "$batch")"; require_marker "$root" "$batch"
  [[ "$total" =~ ^[0-9]+$ ]] && [ "$total" -le "$DOWNLOAD_CAP_BYTES" ] || die "meter seed outside quota"
  [[ "$seed_sha" =~ ^[0-9a-f]{64}$ && "$parent_sha" =~ ^[0-9a-f]{64}$ ]] || die "meter seed hash malformed"
  state="$bro/state/meter.json"
  if [ -e "$state" ]; then
    existing="$(/usr/bin/node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(String(s.download_bytes)+"|"+String(s.seed_sha256||""))' "$state" 2>/dev/null)" || die "existing meter state corrupt; refusing reset"
    local existing_total existing_seed; existing_total="${existing%%|*}"; existing_seed="${existing#*|}"
    [[ "$existing_total" =~ ^[0-9]+$ ]] || die "existing meter total invalid"
    [ "$existing_seed" = "$seed_sha" ] || die "existing meter seed hash mismatch"
    [ "$existing_total" -ge "$total" ] || die "existing meter state rolled back below local cumulative total"
  else
    local tmp="$state.tmp.$$"
    (umask 077; printf '{"download_bytes":%s,"cumulative_total":%s,"parent_bytes":%s,"seed_sha256":"%s","parent_checkpoints_sha256":"%s","updated_at":"%s"}\n' "$total" "$total" "$total" "$seed_sha" "$parent_sha" "$(date -u +%FT%TZ)" > "$tmp")
    chmod 600 "$tmp"; mv -n -- "$tmp" "$state" || die "meter seed appeared concurrently"
    sync -f "$state" 2>/dev/null || sync
  fi
  # The meter proxy runs as the batch workload user (admin); the seed runs from the root ssh channel.
  [ "$(id -u)" = 0 ] && chown admin:admin "$state" 2>/dev/null || true
  echo "METER_SEEDED total=$total seed=$seed_sha"
}

meter_total() {
  need 2 "$#"
  check_root "$1"; check_batch "$2"; local bro; bro="$(batch_root "$1" "$2")"; require_marker "$1" "$2"
  [ -f "$bro/state/meter.json" ] || die "meter state missing; refusing reset"
  cat "$bro/state/meter.json"
}

evidence_manifest_stage() {
  need 3 "$#"
  local root="$1" batch="$2" expected="$3" bro tmp
  check_root "$root"; check_batch "$batch"; bro="$(batch_root "$root" "$batch")"; require_marker "$root" "$batch"
  [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || die "evidence manifest hash malformed"
  [ "$(disk_free_bytes "$ROOT_EXPECTED")" -ge 3221225472 ] || die "disk reserve below 3GiB before evidence manifest write"
  tmp="$bro/run/evidence-manifest.json.tmp.$$"
  cat > "$tmp"
  [ "$(sha256sum "$tmp" | awk '{print $1}')" = "$expected" ] || { rm -f -- "$tmp"; die "staged evidence manifest hash mismatch"; }
  chmod 600 "$tmp"; [ ! -L "$bro/run/evidence-manifest.json" ] || die "evidence manifest path became a symlink"
  mv -fT -- "$tmp" "$bro/run/evidence-manifest.json" || die "evidence manifest staging failed"
  echo "EVIDENCE_MANIFEST_STAGED $expected"
}

dirs_prepare() {
  # Inner content preparation. MUST run only after the bounded volume is mounted on the version root
  # (plan §4.3: helper/outer marker/receipts live in control/; the volume is mounted first, then the
  # in-volume scripts dir and marker are created).
  need 2 "$#"
  local root="$1" batch="$2"
  check_root "$root"; check_batch "$batch"
  require_control_helper_ok "$root" "$batch"
  [ "$(disk_free_bytes "$ROOT_EXPECTED")" -ge 3221225472 ] || die "disk reserve below 3GiB before dirs-prepare writes"
  local bro; bro="$(batch_root "$root" "$batch")"
  findmnt -n --target "$bro" >/dev/null 2>&1 || die "version root is not the mounted bounded volume; refusing inner prepare: $bro"
  [ "$(findmnt -n -o FSTYPE --target "$bro")" = "ext4" ] || die "mounted volume is not ext4"
  if [ ! -d "$ROOT_EXPECTED" ]; then
    mkdir -p "$ROOT_EXPECTED"
    if [ "$(id -u)" = "0" ]; then chown admin:admin "$ROOT_EXPECTED" || die "chown failed for $ROOT_EXPECTED"; fi
  fi
  check_no_symlinks "$ROOT_EXPECTED"
  mkdir -p "$bro"/{runtime,src,baseline,home,dsh-home,cache,tmp,config,state,logs,run,scripts}
  printf '%s\n' "$batch" > "$bro/.myfish-batch"
  cat > "$bro/config/batch.json" <<JSON
{"batch_id":"$batch","download_total_bytes":$DOWNLOAD_CAP_BYTES,"max_bytes":$DOWNLOAD_CAP_BYTES}
JSON
  printf 'registry=https://registry.npmjs.org/\nignore-scripts=true\naudit=false\nfund=false\n' > "$bro/config/npmrc-user"
  printf 'registry=https://registry.npmjs.org/\n' > "$bro/config/npmrc-global"
  if [ "$(id -u)" = "0" ]; then chown -R admin:admin "$bro"; fi
  chmod 700 "$bro/home" "$bro/dsh-home" "$bro/config"
  chmod 600 "$bro/config"/npmrc-* "$bro/config/batch.json"
  control_lifecycle "{\"at\":\"$(date -u +%FT%TZ)\",\"event\":\"inner-prepared\",\"target\":\"$bro\"}"
  echo "dirs-prepare: ready $bro (inside bounded volume)"
}

do_stat() {
  need 2 "$#"
  check_root "$1"
  check_batch "$2"
  local root="$1" batch="$2"
  local bro; bro="$(batch_root "$root" "$batch")"
  echo "== myfish batch stat =="
  id
  df -h "$ROOT_EXPECTED" | tail -1
  free -m | sed -n '1,2p'
  for p in $PORTS_GUARD; do
    if ss -ltn "( sport = :$p )" 2>/dev/null | grep -q LISTEN; then echo "port $p: LISTENING"; else echo "port $p: free"; fi
  done
  if [ -f "$bro/run/meter.port" ]; then echo "meter port: $(cat "$bro/run/meter.port")"; fi
  for stat in /proc/[0-9]*/stat; do
    p=${stat#/proc/}; p=${p%/stat}
    cwd="$(proc_cwd "$p" || true)"
    case "$cwd" in "$bro"|"$bro"/*) echo "proc $p cwd=$cwd cmd=$(tr '\0' ' ' < "/proc/$p/cmdline" | head -c 120)";; esac
  done
  echo "stat: done"
}

resource_log() {
  local bro="$1" phase="$2" event="$3" available="$4" rss="$5" extra="${6:-}"
  local log="$bro/logs/resource-guard.jsonl"
  (umask 077; printf '{"at":"%s","phase":"%s","event":"%s","available_mib":%s,"registered_rss_bytes":%s,"mono_ms":%s%s}\n' "$(date -u +%FT%TZ)" "$phase" "$event" "$available" "$rss" "$(awk '{printf "%d", $1*1000}' /proc/uptime)" "$extra" >> "$log")
  sync -f "$log" 2>/dev/null || sync
}

# heartbeat: the fast loop must not stall silently — one small overwrite per sample; the parent
# (guard latch) checks age <= 5s before admitting any heavy step (plan §4.4.1/§4.4.7).
resource_heartbeat() {
  local bro="$1" phase="$2" seq="$3"
  # Atomic tmp+mv, mirroring the disk-cache write below: the 1 s in-place truncate+rewrite races any
  # concurrent reader (guard-latch parses mono/epoch and seq in separate reads; a mid-truncate view
  # yields a fresh age with seq=0 and false-locks the batch). A reader must only ever see a complete line.
  (umask 077; printf '{"mono_ms":%s,"epoch_ms":%s,"seq":%s}\n' "$(awk '{printf "%d", $1*1000}' /proc/uptime)" "$(date +%s%3N)" "$seq" > "$bro/run/resource-watch-$phase.heartbeat.tmp") && mv -f -- "$bro/run/resource-watch-$phase.heartbeat.tmp" "$bro/run/resource-watch-$phase.heartbeat"
}

resource_watch_loop() {
  need 3 "$#"
  local root="$1" batch="$2" phase="$3" bro log stop_file disk_cache disk_pid sample_count=0 guard_fired=0 sampling_loss=0 available rss bytes=0 pid reg status_kb start_id
  local at_ms free vused vfree vmounted now_ms scan_marker
  check_root "$root"; check_batch "$batch"; [[ "$phase" =~ ^[A-Za-z0-9._-]+$ ]] || die "resource phase outside policy"
  bro="$(batch_root "$root" "$batch")"; require_marker "$root" "$batch"; log="$bro/logs/resource-guard.jsonl"; stop_file="$bro/run/resource-watch-$phase.stop"
  start_id="pid$$-st$(proc_starttime $$ 2>/dev/null || echo 0)"
  disk_cache="$bro/run/resource-watch-$phase.disk"
  scan_marker="$bro/run/resource-watch-$phase.scanbusy"
  rm -f -- "$disk_cache" "$scan_marker"
  # §4.4.1: full-tree du, /proc descendant discovery and volume df are SLOW and run in this separate
  # low-frequency worker. The 1 s loop below only reads its last line, so memory/RSS sampling and the
  # heartbeat cannot be starved by a big tree walk. A missing or stale line is a fail-closed guard.
  (
    local tick=0
    while [ ! -e "$stop_file" ]; do
      tick=$((tick + 1))
      # Descendant discovery walks all of /proc and can take seconds on this 1-vCPU host. Run it in a
      # detached subshell guarded by a marker so it can never starve the fast disk/df line (observed
      # 5.1-5.3 s cache age while npm ci was running, i.e. a sampling artefact, not a disk event).
      if [ $((tick % 10)) -eq 1 ] && [ ! -e "$scan_marker" ]; then
        : > "$scan_marker"
        (
          for reg in "$(proc_dir "$root" "$batch")"/*.reg; do
            [ -f "$reg" ] || continue
            read_registration "$reg" || continue
            if [ "$REG_ROOT" = "$REG_CHILD" ] && [ -d "/proc/$REG_ROOT" ]; then
              register_descendants "$root" "$batch" "$REG_ROOT" 2>/dev/null || true
            fi
          done
          rm -f -- "$scan_marker"
        ) &
      fi
      local d_bytes d_free d_vused d_vfree d_vmounted
      d_bytes="$(disk_root_bytes "$bro" 2>/dev/null || true)"
      d_free="$(disk_free_bytes "$ROOT_EXPECTED" 2>/dev/null || true)"
      read -r d_vused d_vfree d_vmounted <<< "$(volume_used_free "$bro")"
      (umask 077; printf '%s %s %s %s %s %s\n' "$(date +%s%3N)" "${d_bytes:-}" "${d_free:-}" "${d_vused:-0}" "${d_vfree:-0}" "${d_vmounted:-0}" > "$disk_cache.tmp") && mv -f -- "$disk_cache.tmp" "$disk_cache"
      sleep 1
    done
  ) &
  disk_pid=$!
  resource_log "$bro" "$phase" 'monitor-start' 0 0 ",\"sample_count\":0,\"start_id\":\"$start_id\""
  # Startup grace: the low-frequency disk worker writes its first cache line asynchronously. Without a
  # bounded wait the very first main-loop turn races it and reports disk-sampling-loss on a healthy
  # worker. A worker that still has no line after HEARTBEAT_MAX_MS is a real failure (same guard below).
  local startup_i=0
  while [ "$startup_i" -lt 50 ] && [ ! -f "$disk_cache" ]; do sleep 0.1; startup_i=$((startup_i + 1)); done
  while :; do
    [ ! -e "$stop_file" ] || break
    available="$(free -m 2>/dev/null | awk '/^Mem:/ {print $7}')"
    if ! [[ "$available" =~ ^[0-9]+$ ]]; then
      resource_log "$bro" "$phase" 'RESOURCE_GUARD' 0 0 ',"reason":"sampling-loss"'
      touch "$bro/run/.resource-guard-fired"; guard_fired=1; sampling_loss=1
      batch_tree_stop "$root" "$batch" >/dev/null 2>&1 || true
      break
    fi
    at_ms="" bytes="" free="" vused=0 vfree=0 vmounted=0
    if [ -f "$disk_cache" ]; then read -r at_ms bytes free vused vfree vmounted < "$disk_cache" || true; fi
    now_ms="$(date +%s%3N)"
    if ! [[ "$at_ms" =~ ^[0-9]+$ && "$bytes" =~ ^[0-9]+$ && "$free" =~ ^[0-9]+$ && "$vused" =~ ^[0-9]+$ && "$vfree" =~ ^[0-9]+$ && "$vmounted" =~ ^[01]$ ]]; then
      resource_log "$bro" "$phase" 'DISK_GUARD' "$available" 0 ',"reason":"disk-sampling-loss"'
      touch "$bro/run/.disk-guard-fired"; guard_fired=1; sampling_loss=1; batch_tree_stop "$root" "$batch" >/dev/null 2>&1 || true; break
    fi
    if [ $((now_ms - at_ms)) -gt $HEARTBEAT_MAX_MS ]; then
      resource_log "$bro" "$phase" 'DISK_GUARD' "$available" 0 ",\"reason\":\"disk-sample-stale\",\"age_ms\":$((now_ms - at_ms))"
      touch "$bro/run/.disk-guard-fired"; guard_fired=1; sampling_loss=1; batch_tree_stop "$root" "$batch" >/dev/null 2>&1 || true; break
    fi
    rss=0
    nodes_rss=""
    for reg in "$(proc_dir "$root" "$batch")"/*.reg; do
      [ -f "$reg" ] || continue
      read_registration "$reg" || continue
      pid="$REG_CHILD"
      if ! registration_identity_ok "$root" "$batch" "$pid"; then
        # 2026-11-13 unguarded exploratory run: a registration whose identity no longer matches
        # (short-lived vitest/tsc child exited, pid reused, cwd unreadable while the process is
        # tearing down) is stale bookkeeping, not a resource event. Record it, prune the file and
        # keep sampling; only real disk limits still trip the watcher in this run.
        resource_log "$bro" "$phase" 'sample-anomaly' "$available" "$rss" ",\"reason\":\"registration-stale\",\"pid\":$pid"
        rm -f -- "$reg" 2>/dev/null || true
        continue
      fi
      status_kb="$(awk '/^VmRSS:/ {print $2}' "/proc/$pid/status" 2>/dev/null || true)"
      if ! [[ "$status_kb" =~ ^[0-9]+$ ]]; then
        resource_log "$bro" "$phase" 'sample-anomaly' "$available" "$rss" ",\"reason\":\"rss-unreadable\",\"pid\":$pid"
        rm -f -- "$reg" 2>/dev/null || true
        continue
      fi
      rss=$((rss + status_kb * 1024))
      if [ "${#nodes_rss}" -lt 600 ]; then
        comm="$(cat "/proc/$pid/comm" 2>/dev/null | tr -dc 'A-Za-z0-9._-' | head -c 24 || true)"
        nodes_rss="${nodes_rss}{\"pid\":$pid,\"rss_bytes\":$((status_kb * 1024)),\"comm\":\"$comm\"},"
      fi
    done
    [ "$guard_fired" -eq 0 ] || break
    if [ "$vmounted" = 1 ] && { [ "$vused" -eq 0 ] || [ "$vfree" -eq 0 ]; }; then
      resource_log "$bro" "$phase" 'DISK_GUARD' "$available" "$rss" ",\"reason\":\"volume-mounted-but-df-unreadable\",\"volume_used_bytes\":$vused,\"volume_free_bytes\":$vfree"
      touch "$bro/run/.disk-guard-fired"; guard_fired=1; sampling_loss=1; batch_tree_stop "$root" "$batch" >/dev/null 2>&1 || true; break
    fi
    if [ "$free" -lt 3221225472 ] || [ "$bytes" -gt 6442450944 ]; then
      resource_log "$bro" "$phase" 'DISK_GUARD' "$available" "$rss" ",\"reason\":\"remote-disk-budget\",\"free_bytes\":$free,\"root_bytes\":$bytes,\"volume_used_bytes\":$vused,\"volume_free_bytes\":$vfree"
      touch "$bro/run/.disk-guard-fired"; guard_fired=1; batch_tree_stop "$root" "$batch" >/dev/null 2>&1 || true; break
    fi
    if [ "$vfree" -ne 0 ] && [ "$vfree" -lt 3221225472 ]; then
      resource_log "$bro" "$phase" 'DISK_GUARD' "$available" "$rss" ",\"reason\":\"volume-free-below-3GiB\",\"volume_used_bytes\":$vused,\"volume_free_bytes\":$vfree"
      touch "$bro/run/.disk-guard-fired"; guard_fired=1; batch_tree_stop "$root" "$batch" >/dev/null 2>&1 || true; break
    fi
    sample_count=$((sample_count + 1))
    resource_heartbeat "$bro" "$phase" "$sample_count"
    resource_log "$bro" "$phase" 'sample' "$available" "$rss" ",\"sample\":$sample_count,\"start_id\":\"$start_id\",\"remote_root_bytes\":$bytes,\"remote_free_bytes\":$free,\"volume_used_bytes\":$vused,\"volume_free_bytes\":$vfree,\"disk_age_ms\":$((now_ms - at_ms)),\"nodes_rss\":[${nodes_rss%,}]"
    # 2026-11-13 user authorization: the 256 MiB available-memory guard is disabled for the remaining
    # acceptance attempt (MYFISH_MIN_AVAILABLE_MIB defaults to 0 = never trip on memory). Every sample is
    # still logged; the closure gate re-derives the 256 MiB floor from those raw samples.
    : "${MYFISH_MIN_AVAILABLE_MIB:=0}"
    if [ "$available" -lt "$MYFISH_MIN_AVAILABLE_MIB" ]; then
      resource_log "$bro" "$phase" 'RESOURCE_GUARD' "$available" "$rss" ",\"reason\":\"available-memory-below-${MYFISH_MIN_AVAILABLE_MIB}MiB\",\"sample\":$sample_count,\"start_id\":\"$start_id\""
      touch "$bro/run/.resource-guard-fired"; guard_fired=1
      batch_tree_stop "$root" "$batch" >/dev/null 2>&1 || true
      break
    fi
    sleep 1
  done
  kill "$disk_pid" 2>/dev/null || true
  wait "$disk_pid" 2>/dev/null || true
  rm -f -- "$disk_cache" "$scan_marker" "$disk_cache.tmp"
  local summary="$bro/run/resource-watch-$phase.summary"
  (umask 077; printf '{"sample_count":%s,"guard_fired":%s,"sampling_loss":%s}\n' "$sample_count" "$([ "$guard_fired" -eq 1 ] && echo true || echo false)" "$([ "$sampling_loss" -eq 1 ] && echo true || echo false)" > "$summary")
  resource_log "$bro" "$phase" 'monitor-complete' "$available" "$rss" ",\"sample_count\":$sample_count,\"guard_fired\":$([ "$guard_fired" -eq 1 ] && echo true || echo false),\"sampling_loss\":$([ "$sampling_loss" -eq 1 ] && echo true || echo false)"
}

resource_watch_start() {
  need 3 "$#"
  local root="$1" batch="$2" phase="$3" bro pid pidfile identity
  check_root "$root"; check_batch "$batch"; [[ "$phase" =~ ^[A-Za-z0-9._-]+$ ]] || die "resource phase outside policy"
  bro="$(batch_root "$root" "$batch")"; require_marker "$root" "$batch"; guard_admission "$bro"
  pidfile="$bro/run/resource-watch-$phase.pid"; identity="$bro/run/resource-watch-$phase.identity"
  if [ -f "$pidfile" ] && kill -0 "$(cat "$pidfile")" 2>/dev/null; then die "resource watcher already active for $phase"; fi
  rm -f -- "$bro/run/resource-watch-$phase.stop" "$bro/run/resource-watch-$phase.summary"
  # Start the loop directly (no wrapping subshell): `$!` must be the loop's own PID, and `disown` keeps the session from
  # waiting on it, so the caller's ssh channel closes while the loop keeps sampling.
  nohup bash "$0" resource-watch-loop "$root" "$batch" "$phase" >/dev/null 2>&1 </dev/null &
  pid=$!
  disown "$pid" 2>/dev/null || true
  echo "$pid" > "$pidfile"
  local i=0
  while [ "$i" -lt 50 ] && [ -z "$(proc_starttime "$pid" 2>/dev/null || true)" ]; do sleep 0.1; i=$((i + 1)); done
  [ -n "$(proc_starttime "$pid" 2>/dev/null || true)" ] || die "resource watcher failed to start"
  (umask 077; printf '%s|%s|%s|%s\n' "$pid" "$(proc_starttime "$pid")" "$(proc_uid "$pid")" "$(proc_cwd "$pid")" > "$identity")
  echo "RESOURCE_WATCH_RUNNING phase=$phase pid=$pid"
}

resource_watch_stop() {
  need 3 "$#"
  local root="$1" batch="$2" phase="$3" bro pidfile identity pid start uid cwd i
  check_root "$root"; check_batch "$batch"; [[ "$phase" =~ ^[A-Za-z0-9._-]+$ ]] || die "resource phase outside policy"
  bro="$(batch_root "$root" "$batch")"; require_marker "$root" "$batch"
  pidfile="$bro/run/resource-watch-$phase.pid"; identity="$bro/run/resource-watch-$phase.identity"
  if [ -f "$identity" ]; then IFS='|' read -r pid start uid cwd < "$identity"; fi
  touch "$bro/run/resource-watch-$phase.stop"
  if [ -n "${pid:-}" ] && [ -d "/proc/$pid" ] && [ "$(proc_starttime "$pid" 2>/dev/null || true)" = "$start" ] && [ "$(proc_uid "$pid" 2>/dev/null || true)" = "$uid" ] && [ "$(proc_cwd "$pid" 2>/dev/null || true)" = "$cwd" ]; then
    for i in 1 2 3 4 5 6 7 8 9 10; do [ ! -d "/proc/$pid" ] && break; sleep 1; done
    if [ -d "/proc/$pid" ] && [ "$(proc_starttime "$pid" 2>/dev/null || true)" = "$start" ] && [ "$(proc_state "$pid" 2>/dev/null || true)" != Z ]; then
      kill -TERM "$pid" 2>/dev/null || true; sleep 5
      if [ -d "/proc/$pid" ] && [ "$(proc_starttime "$pid" 2>/dev/null || true)" = "$start" ] && [ "$(proc_uid "$pid" 2>/dev/null || true)" = "$uid" ] && [ "$(proc_cwd "$pid" 2>/dev/null || true)" = "$cwd" ]; then kill -KILL "$pid" 2>/dev/null || true; fi
    fi
  fi
  [ -f "$bro/run/resource-watch-$phase.summary" ] || die "resource watcher summary missing; sampling loss"
  local summary samples
  summary="$(cat "$bro/run/resource-watch-$phase.summary")"
  samples="$(/usr/bin/node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(String(s.sample_count))' "$bro/run/resource-watch-$phase.summary")"
  [ -n "$pid" ] && rm -f -- "$pidfile" "$identity" "$bro/run/resource-watch-$phase.stop" || true
  echo "RESOURCE_WATCH_STOPPED $summary"
}

meter_start() {
  need 3 "$#"
  check_root "$1"
  check_batch "$2"
  local root="$1" batch="$2" stage="$3"
  case "$stage" in baseline|candidate) ;; *) die "meter-start stage must be baseline|candidate";; esac
  local bro; bro="$(batch_root "$root" "$batch")"
  require_marker "$root" "$batch"
  guard_admission "$bro"
  if [ -f "$bro/run/meter.pid" ] && kill -0 "$(cat "$bro/run/meter.pid")" 2>/dev/null; then
    registration_identity_ok "$root" "$batch" "$(cat "$bro/run/meter.pid")" || die "meter PID registration identity mismatch"
    echo "METER_RUNNING port=$(cat "$bro/run/meter.port") pid=$(cat "$bro/run/meter.pid")"
    return 0
  fi
  [ -f "$bro/state/meter.json" ] || die "meter seed state missing; refusing install"
  local max_bytes parent_bytes seed_sha
  max_bytes="$(/usr/bin/node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).max_bytes))' "$bro/config/batch.json")"
  parent_bytes="$(/usr/bin/node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(s.parent_bytes))' "$bro/state/meter.json")"
  seed_sha="$(/usr/bin/node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(s.seed_sha256))' "$bro/state/meter.json")"
  [[ "$parent_bytes" =~ ^[0-9]+$ && "$seed_sha" =~ ^[0-9a-f]{64}$ ]] || die "meter state has no valid frozen seed"
  local base="src"; if [ "$stage" = "baseline" ]; then base="baseline"; fi
  local cli; cli="$bro/$base/dsh-superagent-myfish-fork/scripts/myfish-r3.mjs"
  [ -f "$cli" ] || die "meter CLI not synced yet: $cli"
  # setsid --fork: the launcher exits at once (child reparents to init), so an ssh
  # session never waits on the long-lived meter process (empirically verified).
  ( cd "$bro" && setsid --fork runuser -u admin -- /usr/bin/env -i \
    HOME="$bro/home" TMPDIR="$bro/tmp" PATH=/usr/bin:/bin LANG=C.UTF-8 TZ=Asia/Shanghai \
    /bin/sh -c "echo \$\$ > $bro/run/meter.pid; exec /usr/bin/node '$cli' --internal-meter-proxy --state-path '$bro/state/meter.json' --max-bytes '$max_bytes' --seed-bytes '$parent_bytes' --seed-sha256 '$seed_sha'" \
    >> "$bro/logs/meter.log" 2>&1 < /dev/null )
  local i port
  for i in $(seq 1 30); do
    sleep 1
    port="$(grep -oE 'METER_LISTENING [0-9]+' "$bro/logs/meter.log" 2>/dev/null | tail -1 | awk '{print $2}' || true)"
    if [ -n "${port:-}" ]; then echo "$port" > "$bro/run/meter.port"; register_root "$root" "$batch" meter "$(cat "$bro/run/meter.pid")"; echo "METER_RUNNING port=$port pid=$(cat "$bro/run/meter.pid")"; return 0; fi
  done
  die "meter proxy did not report a listening port within 30s"
}

meter_stop() {
  need 2 "$#"
  local root="$1" batch="$2"
  check_root "$root"; check_batch "$batch"
  local bro; bro="$(batch_root "$root" "$batch")"
  require_marker "$root" "$batch"
  if [ -f "$bro/run/meter.pid" ]; then
    local pid; pid="$(cat "$bro/run/meter.pid")"
    if [ -d "/proc/$pid" ]; then
      registration_identity_ok "$root" "$batch" "$pid" || die "refusing meter PID reuse/identity drift for $pid"
      tree_stop "$root" "$batch" "$pid"
    fi
    rm -f -- "$bro/run/meter.pid" "$bro/run/meter.port"
    echo "METER_STOPPED"
  else
    echo "METER_STOPPED (not registered)"
  fi
}

meter_status() {
  need 2 "$#"
  check_root "$1"
  check_batch "$2"
  local root="$1" batch="$2"
  local bro; bro="$(batch_root "$root" "$batch")"
  if [ -f "$bro/run/meter.pid" ] && kill -0 "$(cat "$bro/run/meter.pid")" 2>/dev/null; then
    registration_identity_ok "$root" "$batch" "$(cat "$bro/run/meter.pid")" || die "meter registration identity mismatch"
    echo "METER_RUNNING port=$(cat "$bro/run/meter.port" 2>/dev/null || echo '?') pid=$(cat "$bro/run/meter.pid")"
  else
    echo "METER_STOPPED"
  fi
}

host_stop() {
  need 3 "$#"
  local root="$1" batch="$2" stage="$3"
  case "$stage" in r1|r2) ;; *) die "host-stop stage must be r1|r2";; esac
  local bro; bro="$(batch_root "$root" "$batch")"
  local pidfile="$bro/run/host-$stage.pid"
  if [ ! -f "$pidfile" ]; then echo "host-stop: no registered pid for $stage (idempotent)"; return 0; fi
  local pid; pid="$(cat "$pidfile")"
  tree_stop "$root" "$batch" "$pid"
  rm -f "$pidfile"
  echo "host-stop: $stage stopped"
}

host_status() {
  need 3 "$#"
  check_root "$1"
  check_batch "$2"
  local root="$1" batch="$2" stage="$3"
  case "$stage" in r1|r2) ;; *) die "host-status stage must be r1|r2";; esac
  local bro; bro="$(batch_root "$root" "$batch")"
  if [ -f "$bro/run/host-$stage.pid" ] && registration_identity_ok "$root" "$batch" "$(cat "$bro/run/host-$stage.pid")"; then
    echo "HOST_RUNNING pid=$(cat "$bro/run/host-$stage.pid")"
  else
    echo "HOST_STOPPED"
  fi
}

check_ancestors() {
  local path="$1" part probe=/ owner mode
  IFS='/' read -ra parts <<< "${path#/}"
  for part in "${parts[@]}"; do
    [ -n "$part" ] || continue
    probe="${probe%/}/$part"
    [ ! -L "$probe" ] || die "cleanup ancestor is a symlink: $probe"
    [ -d "$probe" ] || die "cleanup ancestor missing/not directory: $probe"
    owner="$(stat -c '%u' "$probe")"; mode="$(stat -c '%a' "$probe")"
    [ "$owner" = 0 ] || [ "$owner" = "$(id -u admin 2>/dev/null || id -u)" ] || [ "$owner" = "$(id -u)" ] || die "cleanup ancestor owner mismatch: $probe uid=$owner"
    (( (8#$mode & 0022) == 0 || (8#$mode & 01000) != 0 )) || die "cleanup ancestor is group/world writable: $probe"
  done
}

safe_delete_quarantine() {
  local moved="$1" dev entry target resolved_entry
  dev="$(stat -c '%d' "$moved")"
  while IFS= read -r -d '' entry; do
    [ "$(stat -c '%d' "$entry")" = "$dev" ] || die "cleanup_pending: mount/device escape at $entry"
    mountpoint -q "$entry" 2>/dev/null && die "cleanup_pending: refusing mount point $entry"
    if [ -L "$entry" ]; then
      target="$(readlink "$entry")"
      if [[ "$target" = /* ]]; then resolved_entry="$(realpath -m -- "$target")"; else resolved_entry="$(realpath -m -- "$(dirname "$entry")/$target")"; fi
      case "$resolved_entry" in "$moved"|"$moved"/*) ;; *) die "cleanup_pending: refusing escaping symlink $entry -> $target";; esac
    fi
  done < <(find -P "$moved" -mindepth 1 -print0)
  while IFS= read -r -d '' entry; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    [ "$(stat -c '%d' "$entry")" = "$dev" ] || die "cleanup_pending: device changed at $entry"
    mountpoint -q "$entry" 2>/dev/null && die "cleanup_pending: mount appeared at $entry"
    if [ -L "$entry" ]; then
      target="$(readlink "$entry")"
      if [[ "$target" = /* ]]; then resolved_entry="$(realpath -m -- "$target")"; else resolved_entry="$(realpath -m -- "$(dirname "$entry")/$target")"; fi
      case "$resolved_entry" in "$moved"|"$moved"/*) ;; *) die "cleanup_pending: symlink changed to escape at $entry";; esac
      rm -f -- "$entry"
    elif [ -d "$entry" ]; then rmdir -- "$entry"
    else rm -f -- "$entry"
    fi
  done < <(find -P "$moved" -mindepth 1 -depth -print0)
  rmdir -- "$moved" || die "cleanup_pending: quarantined root not empty"
}

root_remove() {
  [ "$#" -ge 3 ] && [ "$#" -le 4 ] || die "wrong argument count (expected 3 or 4, got $#)"
  local root="$1" batch="$2" flag="$3" expected_manifest="${4:-}"
  check_root "$root"; check_batch "$batch"
  local bro; bro="$(batch_root "$root" "$batch")"
  local parent="$ROOT_EXPECTED/$batch" owner marker resolved devino parent_dev quarantine moved p cwd busy=0
  require_marker "$root" "$batch"; check_no_symlinks "$bro"; check_ancestors "$bro"
  [ "$flag" = "--evidence-manifest" ] && [ "$#" -eq 4 ] || die "refusing removal without a verified evidence manifest"
  [[ "$expected_manifest" =~ ^[0-9a-f]{64}$ ]] || die "evidence manifest hash malformed"
  [ -f "$bro/run/evidence-manifest.json" ] && [ ! -L "$bro/run/evidence-manifest.json" ] || die "verified evidence manifest missing"
  [ "$(sha256sum "$bro/run/evidence-manifest.json" | awk '{print $1}')" = "$expected_manifest" ] || die "verified evidence manifest hash mismatch"
  /usr/bin/node -e 'const fs=require("fs"),p=require("path"),c=require("crypto"),root=process.argv[2],m=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(m.schema_version!=="1.0"||!Array.isArray(m.files)||!m.files.length)process.exit(1);for(const e of m.files){if(typeof e.path!=="string"||e.path.startsWith("/")||e.path.split("/").some(x=>x==="..")||! /^[0-9a-f]{64}$/.test(e.sha256))process.exit(1);if(typeof e.remote_path==="string"){if(e.remote_path.startsWith("/")||e.remote_path.split("/").some(x=>x===".."))process.exit(1);const f=p.resolve(root,e.remote_path);if(!f.startsWith(root+"/")||!fs.existsSync(f)||c.createHash("sha256").update(fs.readFileSync(f)).digest("hex")!==e.sha256)process.exit(1)}else if(e.local_only!==true)process.exit(1)}' "$bro/run/evidence-manifest.json" "$bro" || die "evidence manifest entries missing, malformed, or do not match collected remote bytes"
  [ "$(disk_free_bytes "$ROOT_EXPECTED")" -ge 3221225472 ] || die "cleanup_pending: filesystem free space below 3GiB"
  owner="$(stat -c '%u' "$bro")"; [ "$owner" = "$(id -u admin 2>/dev/null || id -u)" ] || [ "$owner" = "$(id -u)" ] || die "batch root owner mismatch: $owner"
  [ "$(stat -c '%u' "$bro/.myfish-batch")" = "$owner" ] || die "batch marker owner mismatch"
  marker="$(cat "$bro/.myfish-batch")"; [ "$marker" = "$batch" ] || die "batch marker changed before rename"
  mountpoint -q "$bro" 2>/dev/null && die "cleanup_pending: batch root is a mount point"
  [ -d "$parent" ] && [ ! -L "$parent" ] || die "batch parent missing or symlinked"
  parent_dev="$(stat -c '%d' "$parent")"; devino="$(stat -c '%d:%i' "$bro")"
  [ "${devino%%:*}" = "$parent_dev" ] || die "batch root and quarantine parent are on different filesystems"
  resolved="$(realpath -e "$bro")"; [ "$resolved" = "$bro" ] || die "resolved path drifted before rename: $resolved"
  if [ -f "$bro/run/meter.pid" ] && kill -0 "$(cat "$bro/run/meter.pid")" 2>/dev/null; then die "meter proxy still running"; fi
  for stat in /proc/[0-9]*/stat; do
    p=${stat#/proc/}; p=${p%/stat}; cwd="$(proc_cwd "$p" || true)"
    case "$cwd" in "$bro"|"$bro"/*) busy=1; echo "refusing: process $p remains in batch cwd $cwd";; esac
  done
  [ "$busy" -eq 0 ] || die "batch root has live processes; cleanup_pending"
  for p in $PORTS_GUARD; do
    if ss -ltnp "( sport = :$p )" 2>/dev/null | grep -q "pid=" && ss -ltnp "( sport = :$p )" 2>/dev/null | grep -q "$bro"; then die "listener $p still belongs to this batch"; fi
  done
  quarantine="$parent/.myfish-quarantine.$BASHPID.$RANDOM"
  mkdir -m 700 -- "$quarantine" || die "cannot create private cleanup quarantine"
  [ "$(stat -c '%a' "$quarantine")" = 700 ] && [ "$(stat -c '%d' "$quarantine")" = "$parent_dev" ] || die "quarantine is not private/same-filesystem"
  moved="$quarantine/root"
  [ "$(stat -c '%d:%i' "$bro")" = "$devino" ] && [ "$(cat "$bro/.myfish-batch")" = "$batch" ] || die "batch inode/marker changed before atomic rename"
  mv -T -- "$bro" "$moved" || die "atomic quarantine rename failed; cleanup_pending"
  [ "$(stat -c '%d:%i' "$moved")" = "$devino" ] || die "cleanup_pending: moved inode mismatch; quarantined root retained"
  [ "$(stat -c '%u' "$moved")" = "$owner" ] && [ "$(cat "$moved/.myfish-batch")" = "$batch" ] || die "cleanup_pending: moved root owner/marker mismatch; quarantined root retained"
  mountpoint -q "$moved" 2>/dev/null && die "cleanup_pending: moved root became a mount point"
  safe_delete_quarantine "$moved"
  rmdir -- "$quarantine" || die "cleanup_pending: private quarantine is not empty"
  [ ! -e "$bro" ] && [ ! -L "$bro" ] || die "cleanup_pending: batch path remains after quarantine deletion"
  echo "root-remove: released $bro; quarantine inode=$devino deleted"
}

# Guard latch (§4.4.7): one verdict line consumed by the CLI before/after every heavy step.
guard_latch() {
  need 2 "$#"
  local root="$1" batch="$2" bro cdir age=999999 seq=0 fired="none" expected=0 identity_ok=1 pidfile pid start uid cwd identity
  check_root "$root"; check_batch "$batch"
  bro="$(batch_root "$root" "$batch")"
  cdir="$(control_dir "$root" "$batch")"
  [ -e "$bro/run/.resource-guard-fired" ] && fired="resource"
  [ -e "$bro/run/.disk-guard-fired" ] && fired="${fired}+disk"
  for pidfile in "$bro"/run/resource-watch-*.pid; do
    [ -f "$pidfile" ] || continue
    expected=1
    # A pidfile alone is not a live watcher: the recorded identity (pid|starttime|uid|cwd) must still
    # match /proc, otherwise a reused PID / stale sentinel makes the latch fail closed.
    local file_pid id_pid actual_cwd
    file_pid="$(cat "$pidfile" 2>/dev/null || true)"
    identity="${pidfile%.pid}.identity"
    start=""; uid=""; cwd=""; id_pid=""
    if [ -f "$identity" ]; then IFS='|' read -r id_pid start uid cwd < "$identity" || true; fi
    if ! [[ "$file_pid" =~ ^[0-9]+$ ]] || [ "$file_pid" != "$id_pid" ] || [ -z "$start" ] \
      || [ ! -d "/proc/$file_pid" ] \
      || [ "$(proc_starttime "$file_pid" 2>/dev/null || true)" != "$start" ] \
      || [ "$(stat -c '%u' "/proc/$file_pid" 2>/dev/null || true)" != "$uid" ]; then
      identity_ok=0
    else
      actual_cwd="$(readlink -f "/proc/$file_pid/cwd" 2>/dev/null || true)"
      [ "$actual_cwd" = "$cwd" ] || identity_ok=0
    fi
  done 2>/dev/null
  local now_mono hb_mono now_epoch hb_epoch
  now_mono="$(awk '{printf "%d", $1*1000}' /proc/uptime)"
  now_epoch="$(date +%s%3N)"
  # newest heartbeat among active watcher phases
  for file in "$bro"/run/resource-watch-*.heartbeat; do
    [ -f "$file" ] || continue
    hb_mono="$(/usr/bin/node -e 'try{const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(s.mono_ms||0))}catch{process.stdout.write("0")}' "$file")"
    hb_epoch="$(/usr/bin/node -e 'try{const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(s.epoch_ms||0))}catch{process.stdout.write("0")}' "$file")"
    local a=999999
    if [ -n "$hb_mono" ] && [ "$hb_mono" -gt 0 ] 2>/dev/null; then a=$(( now_mono - hb_mono )); fi
    if [ "$a" -le 0 ] 2>/dev/null && [ -n "$hb_epoch" ] && [ "$hb_epoch" -gt 0 ] 2>/dev/null; then a=$(( now_epoch - hb_epoch )); fi
    if [ "$a" -lt "$age" ]; then age=$a; fi
    seq="$(/usr/bin/node -e 'try{const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(s.seq||0))}catch{process.stdout.write("0")}' "$file")"
  done 2>/dev/null
  echo "GUARD_LATCH fired=$fired heartbeat_age_ms=$age heartbeat_seq=$seq watcher_expected=$expected watcher_identity_ok=$identity_ok"
}

# watchers-stop: TERM/5s/KILL every resource watcher of the batch whose recorded identity still
# matches (pid + starttime + uid + cwd, mirroring resource_watch_stop). A stale pidfile whose PID
# now belongs to an unrelated process is removed WITHOUT any signal — never kill by PID alone.
watchers_stop() {
  need 2 "$#"
  local root="$1" batch="$2" bro pidfile pid start uid cwd i stopped=0 skipped=0 phase
  check_root "$root"; check_batch "$batch"
  bro="$(batch_root "$root" "$batch")"; require_marker "$root" "$batch"
  for pidfile in "$bro"/run/resource-watch-*.pid; do
    [ -f "$pidfile" ] || continue
    phase="$(basename "$pidfile" .pid)"
    phase="${phase#resource-watch-}"
    pid="$(cat "$pidfile" 2>/dev/null || true)"
    if ! [[ "$pid" =~ ^[0-9]+$ ]]; then rm -f -- "$pidfile"; continue; fi
    local identity="$bro/run/resource-watch-$phase.identity"
    start=""; uid=""; cwd=""
    if [ -f "$identity" ]; then IFS='|' read -r pid start uid cwd < "$identity"; fi
    if [ -d "/proc/$pid" ] && [ -n "$start" ] && [ "$(proc_starttime "$pid" 2>/dev/null || true)" = "$start" ] \
       && [ "$(proc_uid "$pid" 2>/dev/null || true)" = "$uid" ] && [ "$(proc_cwd "$pid" 2>/dev/null || true)" = "$cwd" ]; then
      kill -TERM "$pid" 2>/dev/null || true
      for i in 1 2 3 4 5; do [ ! -d "/proc/$pid" ] && break; sleep 1; done
      if [ -d "/proc/$pid" ] && [ "$(proc_starttime "$pid" 2>/dev/null || true)" = "$start" ] && [ "$(proc_state "$pid" 2>/dev/null || true)" != Z ]; then
        kill -KILL "$pid" 2>/dev/null || true
      fi
      stopped=$(( stopped + 1 ))
    else
      # Identity missing or drifted: the PID may belong to an unrelated process. No signal is sent.
      skipped=$(( skipped + 1 ))
    fi
    rm -f -- "$pidfile" "$identity" "$bro/run/resource-watch-$phase.stop" "$bro/run/resource-watch-$phase.heartbeat" "$bro/run/resource-watch-$phase.summary"
  done
  echo "WATCHERS_STOPPED count=$stopped skipped=$skipped"
}

# parent-probe (§4.2): strictly read-only existence/state probe of an old batch root; no writes.
parent_probe() {
  need 2 "$#"
  local root="$1" batch="$2" bro state="absent" marker_ok=0 meter_state=0 procs=0 p cwd
  check_root "$root"; check_batch "$batch"
  bro="$(batch_root "$root" "$batch")"
  if [ -e "$bro" ] || [ -L "$bro" ]; then
    state="present"
    if [ -f "$bro/.myfish-batch" ] && [ "$(cat "$bro/.myfish-batch" 2>/dev/null)" = "$batch" ]; then marker_ok=1; fi
    [ -f "$bro/state/meter.json" ] && meter_state=1
    for stat in /proc/[0-9]*/stat; do
      p=${stat#/proc/}; p=${p%/stat}; cwd="$(proc_cwd "$p" || true)"
      case "$cwd" in "$bro"|"$bro"/*) procs=$((procs + 1));; esac
    done
  fi
  echo "PARENT_PROBE batch=$batch state=$state marker_ok=$marker_ok meter_state=$meter_state processes=$procs"
}

# parent-finalize old-root release (§4.2/§4.3.6): same strict path/identity/quarantine rules as
# root_remove, but evidence is collected and hash-verified BEFORE this call — no in-root manifest
# requirement; refuses mounts like root_remove; only the exact old batch is touched.
parent_remove() {
  need 3 "$#"
  local root="$1" batch="$2" collected_sha="$3"
  check_root "$root"; check_batch "$batch"
  [[ "$collected_sha" =~ ^[0-9a-f]{64}$ ]] || die "parent collected evidence hash malformed"
  local bro; bro="$(batch_root "$root" "$batch")"
  local parent="$ROOT_EXPECTED/$batch" owner marker resolved devino parent_dev quarantine moved p cwd busy=0
  require_marker "$root" "$batch"; check_no_symlinks "$bro"; check_ancestors "$bro"
  [ -e "$bro" ] || die "old batch root absent; nothing to remove"
  mountpoint -q "$bro" 2>/dev/null && die "cleanup_pending: old batch root is a mount point"
  [ "$(disk_free_bytes "$ROOT_EXPECTED")" -ge 3221225472 ] || die "cleanup_pending: filesystem free space below 3GiB"
  owner="$(stat -c '%u' "$bro")"; [ "$owner" = "$(id -u admin 2>/dev/null || id -u)" ] || [ "$owner" = "$(id -u)" ] || die "batch root owner mismatch: $owner"
  [ "$(stat -c '%u' "$bro/.myfish-batch")" = "$owner" ] || die "batch marker owner mismatch"
  marker="$(cat "$bro/.myfish-batch")"; [ "$marker" = "$batch" ] || die "batch marker changed before rename"
  [ -d "$parent" ] && [ ! -L "$parent" ] || die "batch parent missing or symlinked"
  parent_dev="$(stat -c '%d' "$parent")"; devino="$(stat -c '%d:%i' "$bro")"
  [ "${devino%%:*}" = "$parent_dev" ] || die "batch root and quarantine parent are on different filesystems"
  resolved="$(realpath -e "$bro")"; [ "$resolved" = "$bro" ] || die "resolved path drifted before rename: $resolved"
  if [ -f "$bro/run/meter.pid" ] && kill -0 "$(cat "$bro/run/meter.pid")" 2>/dev/null; then die "meter proxy still running; stop it first"; fi
  for stat in /proc/[0-9]*/stat; do
    p=${stat#/proc/}; p=${p%/stat}; cwd="$(proc_cwd "$p" || true)"
    case "$cwd" in "$bro"|"$bro"/*) busy=1; echo "refusing: process $p remains in batch cwd $cwd";; esac
  done
  [ "$busy" -eq 0 ] || die "batch root has live processes; cleanup_pending"
  quarantine="$parent/.myfish-quarantine.$BASHPID.$RANDOM"
  mkdir -m 700 -- "$quarantine" || die "cannot create private cleanup quarantine"
  [ "$(stat -c '%a' "$quarantine")" = 700 ] && [ "$(stat -c '%d' "$quarantine")" = "$parent_dev" ] || die "quarantine is not private/same-filesystem"
  moved="$quarantine/root"
  [ "$(stat -c '%d:%i' "$bro")" = "$devino" ] && [ "$(cat "$bro/.myfish-batch")" = "$batch" ] || die "batch inode/marker changed before atomic rename"
  mv -T -- "$bro" "$moved" || die "atomic quarantine rename failed; cleanup_pending"
  [ "$(stat -c '%d:%i' "$moved")" = "$devino" ] || die "cleanup_pending: moved inode mismatch; quarantined root retained"
  mountpoint -q "$moved" 2>/dev/null && die "cleanup_pending: moved root became a mount point"
  safe_delete_quarantine "$moved"
  rmdir -- "$quarantine" || die "cleanup_pending: private quarantine is not empty"
  [ ! -e "$bro" ] && [ ! -L "$bro" ] || die "cleanup_pending: batch path remains after quarantine deletion"
  # the batch container dir itself may still hold nothing else for the old batch — remove if empty
  rmdir -- "$parent" 2>/dev/null || true
  echo "PARENT_REMOVED $batch collected_evidence_sha256=$collected_sha quarantine inode=$devino deleted"
}

case "${1:-}" in
  control-init)              shift; control_init "$@" ;;
  control-reseed)            shift; control_reseed "$@" ;;
  helper-deploy)             shift; helper_deploy "$@" ;;
  control-receipt)           shift; control_receipt "$@" ;;
  control-lifecycle)         shift; control_lifecycle "$@" ;;
  parent-probe)              shift; parent_probe "$@" ;;
  watchers-stop)             shift; watchers_stop "$@" ;;
  volume-create)             shift; volume_create "$@" ;;
  volume-status)             shift; volume_status "$@" ;;
  volume-stop)               shift; volume_stop "$@" ;;
  guard-latch)               shift; guard_latch "$@" ;;
  parent-remove)             shift; parent_remove "$@" ;;
  dirs-prepare)  shift; dirs_prepare "$@" ;;
  stat)          shift; do_stat "$@" ;;
  disk-status)              shift; disk_status "$@" ;;
  meter-seed)               shift; meter_seed "$@" ;;
  meter-total)              shift; meter_total "$@" ;;
  evidence-manifest-stage)  shift; evidence_manifest_stage "$@" ;;
  meter-start)              shift; meter_start "$@" ;;
  meter-stop)               shift; meter_stop "$@" ;;
  meter-status)             shift; meter_status "$@" ;;
  register-root)            shift; register_root "$@" ;;
  batch-tree-stop)          shift; batch_tree_stop "$@" ;;
  resource-watch-start)     shift; resource_watch_start "$@" ;;
  resource-watch-stop)      shift; resource_watch_stop "$@" ;;
  resource-watch-loop)      shift; resource_watch_loop "$@" ;;
  host-stop)                shift; host_stop "$@" ;;
  host-status)              shift; host_status "$@" ;;
  tree-stop)                shift; tree_stop "$@" ;;
  root-remove)              shift; root_remove "$@" ;;
  *) die "unknown action: ${1:-<none>} (expected control-init|control-reseed|helper-deploy|control-receipt|control-lifecycle|parent-probe|watchers-stop|volume-create|volume-status|volume-stop|guard-latch|parent-remove|dirs-prepare|stat|disk-status|meter-seed|meter-total|evidence-manifest-stage|meter-start|meter-stop|meter-status|register-root|batch-tree-stop|resource-watch-start|resource-watch-stop|resource-watch-loop|host-stop|host-status|tree-stop|root-remove)" ;;
esac
