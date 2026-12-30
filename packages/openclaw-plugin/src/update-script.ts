/**
 * 원격 업데이트가 Gateway 밖에서 돌리는 bash 둘의 본문. 지키는 것은 하나다 — 어떤 일이 있어도 Gateway 는 다시 켜진다.
 *
 * - 업데이트 스크립트: 내리기 전에 할 수 있는 확인을 모두 하고, 내리고, 설치하고, 켠다. 단계마다 상한이 있고 넘으면 그 명령의 프로세스만 끝낸다.
 * - 지킴이: 10초마다 따로 도는 짧은 스크립트. 업데이트 스크립트가 죽었거나 제 시간을 넘겼는데 Gateway 가 꺼져 있으면 켠다. 우리가 내렸다는
 *   표시(paths.down)가 있을 때만 켜므로 사람이 끈 Gateway 는 건드리지 않는다.
 *
 * bash 3.2(macOS 기본)에서도 돌게 `wait -n`·연관 배열·`timeout` 을 쓰지 않는다. `openclaw` 를 import 하지 않는다 — 단위 시험 대상
 */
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
  /** 단계의 상한에 더해, 지킴이가 스크립트를 멈춘 것으로 보기까지 */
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

/** 이보다 오래된 표시는 이번 업데이트의 것이 아니다 — 그 뒤에 사람이 끈 것일 수 있어 켜지 않는다 */
const DOWN_STALE_MINUTES = 60;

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
  limits?: UpdateLimits;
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
dodok_running() { return 1; }
dodok_native_start() { return 1; }`;
  if (service.kind === "launchd")
    return `dodok_native=1
dodok_launchctl=${quote("launchctl", service.launchctl)}
dodok_running() { "$dodok_launchctl" print ${quote("target", service.target)} 2>/dev/null | grep -q 'pid = '; }
dodok_native_start() { dodok_limit ${limit} "$dodok_launchctl" bootstrap ${quote("domain", service.domain)} ${quote("plist", service.plist)}; }`;
  return `dodok_native=1
dodok_systemctl=${quote("systemctl", service.systemctl)}
dodok_running() { "$dodok_systemctl" --user is-active --quiet ${quote("unit", service.unit)}; }
dodok_native_start() { dodok_limit ${limit} "$dodok_systemctl" --user start ${quote("unit", service.unit)}; }`;
}

/** 두 스크립트가 함께 쓰는 함수 */
function common(input: ScriptCommon): string {
  const limits = input.limits ?? UPDATE_LIMITS;
  const port = input.port === undefined ? "" : String(seconds("port", input.port));
  return `set -u
dodok_result=${quote("result", input.paths.result)}
dodok_lock=${quote("lock", input.paths.lock)}
dodok_down=${quote("down", input.paths.down)}
dodok_script=${quote("script", input.paths.script)}
dodok_port='${port}'
dodok_steps=''

dodok_say() { printf '%s dodok: %s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

# 자식까지 끝낸다 — 자기 묶음으로 갈라져 나간 자식도 있어 부모 번호로 따라간다
dodok_kill_tree() {
  local child
  for child in $(pgrep -P "$2" 2>/dev/null); do dodok_kill_tree "$1" "$child"; done
  kill "-$1" "$2" 2>/dev/null
}
# dodok_limit <초> <명령...> — 넘으면 그 명령과 자식만 끝내고 124. 뒤에서 돌리고 짧게 자며 보므로 신호가 바로 듣는다
dodok_limit() {
  local limit="$1" pid end
  shift
  "$@" </dev/null &
  pid=$!
  end=$((SECONDS + limit))
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$SECONDS" -ge "$end" ]; then
      dodok_kill_tree TERM "$pid"
      sleep 1
      dodok_kill_tree KILL "$pid"
      wait "$pid" 2>/dev/null
      return 124
    fi
    sleep 0.2
  done
  wait "$pid"
}

# openclaw — Gateway 를 돌리던 것을 먼저 쓴다. PATH 의 것은 판이 다를 수 있고, 새 판이면 gateway start 가 OpenClaw 의 업데이트부터 한다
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
    dodok_limit 10 "\${DODOK_OPENCLAW_NODE:-node}" -e '
const fs = require("fs");
const env = process.env;
const out = { ok: env.DODOK_RESULT_OK === "1", at: new Date().toISOString() };
if (env.DODOK_RESULT_MESSAGE) out.message = env.DODOK_RESULT_MESSAGE.slice(0, 400);
if (env.DODOK_RESULT_STEPS) out.steps = env.DODOK_RESULT_STEPS;
fs.writeFileSync(env.DODOK_RESULT_FILE + ".tmp", JSON.stringify(out) + "\\n");
fs.renameSync(env.DODOK_RESULT_FILE + ".tmp", env.DODOK_RESULT_FILE);
' || dodok_say "결과 파일을 쓰지 못했습니다"
}

${serviceFunctions(input.service, seconds("native", limits.native))}

dodok_ready() {
  dodok_running || return 1
  [ -z "$dodok_port" ] || (exec 3<>"/dev/tcp/127.0.0.1/$dodok_port") 2>/dev/null
}
dodok_wait_ready() {
  local end=$((SECONDS + $1))
  until dodok_ready; do
    [ "$SECONDS" -lt "$end" ] || return 1
    sleep 0.5
  done
}
# 켠다 — 돌던 서비스 정의를 그대로 올리고, 안 되면 openclaw 로. 정말 떴는지까지 본다
dodok_bring_up() {
  local attempt
  for attempt in 1 2 3; do
    dodok_touch_down ${limits.native + limits.ready * 2 + limits.start}
    if [ "$dodok_native" = 1 ]; then
      dodok_say "Gateway 를 켭니다($attempt번째)."
      dodok_running || dodok_native_start
      dodok_wait_ready ${seconds("ready", limits.ready)} && return 0
    fi
    dodok_say "openclaw gateway start 로 켭니다($attempt번째)."
    if dodok_openclaw ${seconds("start", limits.start)} gateway start; then
      [ "$dodok_native" = 1 ] || return 0
      dodok_wait_ready ${limits.ready} && return 0
    fi
  done
  return 1
}
# 우리가 내렸다는 표시 — <스크립트의 pid> <이때까지 끝나지 않으면 멈춘 것>
dodok_touch_down() { printf '%s %s\\n' "$$" "$(($(date +%s) + $1 + ${seconds("margin", limits.margin)}))" > "$dodok_down"; }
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
  rm -f "$dodok_lock"
  dodok_unregister
}
trap dodok_cleanup EXIT
# 내리기 전의 실패 — Gateway 는 그대로다
dodok_refuse() {
  dodok_say "하지 않습니다: $1"
  dodok_write_result 0 "$1. Gateway는 변경되지 않았습니다"
  exit 1
}
# 내린 뒤의 실패 — 옛 플러그인으로 다시 켠다
dodok_fail() {
  trap '' INT TERM HUP
  dodok_say "실패: $1"
  dodok_write_result 0 "$1. 이전 플러그인으로 Gateway를 다시 시작했습니다 ($dodok_steps)"
  dodok_finish || dodok_write_result 0 "$1. Gateway를 시작하지 못했습니다. 그 컴퓨터에서 openclaw gateway start를 실행하세요 ($dodok_steps)"
  exit 1
}
dodok_finish() {
  dodok_bring_up || { dodok_say "Gateway를 시작하지 못했습니다"; return 1; }
  dodok_step 켜기
  rm -f "$dodok_down"
}
dodok_why() { if [ "$1" = 124 ]; then echo "$2초 안에 끝나지 않았습니다"; else echo "실패했습니다"; fi; }

echo "$$" > "$dodok_lock"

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
tar -tzf "$dodok_tgz" 2>/dev/null | grep -qx 'package/openclaw.plugin.json' || dodok_refuse "받은 플러그인 파일을 열지 못했습니다"
dodok_state=$(dirname "$(dirname "$dodok_result")")
for dodok_place in "$dodok_state" "$dodok_state/extensions"; do
  [ -d "$dodok_place" ] || continue
  dodok_probe=$(mktemp "$dodok_place/.dodok-XXXXXX" 2>/dev/null) || dodok_refuse "$dodok_place 폴더에 쓸 수 없습니다"
  rm -f "$dodok_probe"
done
if [ "$dodok_native" = 1 ] && ! dodok_running; then
  dodok_say "서비스가 도는 것을 확인하지 못해 openclaw 로만 켭니다"
  dodok_native=0
fi
sleep ${seconds("stopDelaySeconds", input.stopDelaySeconds)}
dodok_step 확인

# 2. 내리기 — 실패해도 반쯤 내려갔을 수 있어 내린 것으로 친다
trap 'dodok_fail "업데이트가 중단됐습니다"' INT TERM HUP
dodok_say "Gateway 를 내립니다(openclaw gateway stop)."
dodok_touch_down ${seconds("stop", limits.stop)}
dodok_openclaw ${limits.stop} gateway stop --force
dodok_code=$?
dodok_step 내리기
[ "$dodok_code" = 0 ] || dodok_fail "Gateway 내리기가 $(dodok_why "$dodok_code" ${limits.stop})"

# 3. 설치 — 설정·토큰은 그대로
dodok_say "플러그인을 설치합니다(openclaw plugins install)."
dodok_touch_down ${seconds("install", limits.install)}
dodok_openclaw ${limits.install} plugins install "$dodok_tgz" --force --accept-capabilities
dodok_code=$?
dodok_step 설치
[ "$dodok_code" = 0 ] || dodok_fail "플러그인 설치가 $(dodok_why "$dodok_code" ${limits.install})"

# 4. 켜기
trap '' INT TERM HUP
dodok_write_result 1 ""
if ! dodok_finish; then
  dodok_write_result 0 "설치는 끝났지만 Gateway를 시작하지 못했습니다. 그 컴퓨터에서 openclaw gateway start를 실행하세요 ($dodok_steps)"
  exit 1
fi
dodok_say "끝($dodok_steps)."
}

dodok_plugin_update "$@"
`;
}

/** 지킴이 — 한 번 보고 끝난다. 할 일이 없어졌으면(표시도 잠금도 없음) 스스로 등록을 지운다 */
export function renderGuardScript(input: ScriptCommon & { prologue?: string }): string {
  return `#!/bin/bash
# dodok — 원격 업데이트의 지킴이. 업데이트가 죽어 Gateway 가 꺼진 채면 켠다 — 손으로 돌리지 않는다.
dodok_guard() {
${input.prologue ?? "dodok_unregister() { :; }"}
${common(input)}
find "$dodok_down" -mmin +${DOWN_STALE_MINUTES} -delete 2>/dev/null
# 번호가 다시 쓰였을 수 있어 명령까지 본다
dodok_alive() { ps -o command= -p "$1" 2>/dev/null | grep -qF "$dodok_script"; }
if [ ! -f "$dodok_down" ]; then
  [ -f "$dodok_lock" ] || { dodok_unregister; exit 0; }
  # 내리기 전에 죽은 스크립트 — 막 시작한 것일 수 있어 1분은 둔다
  if ! dodok_alive "$(cat "$dodok_lock")" && [ -n "$(find "$dodok_lock" -mmin +1)" ]; then
    dodok_write_result 0 "업데이트가 중단됐습니다. Gateway는 변경되지 않았습니다"
    rm -f "$dodok_lock"
    dodok_unregister
  fi
  exit 0
fi
read -r dodok_pid dodok_until < "$dodok_down"
if dodok_alive "$dodok_pid"; then
  [ "$(date +%s)" -ge "$dodok_until" ] || exit 0
  dodok_kill_tree KILL "$dodok_pid"
fi
dodok_say "업데이트가 끝나지 못했습니다. Gateway 를 켭니다."
dodok_running || dodok_write_result 0 "업데이트가 중단됐습니다. Gateway를 다시 시작했습니다"
dodok_bring_up || exit 1
rm -f "$dodok_down" "$dodok_lock"
dodok_unregister
}

dodok_guard "$@"
`;
}
