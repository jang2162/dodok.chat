// 프로그램에 넘기는 환경 변수 — 드라이버가 함께 쓴다

/**
 * CLI(와 그 도구가 여는 셸)로 넘기는 러너 env — SDK 기본값은 러너 env 전부라 러너 토큰·API 키가 샌다(ADR 0007 5.4).
 * 프록시·CA 는 사내 프록시·사설 CA 뒤에서 CLI 가 API 에 닿는 데 필요하고 비밀이 아니다(프록시 URL 에 자격을 넣은
 * 설정이면 그 자격도 CLI 로 간다 — CLI 가 그 프록시를 쓰려면 어차피 필요하다)
 */
export const ENV_ALLOWLIST: readonly string[] = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TERM",
  "TMPDIR",
  "SHELL",
  "USER",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "NO_PROXY",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
];

/**
 * 러너가 이 컴퓨터에 연 서버(dodok 도구, 프로그램의 API)로 가는 요청이 사람의 프록시를 지나지 않게 한다 — 그 요청에 토큰이 실린다.
 * `HTTP_PROXY` 만 있고 `NO_PROXY` 가 없으면 127.0.0.1 도 프록시로 보내는 프로그램이 있다(Codex 0.180.0 에서 잰 것)
 */
export function withDirectLoopback(env: Record<string, string>): Record<string, string> {
  // 프로그램마다 보는 이름이 달라 둘을 합쳐 같은 값으로 준다
  const given = [env.NO_PROXY ?? "", env.no_proxy ?? ""];
  const names = given.flatMap((value) => value.split(",")).map((name) => name.trim());
  // `*` 는 「모두 프록시를 지나지 않는다」인데 혼자 있을 때만 통한다
  const value = given.some((v) => v.trim() === "*")
    ? "*"
    : [...new Set([...names, "127.0.0.1", "localhost"])].filter(Boolean).join(",");
  return { ...env, NO_PROXY: value, no_proxy: value };
}
