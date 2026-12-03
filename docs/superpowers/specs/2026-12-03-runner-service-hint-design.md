# 터미널 러너의 서비스 안내 — 짧은 설계

날짜: 2026-12-03 · 상태: 승인(2026-12-03) · 잇는 설계: `2026-11-27-runner-service-command-design.md`

## 왜

사용자 요청: 러너를 띄울 때 서비스가 꺼져 있으면 서비스로 켜는 방법을 로그로 안내한다. 지금은 `dodok-runner` 를 터미널에서 띄워도 `dodok-runner service` 이야기를 하지 않아, 백그라운드 실행이 있다는 것을 모르거나 서비스가 이미 돌고 있는데 터미널에서 하나 더 띄워 둘 중 하나가 끊긴다(같은 토큰 — 코드 2).

## 정한 것 (사용자 승인)

터미널에서 띄운 러너(env `DODOK_RUNNER_SERVICE` 없음)가 실행을 시작할 때 서비스 상태를 한 번 보고 한 줄을 로그로 남긴다.

| 상태 | 줄(고정 문구) |
| --- | --- |
| 등록 안 됨 | `백그라운드로 두려면: dodok-runner service install (재부팅 뒤 자동 시작)` |
| 등록됐지만 꺼짐 | `서비스가 꺼져 있습니다 — 켜려면 Ctrl+C 로 이 러너를 끄고 dodok-runner service start` |
| 서비스가 돌고 있음 | `서비스로 도는 러너가 있습니다 — 둘을 함께 띄우면 하나가 끊깁니다` (경고 수준) |

- 서비스로 뜬 러너 자신(`DODOK_RUNNER_SERVICE` 있음), 지원하지 않는 OS(`serviceKindFor` 가 null), 상태를 못 읽음(명령 실패·시간 초과)이면 아무것도 남기지 않는다 — 안내 때문에 시작이 실패하거나 늦어지지 않는다(상태 읽기는 시작을 막지 않고, 상한 3초).
- `--config` 가 기본 자리가 아니어도 같은 서비스 하나(라벨 `chat.dodok.runner` / 유닛 `dodok-runner`)를 본다 — 서비스는 머신에 하나다.
- `service`·`setup`·`token`·`--check-config`·`--version` 같은 하위 명령에서는 남기지 않는다(러너 실행 길에서만).

## 접근

1. (고른 것) 실행 시작 때 기존 `service.ts` 의 상태 읽기(`parseLaunchctlPrint`·systemd 상태)를 재사용해 한 줄. 
2. 버림: `service status` 출력만 고치기 — 터미널 러너를 띄우는 사람은 그 명령을 부르지 않는다.

## 빌더에게 남긴 것

- 함수 자리: `packages/claude-runner/src/service.ts` 에 `serviceHint(deps): Promise<{ level: "info" | "warn"; text: string } | null>`(OS 명령은 기존 deps 로 주입), 부르는 곳은 `packages/claude-runner/src/main.ts` 의 러너 실행 갈래.
- 시험: `packages/claude-runner/test/service.test.ts` — 상태 셋 × launchd·systemd, 서비스 env 면 null, 명령 실패면 null. `main.test.ts` 는 실행 갈래에서 부르는지(필요하면).
- 문서: `docs/guides/docker-deploy.md` 「백그라운드로 띄우기」에 한 줄, 러너 `README.md` 의 같은 절.
- 판본은 올리지 않는다(릴리스는 사람이 정한다).
