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
