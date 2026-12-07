import { readFileSync } from "node:fs";
import { join } from "node:path";
import packageJson from "../package.json" with { type: "json" };

/**
 * 표시용 서버 판 — `<package.json version> (<빌드 해시 7자>)`. 판 번호는 기능 묶음을 배포할 때 손으로 올리고, 해시는 Docker 빌드가
 * 이미지의 /app/build-id 에 남긴 소스 내용 해시다(Dockerfile 의 server-id 단계). 커밋 해시가 아닌 까닭: .dockerignore 가 .git 을
 * 빼고 Komodo 배포에는 git 으로 계산해 넘길 단계가 없다. DODOK_BUILD_ID 가 파일보다 앞선다. 둘 다 없으면(Docker 밖 개발) `dev`
 */
export function serverVersionLabel(opts: { env?: NodeJS.ProcessEnv; buildIdFile?: string } = {}): string {
  const env = opts.env ?? process.env;
  const id = env.DODOK_BUILD_ID?.trim() || readBuildId(opts.buildIdFile ?? join(process.cwd(), "build-id"));
  return `${packageJson.version} (${id ? id.slice(0, 7) : "dev"})`;
}

function readBuildId(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}
