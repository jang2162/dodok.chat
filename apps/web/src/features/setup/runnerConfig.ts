import type { RunnerConfigSnippet } from "@dodok/shared";

/**
 * 러너 설정 파일 예시 — 웹 화면은 그리지 않는다(러너가 첫 실행에 터미널에서 묻는다). 러너의 `RunnerConfigFile`(packages/claude-runner
 * config.ts)과 같은 꼴, 서버 llms.txt 안내서의 첫 예시와 같은 값 — 천장 없는 기본 꼴이라 서버가 준 조각(serverUrl·tokenFile)뿐이다.
 * 루트·권한 상한은 앱(러너 상세의 「실행 설정」)에서, 에이전트도 앱에서 만든다(러너 설정 앱 스펙). 평소 로그인이라 programs.claude.configDir
 * 도 없다. 토큰 원문은 싣지 않는다(tokenFile). 서버 `test/setup.llms.test.ts` 가 이 결과를 `RunnerConfigFile` 로 파싱해 대조한다 —
 * 그래서 이 파일은 React·`@/` 를 들이지 않는다
 */
export function runnerConfigExample(snippet: RunnerConfigSnippet): string {
  return JSON.stringify({ serverUrl: snippet.serverUrl, tokenFile: snippet.tokenFile }, null, 2);
}
