# sillplate 바꿈 — 이 프로젝트에서 바꾸는 규칙

## `@sillplate/telemetry` 를 쓰지 않는다

바꾸는 절: `sillplate/02-packages-config.md` 「모든 명령을 `--import ./dist/instrument.js` 로 띄운다」

트레이스를 보낼 곳이 없고 로거는 자기 것(`apps/server/src/logger.ts`)이다. `instrument.ts` 를 만들지 않는다. 그 패키지의 `safeError` 가 하는 일은 `apps/server/src/safe-error.ts` 가 한다.

- **Why:** 자동 계측이 OpenTelemetry 패키지를 여럿 끌어온다.
- **How to apply:** 오류를 글자로 풀어 싣거나 콘솔에 내는 자리를 더하면 `withoutValues` 를 지나게 하고, `apps/server/test/safe-error.test.ts` 로 행의 값이 남지 않는지 본다.
