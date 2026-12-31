/**
 * 원격 업데이트가 Gateway 밖에서 돌리는 bash 둘의 본문. 지키는 것은 하나다 — 어떤 일이 있어도 Gateway 는 다시 켜진다.
 *
 * - 업데이트 스크립트: 내리기 전에 할 수 있는 확인을 모두 하고, 내리고, 설치하고, 켠다. 단계마다 상한이 있고 넘으면 그 명령의 프로세스만 끝낸다.
 * - 지킴이: 10초마다 따로 도는 짧은 스크립트. 업데이트 스크립트가 죽었거나 제 시간을 넘겼는데 Gateway 가 꺼져 있으면 켠다. 우리가 내렸다는
 *   표시(paths.down)가 있을 때만 켜므로 사람이 끈 Gateway 는 건드리지 않는다. 정한 시간이 지나면 스스로 사라진다.
 *
 * bash 3.2(macOS 기본)에서도 돌게 `wait -n`·연관 배열·`timeout` 을 쓰지 않는다. 한글 앞의 변수는 `${이름}` 으로 쓴다 — 한국어 로케일의 3.2 는
 * `$이름번째` 의 한글까지 변수 이름으로 읽어 스크립트가 거기서 끝난다. `openclaw` 를 import 하지 않는다 — 단위 시험 대상
 */
import { gatewayStartCommand, openclawUpdateHint } from "@dodok/shared";
import type { UpdatePaths } from "./self-update";

/** 단계의 상한(초) */
export type UpdateLimits = {
  /** 내리기 전 확인에서 openclaw 명령 하나 */
  check: number;
  /** OpenClaw 는 하던 일이 끝나기를 최대 330초 기다린다(gateway-shutdown-budget.mjs, 2026.12.21). 그보다 짧으면 정상인 내리기를 끊는다 */
  stop: number;
  install: number;
  /** launchctl·systemctl 로 켜는 명령 하나 */
  native: number;
  /** 켠 뒤 뜨기를 기다리는 시간 */
  ready: number;
  /** `openclaw gateway start` — 스스로 45초까지 상태를 본다 */
  start: number;
  /** 스크립트가 이만큼 살아 있다는 표시를 남기지 않으면 지킴이가 멈춘 것으로 본다 */
  margin: number;
};
export const UPDATE_LIMITS: UpdateLimits = {
  check: 30,
  stop: 345,
  install: 120,
  native: 20,
  ready: 60,
  start: 90,
  margin: 30,
};

/** 실패한 결과에 싣는 기록의 길이(글자) — RemoteUpdateOutcome.detail 의 상한과 같다 */
export const DETAIL_MAX = 4_000;

/** 켜기를 되풀이하는 횟수 */
const BRING_UP_ATTEMPTS = 2;

/** 업데이트 스크립트가 가장 오래 걸릴 때(초) — 새 플러그인으로 켜지지 않아 옛것으로 되돌려 한 번 더 켜는 것까지 */
export function longestUpdateSeconds(limits: UpdateLimits = UPDATE_LIMITS): number {
  const bringUp = limits.native + limits.ready * 2 + limits.start;
  return limits.check * 4 + limits.stop + limits.install + bringUp * (BRING_UP_ATTEMPTS + 1);
}

/** 지킴이의 수명(분) — 업데이트의 처음부터 잰다. 지나면 한 번만 더 켜 보고 사라진다. 끝없이 켜면 그사이 사람이 끈 것까지 켠다 */
export const GUARD_MINUTES = 30;

/** Gateway 의 서비스 — openclaw 를 거치지 않고 켜고 상태를 볼 때 쓴다 */
export type GatewayService =
  | { kind: "launchd"; launchctl: string; domain: string; target: string; plist: string }
  | { kind: "systemd"; systemctl: string; unit: string };

export type ScriptCommon = {
  paths: UpdatePaths;
  /** 모르면 openclaw 로만 켠다 */
  service?: GatewayService;
  /** Gateway 의 포트 — 알면 켠 뒤 연결되는지까지 본다 */
  port?: number;
  /** 지금 도는 플러그인의 폴더 — 설치가 바꾸는 도중에 끊기면 여기에 되돌린다 */
  pluginRoot?: string;
  limits?: UpdateLimits;
  /** 사람에게 보이는 글에서 openclaw 를 부르는 이름 — 앱이 관리하면 앱의 것 */
  cli?: string;
  /** 사람에게 보이는 글에서 OpenClaw 를 올리는 법 */
  updateHint?: string;
};

/** 셸 작은따옴표 값 — 따옴표·줄바꿈이 있으면 스크립트를 깨뜨리므로 쓰지 않는다 */
export function quote(name: string, value: string): string {
  if (/['\n\r\0]/.test(value)) throw new Error(`dodok update: ${name} 에 셸에 넣을 수 없는 글자가 있다`);
  return `'${value}'`;
}

function seconds(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 0) throw new Error(`dodok update: ${name} 은 0 이상의 정수다`);
  return value;
}

function serviceFunctions(service: GatewayService | undefined, limit: number): string {
  if (!service)
    return `dodok_native=0
dodok_pid() { :; }
dodok_native_start() { return 1; }`;
  if (service.kind === "launchd")
    return `dodok_native=1
dodok_launchctl=${quote("launchctl", service.launchctl)}
dodok_pid() { "$dodok_launchctl" print ${quote("target", service.target)} 2>/dev/null | sed -n 's/.*[^a-z]pid = \\([0-9][0-9]*\\).*/\\1/p' | head -n 1; }
dodok_native_start() { dodok_limit ${limit} "$dodok_launchctl" bootstrap ${quote("domain", service.domain)} ${quote("plist", service.plist)}; }`;
  return `dodok_native=1
dodok_systemctl=${quote("systemctl", service.systemctl)}
dodok_pid() { "$dodok_systemctl" --user show --property=MainPID --value ${quote("unit", service.unit)} 2>/dev/null | grep -v '^0$'; }
dodok_native_start() { dodok_limit ${limit} "$dodok_systemctl" --user start ${quote("unit", service.unit)}; }`;
}

/** 두 스크립트가 함께 쓰는 함수 */
function common(input: ScriptCommon): string {
  const limits = input.limits ?? UPDATE_LIMITS;
  const port = input.port === undefined ? "" : String(seconds("port", input.port));
  return `set -u
dodok_result=${quote("result", input.paths.result)}
dodok_lock=${quote("lock", input.paths.lock)}
dodok_log=${quote("log", input.paths.log)}
dodok_down=${quote("down", input.paths.down)}
dodok_script=${quote("script", input.paths.script)}
dodok_port='${port}'
dodok_plugin=${quote("pluginRoot", input.pluginRoot ?? "")}
dodok_backup=${quote("backup", input.paths.backup)}
dodok_state=$(dirname "$(dirname "$dodok_result")")
dodok_steps=''
dodok_log_from=$(wc -c < "$dodok_log" 2>/dev/null || echo 0)
dodok_child=''
# 내리기 시작한 때와, 그때 돌던 Gateway 의 pid. 비어 있으면 내리기 전이다
dodok_stopped_at=''
dodok_old_pid=0

dodok_say() { printf '%s dodok: %s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

# 자식까지 끝낸다 — 자기 묶음으로 갈라져 나간 자식도 있어 부모 번호로 따라간다
dodok_kill_tree() {
  local child
  for child in $(pgrep -P "$2" 2>/dev/null); do dodok_kill_tree "$1" "$child"; done
  kill "-$1" "$2" 2>/dev/null
}
# dodok_limit <초> <명령...> — 넘으면 그 명령과 자식만 끝내고 124. 뒤에서 돌리고 짧게 자며 보므로 신호가 바로 듣는다.
# 시계 대신 돈 횟수로 센다 — 컴퓨터가 잠들었다 깨도 상한이 한꺼번에 지나지 않는다
dodok_limit() {
  local ticks=$(($1 * 5)) pid
  shift
  "$@" </dev/null &
  pid=$!
  dodok_child=$pid
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$ticks" -le 0 ]; then
      dodok_end_child
      return 124
    fi
    dodok_beat
    sleep 0.2
    ticks=$((ticks - 1))
  done
  dodok_child=''
  wait "$pid"
}
dodok_end_child() {
  local pid="$dodok_child"
  [ -n "$pid" ] || return 0
  dodok_child=''
  dodok_kill_tree TERM "$pid"
  # 스스로 정리할 틈 — OpenClaw 는 끊긴 설치를 되돌리고 잠금을 놓는다. KILL 하면 잠금이 5분 남는다
  local ticks=25
  while [ "$ticks" -gt 0 ] && kill -0 "$pid" 2>/dev/null; do
    sleep 0.2
    ticks=$((ticks - 1))
  done
  dodok_kill_tree KILL "$pid"
  wait "$pid" 2>/dev/null
}

# openclaw — Gateway 를 돌리던 것을 먼저 쓴다. PATH 의 것은 판이 다를 수 있고, 새 판이면
# 설정에 그 판을 적어 옛 Gateway 가 시작을 거부하게 만들고, gateway start 는 OpenClaw 의 업데이트부터 한다
dodok_use=''
dodok_openclaw() {
  local limit="$1"
  shift
  if [ "$dodok_use" = path ] || [ -z "\${DODOK_OPENCLAW_NODE:-}" ] || [ -z "\${DODOK_OPENCLAW_ENTRY:-}" ]; then
    command -v openclaw >/dev/null 2>&1 || { dodok_say "openclaw 명령을 찾지 못했습니다"; return 127; }
    dodok_limit "$limit" openclaw "$@"
  else
    dodok_limit "$limit" "$DODOK_OPENCLAW_NODE" "$DODOK_OPENCLAW_ENTRY" "$@"
  fi
}

# 결과 파일 — JSON 이스케이프는 node 나 bun 이(값은 env 로 넘긴다)
dodok_write_result() {
  DODOK_RESULT_OK="$1" DODOK_RESULT_MESSAGE="$2" DODOK_RESULT_STEPS="$dodok_steps" DODOK_RESULT_FILE="$dodok_result" \\
    DODOK_RESULT_LOG="$dodok_log" DODOK_RESULT_LOG_FROM="$dodok_log_from" \\
    dodok_limit 10 "\${DODOK_OPENCLAW_NODE:-node}" -e '
const fs = require("fs");
const env = process.env;
const out = { ok: env.DODOK_RESULT_OK === "1", at: new Date().toISOString() };
if (env.DODOK_RESULT_MESSAGE) out.message = env.DODOK_RESULT_MESSAGE.slice(0, 400);
if (env.DODOK_RESULT_STEPS) out.steps = env.DODOK_RESULT_STEPS;
if (!out.ok) try {
  // 이번 업데이트의 기록 — 화면에 보이므로 토큰처럼 생긴 것은 가린다
  const text = fs.readFileSync(env.DODOK_RESULT_LOG).subarray(Number(env.DODOK_RESULT_LOG_FROM)).toString("utf8")
    .replace(/\\x1b\\[[0-9;]*[A-Za-z]/g, "")
    .replace(/\\b(dbt|drn|sk|xox[a-z]|gh[a-z])[-_][\\w-]{8,}/g, "[가림]")
    .replace(/((?:token|password|secret|key)["=: ]+)[^ ",]+/gi, "$1[가림]");
  out.detail = text.slice(-${DETAIL_MAX});
} catch {}
fs.writeFileSync(env.DODOK_RESULT_FILE + ".tmp", JSON.stringify(out) + "\\n");
fs.renameSync(env.DODOK_RESULT_FILE + ".tmp", env.DODOK_RESULT_FILE);
' || dodok_say "결과 파일을 쓰지 못했습니다"
}

${serviceFunctions(input.service, seconds("native", limits.native))}

dodok_running() { [ -n "$(dodok_pid)" ]; }
dodok_port_open() { (exec 3<>"/dev/tcp/127.0.0.1/$dodok_port") 2>/dev/null; }
dodok_ready() {
  dodok_running || return 1
  [ -z "$dodok_port" ] || dodok_port_open
}
dodok_wait_ready() {
  local ticks=$(($1 * 2))
  until dodok_ready; do
    [ "$ticks" -gt 0 ] || return 1
    dodok_beat
    sleep 0.5
    ticks=$((ticks - 1))
  done
}
# 내리기가 끊겼어도 옛 Gateway 는 하던 일을 끝내고 내려갈 수 있다 — 그것을 「켜졌다」로 보지 않게, 내려가거나 내리기의 상한이 지나기를 기다린다
dodok_wait_old() {
  [ "$dodok_old_pid" != 0 ] || return 0
  while kill -0 "$dodok_old_pid" 2>/dev/null; do
    [ "$(($(date +%s) - dodok_stopped_at))" -lt ${seconds("stop", limits.stop)} ] || return 0
    dodok_beat
    sleep 0.5
  done
}
# dodok_bring_up <횟수> — 돌던 서비스 정의를 그대로 올리고, 안 되면 openclaw 로. 정말 떴는지까지 본다
dodok_bring_up() {
  local attempt=1
  dodok_wait_old
  while [ "$attempt" -le "$1" ]; do
    if [ "$dodok_native" = 1 ]; then
      dodok_say "Gateway 를 켭니다(\${attempt}번째)."
      dodok_running || dodok_native_start
      dodok_wait_ready ${seconds("ready", limits.ready)} && return 0
    fi
    dodok_say "openclaw gateway start 로 켭니다(\${attempt}번째)."
    if dodok_openclaw ${seconds("start", limits.start)} gateway start; then
      [ "$dodok_native" = 1 ] || return 0
      dodok_wait_ready ${limits.ready} && return 0
    fi
    attempt=$((attempt + 1))
  done
  return 1
}

# 플러그인 폴더 — OpenClaw 는 옛 폴더를 치운 뒤 새 폴더를 놓으므로 그 사이에 끊기면 폴더가 없다. 끊긴 설치의 잠금이 5분 남아
# openclaw 로 다시 깔 수도 없다. 그래서 복사해 둔 것을 제자리에 놓는다
dodok_put_back() {
  [ -n "$dodok_plugin" ] && [ -f "$dodok_backup/openclaw.plugin.json" ] || return 1
  rm -rf "$dodok_plugin.dodok-tmp"
  mkdir -p "$(dirname "$dodok_plugin")" && cp -RP "$dodok_backup" "$dodok_plugin.dodok-tmp" || return 1
  rm -rf "$dodok_plugin"
  mv "$dodok_plugin.dodok-tmp" "$dodok_plugin" && dodok_say "이전 플러그인의 폴더를 되돌렸습니다."
}
dodok_mend() { [ -z "$dodok_plugin" ] || [ -f "$dodok_plugin/openclaw.plugin.json" ] || dodok_put_back; }

# 우리가 내렸다는 표시 — <스크립트의 pid> <살아 있다는 때> <내리기 시작한 때> <옛 Gateway 의 pid> <native> <포트 또는 0>.
# 지킴이가 반쯤 쓴 것을 읽지 않게 옮겨서 바꾼다
dodok_mark() {
  printf '%s %s %s %s %s %s\n' "$$" "$(date +%s)" "$dodok_stopped_at" "$dodok_old_pid" "$dodok_native" "\${dodok_port:-0}" > "$dodok_down.$$" &&
    mv -f "$dodok_down.$$" "$dodok_down"
}
dodok_beats=0
dodok_beat() {
  [ -n "$dodok_stopped_at" ] || return 0
  dodok_beats=$((dodok_beats + 1))
  [ $((dodok_beats % 10)) != 0 ] || dodok_mark
}
`;
}

export type UpdateScriptInput = ScriptCommon & {
  /** 이 프로세스가 받아 대조한 plugin.tgz */
  tgz: string;
  /** tgz 를 담은 임시 디렉터리 — 스크립트가 끝나면 지운다 */
  tmpDir: string;
  /** 내리기 전 기다리는 초 — 플러그인의 답이 서버에 닿을 틈 */
  stopDelaySeconds: number;
  /** 맨 앞에 둘 셸 — launchd 작업의 환경 읽기. `dodok_unregister` 를 정의한다 */
  prologue?: string;
};

/**
 * 업데이트 스크립트 — 받기와 대조는 끝났다. 결과 파일은 Gateway 를 켜기 **전에** 쓴다(새 플러그인이 뜨자마자 읽어 hello 에 싣는다).
 * 환경 변수 DODOK_OPENCLAW_NODE·DODOK_OPENCLAW_ENTRY 는 Gateway 를 돌리던 실행 파일과 진입 파일이다
 */
export function renderUpdateScript(input: UpdateScriptInput): string {
  const limits = input.limits ?? UPDATE_LIMITS;
  return `#!/bin/bash
# dodok — 원격 업데이트(웹의 「업데이트」). dodok 플러그인이 만들어 Gateway 밖에서 돌린다 — 손으로 돌리지 않는다.
dodok_plugin_update() {
${input.prologue ?? "dodok_unregister() { :; }"}
${common(input)}
dodok_tgz=${quote("tgz", input.tgz)}
dodok_dir=${quote("tmpDir", input.tmpDir)}

dodok_step_started=$SECONDS
dodok_step() {
  dodok_steps="$dodok_steps\${dodok_steps:+, }$1 $((SECONDS - dodok_step_started))초"
  dodok_step_started=$SECONDS
}
dodok_cleanup() {
  rm -rf "$dodok_dir"
  [ -f "$dodok_down" ] || rm -rf "$dodok_backup"
  rm -f "$dodok_lock" "$dodok_log.from"
  dodok_unregister
}
trap dodok_cleanup EXIT
# OpenClaw 의 플러그인 잠금이 풀리기까지 남은 분, 아무도 쥐지 않으면 빈 글 — 설치는 이것을 최대 10분 기다리므로 Gateway 를 내린 뒤에 만나면 그동안 꺼져 있다.
# OpenClaw 의 내부 자료라 읽지 못하면 없는 것으로 친다(2026.12.21 src/plugins/plugin-lifecycle-lease.ts)
dodok_lease_left() {
  DODOK_STATE_DB="$dodok_state/state/openclaw.sqlite" dodok_limit 10 "\${DODOK_OPENCLAW_NODE:-node}" -e '
const path = process.env.DODOK_STATE_DB;
let db;
try { const { DatabaseSync } = require("node:sqlite"); db = new DatabaseSync(path, { readOnly: true }); }
catch { const { Database } = require("bun:sqlite"); db = new Database(path, { readonly: true }); }
const row = db.prepare("select expires_at as at from state_leases where scope = ? and lease_key = ?").get("core:plugin-lifecycle", "global");
const left = row ? Math.ceil((row.at - Date.now()) / 60000) : 0;
if (left > 0) console.log("dodok-lease " + left);
' 2>/dev/null | sed -n 's/^dodok-lease \\([0-9]*\\)$/\\1/p'
}
# 내리기 전의 실패 — Gateway 는 그대로다. 0 으로 끝낸다: 곧바로 0 이 아니게 끝나면 띄운 쪽이 「시작하지 못했다」로 읽어 까닭을 잃는다
dodok_refuse() {
  dodok_say "하지 않습니다: $1"
  dodok_write_result 0 "$1. Gateway는 변경되지 않았습니다"
  exit 0
}
# 내린 뒤의 실패 — 옛 플러그인으로 다시 켠다. 돌던 명령부터 끝낸다(내리기가 뒤에 남으면 켠 것을 다시 내린다)
dodok_fail() {
  trap '' INT TERM HUP
  dodok_end_child
  dodok_say "실패: $1"
  dodok_write_result 0 "$1. 이전 플러그인으로 Gateway를 다시 시작했습니다 ($dodok_steps)"
  dodok_mend
  if dodok_finish ${BRING_UP_ATTEMPTS}; then exit 1; fi
  dodok_write_result 0 "$1. Gateway를 시작하지 못했습니다. 그 컴퓨터에서 ${gatewayStartCommand(input.cli)}를 실행하세요 ($dodok_steps)"
  exit 1
}
dodok_finish() {
  dodok_bring_up "$1" || { dodok_say "Gateway를 시작하지 못했습니다"; return 1; }
  dodok_step 켜기
  dodok_stopped_at=''
  rm -f "$dodok_down"
}
dodok_why() { if [ "$1" = 124 ]; then echo "$2초 안에 끝나지 않았습니다"; else echo "실패했습니다"; fi; }

echo "$$" > "$dodok_lock"
echo "$dodok_log_from" > "$dodok_log.from"

# 다음에 까닭을 가를 수 있게 — 어느 openclaw 로 도는지
dodok_say "Gateway 를 돌리던 것: \${DODOK_OPENCLAW_NODE:-?} \${DODOK_OPENCLAW_ENTRY:-?}"
dodok_say "PATH 의 openclaw: $(command -v openclaw || echo 없음)"
dodok_say "git-install: $(readlink "$dodok_state/git-install/openclaw" || echo 없음)"

# 1. 내리기 전 확인 — 이 자리(launchd 작업)에서 정말 되는지를 Gateway 가 떠 있을 때 본다
dodok_openclaw ${seconds("check", limits.check)} --version
dodok_code=$?
if [ "$dodok_code" != 0 ] && [ -n "\${DODOK_OPENCLAW_ENTRY:-}" ]; then
  dodok_say "Gateway 를 돌리던 openclaw 가 답하지 않아 PATH 의 것을 봅니다"
  dodok_use=path
  dodok_openclaw ${limits.check} --version
  dodok_code=$?
fi
[ "$dodok_code" = 0 ] || dodok_refuse "openclaw 명령이 $(dodok_why "$dodok_code" ${limits.check})"
# 새 판의 openclaw 로 설치하면 설정에 그 판이 적혀, 옛 Gateway 가 시작을 거부한다
if [ "$dodok_use" = path ] && [ -n "\${DODOK_OPENCLAW_VERSION:-}" ]; then
  dodok_openclaw ${limits.check} --version 2>/dev/null | grep -qwF "$DODOK_OPENCLAW_VERSION" ||
    dodok_refuse "PATH의 openclaw가 Gateway($DODOK_OPENCLAW_VERSION)와 다른 버전입니다. 버전을 맞추려면 ${input.updateHint ?? openclawUpdateHint(undefined)}"
fi
tar -tzf "$dodok_tgz" 2>/dev/null | grep -qx 'package/openclaw.plugin.json' || dodok_refuse "받은 플러그인 파일을 열지 못했습니다"
for dodok_place in "$dodok_state" "$dodok_state/extensions"; do
  [ -d "$dodok_place" ] || continue
  dodok_probe=$(mktemp "$dodok_place/.dodok-XXXXXX" 2>/dev/null) || dodok_refuse "$dodok_place 폴더에 쓸 수 없습니다"
  rm -f "$dodok_probe"
done
dodok_tries=${limits.check}
# 떠 있는 Gateway 도 1초쯤씩 쥔다 — 조금 기다려 본다
while dodok_left=$(dodok_lease_left) && [ -n "$dodok_left" ]; do
  [ "$dodok_tries" -gt 0 ] || dodok_refuse "OpenClaw가 다른 플러그인 작업을 하고 있습니다. 그 작업이 끝난 뒤, 늦어도 \${dodok_left}분 뒤에 다시 시도하세요"
  dodok_tries=$((dodok_tries - 2))
  sleep 2
done
if [ "$dodok_native" = 1 ] && ! dodok_running; then
  dodok_say "서비스가 도는 것을 확인하지 못해 openclaw 로만 켭니다"
  dodok_native=0
fi
# 다른 주소에만 묶인 Gateway 는 여기서 연결되지 않는다 — 떠 있는 지금 안 되면 켠 뒤에도 보지 않는다
if [ -n "$dodok_port" ] && ! dodok_port_open; then dodok_port=''; fi
if [ -n "$dodok_plugin" ]; then
  rm -rf "$dodok_backup"
  cp -RP "$dodok_plugin" "$dodok_backup" || dodok_refuse "지금 플러그인을 복사해 두지 못했습니다"
fi
sleep ${seconds("stopDelaySeconds", input.stopDelaySeconds)}
dodok_step 확인

# 2. 내리기 — 실패해도 반쯤 내려갔을 수 있어 내린 것으로 친다
dodok_old_pid=$(dodok_pid)
dodok_old_pid=\${dodok_old_pid:-0}
dodok_stopped_at=$(date +%s)
trap 'dodok_fail "업데이트가 중단됐습니다"' INT TERM HUP
dodok_mark
dodok_say "Gateway 를 내립니다(openclaw gateway stop)."
dodok_openclaw ${limits.stop} gateway stop --force
dodok_code=$?
dodok_step 내리기
[ "$dodok_code" = 0 ] || dodok_fail "Gateway 내리기가 $(dodok_why "$dodok_code" ${limits.stop})"

# 3. 설치 — 설정·토큰은 그대로
dodok_say "플러그인을 설치합니다(openclaw plugins install)."
dodok_openclaw ${seconds("install", limits.install)} plugins install "$dodok_tgz" --force --accept-capabilities
dodok_code=$?
dodok_step 설치
[ "$dodok_code" = 0 ] || dodok_fail "플러그인 설치가 $(dodok_why "$dodok_code" ${limits.install})"

# 4. 켜기
trap '' INT TERM HUP
dodok_write_result 1 ""
if ! dodok_finish ${BRING_UP_ATTEMPTS}; then
  # 새 플러그인 때문일 수 있다 — 사본이 있으면 옛것으로 되돌려 한 번 더. npm 이나 링크로 설치한 것은 사본을 두지 않는다
  dodok_failed="설치는 끝났지만 Gateway를 시작하지 못했습니다. 그 컴퓨터에서 ${gatewayStartCommand(input.cli)}를 실행하세요"
  if dodok_put_back; then
    dodok_say "새 플러그인으로 Gateway 가 뜨지 않아 이전 플러그인으로 되돌립니다."
    dodok_write_result 0 "새 플러그인으로 Gateway가 시작되지 않아 이전 플러그인으로 되돌렸습니다 ($dodok_steps)"
    if dodok_finish 1; then exit 1; fi
    dodok_failed="Gateway를 시작하지 못했습니다. 이전 플러그인으로 되돌렸습니다. 그 컴퓨터에서 ${gatewayStartCommand(input.cli)}를 실행하세요"
  fi
  dodok_write_result 0 "$dodok_failed ($dodok_steps)"
  exit 1
fi
dodok_write_result 1 ""
dodok_say "끝($dodok_steps)."
}

dodok_plugin_update "$@"
`;
}

/** 지킴이 — 한 번 보고 끝난다. 할 일이 없어졌으면(표시도 잠금도 없음) 스스로 등록을 지운다 */
export function renderGuardScript(
  input: ScriptCommon & {
    prologue?: string;
    /** 죽은 업데이트가 남긴 launchd 작업을 지우는 셸 */
    clearUpdate?: string;
  },
): string {
  const limits = input.limits ?? UPDATE_LIMITS;
  return `#!/bin/bash
# dodok — 원격 업데이트의 지킴이. 업데이트가 죽어 Gateway 가 꺼진 채면 켠다 — 손으로 돌리지 않는다.
dodok_guard() {
${input.prologue ?? "dodok_unregister() { :; }"}
${common(input)}
# 번호가 다시 쓰였을 수 있어 명령까지 본다
dodok_alive() { ps -o command= -p "$1" 2>/dev/null | grep -qF "$dodok_script"; }
dodok_leave() {
  rm -rf "$dodok_backup" "$(dirname "$dodok_result")"/download-*
  rm -f "$dodok_down" "$dodok_lock" "$dodok_log.from"
  ${input.clearUpdate ?? ":"}
  dodok_unregister
  exit 0
}
dodok_log_from=$(cat "$dodok_log.from" 2>/dev/null || echo "$dodok_log_from")
# 이 파일은 업데이트를 시작할 때 한 번만 쓴다
dodok_old=$(find "$0" -mmin +${GUARD_MINUTES})
if [ ! -f "$dodok_down" ]; then
  [ -f "$dodok_lock" ] || dodok_leave
  # 내리기 전에 죽은 스크립트 — 막 시작한 것일 수 있어 1분은 둔다
  if ! dodok_alive "$(cat "$dodok_lock")" && [ -n "$(find "$dodok_lock" -mmin +1)" ]; then
    dodok_write_result 0 "업데이트가 중단됐습니다. Gateway는 변경되지 않았습니다"
    dodok_leave
  fi
  exit 0
fi
dodok_read_mark() {
  local line
  line=$(cat "$dodok_down" 2>/dev/null)
  [[ "$line" =~ ^[0-9]+\\ [0-9]+\\ [0-9]+\\ [0-9]+\\ [01]\\ [0-9]+$ ]] || return 1
  read -r dodok_main dodok_beat_at dodok_mark_stopped dodok_old_pid dodok_mark_native dodok_mark_port <<< "$line"
}
# 꼴이 틀리면 이번에는 아무것도 하지 않는다
dodok_read_mark || { [ -z "$dodok_old" ] || dodok_leave; exit 0; }
if dodok_alive "$dodok_main"; then
  [ "$(($(date +%s) - dodok_beat_at))" -ge ${seconds("margin", limits.margin)} ] || exit 0
  # 컴퓨터가 막 깨어났을 수 있다 — 조금 뒤에 다시 본다
  sleep 3
  dodok_read_mark || exit 0
  [ "$(($(date +%s) - dodok_beat_at))" -ge ${limits.margin} ] || exit 0
  dodok_kill_tree KILL "$dodok_main"
fi
dodok_stopped_at=$dodok_mark_stopped
[ "$dodok_mark_native" = 1 ] || dodok_native=0
[ "$dodok_mark_port" != 0 ] || dodok_port=''
dodok_say "업데이트가 끝나지 못했습니다. Gateway 를 켭니다."
dodok_mend
dodok_write_result 0 "업데이트가 중단됐습니다. Gateway를 다시 시작했습니다"
if dodok_bring_up 1; then dodok_leave; fi
dodok_write_result 0 "업데이트가 중단됐고 Gateway를 시작하지 못했습니다. 그 컴퓨터에서 ${gatewayStartCommand(input.cli)}를 실행하세요"
[ -z "$dodok_old" ] || dodok_leave
exit 1
}

dodok_guard "$@"
`;
}
