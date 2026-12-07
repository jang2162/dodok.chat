import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import packageJson from "../package.json" with { type: "json" };

/**
 * 표시용 서버 판 — `<package.json version> (<빌드 해시 7자>)`. 판 번호는 기능 묶음을 배포할 때 손으로 올리고, 해시는 Docker 빌드가
 * 이미지의 /app/build-id 에 남긴 소스 내용 해시다(Dockerfile 의 server-id 단계). 커밋 해시가 아닌 까닭: .dockerignore 가 .git 을
 * 빼고 Komodo 배포에는 git 으로 계산해 넘길 단계가 없다. DODOK_BUILD_ID 가 파일보다 앞선다. 둘 다 없으면(Docker 밖 개발) `dev`
 */
export function serverVersionLabel(
  opts: { env?: NodeJS.ProcessEnv; buildIdFile?: string; moduleUrl?: string } = {},
): string {
  const env = opts.env ?? process.env;
  const id =
    env.DODOK_BUILD_ID?.trim() || readBuildId(opts.buildIdFile ?? defaultBuildIdFile(opts.moduleUrl));
  return `${packageJson.version} (${id ? id.slice(0, 7) : "dev"})`;
}

/**
 * 기본 build-id 자리 — cwd 가 아니라 이 모듈의 한 칸 위. 번들(/app/dist/main.js)이면 /app/build-id, tsx 로 src/version.ts 를
 * 돌리면 apps/server/build-id(없으니 dev). cwd 를 따르면 컨테이너 밖 자리에서 띄울 때 말없이 dev 가 된다
 */
export function defaultBuildIdFile(moduleUrl: string = import.meta.url): string {
  return join(dirname(fileURLToPath(moduleUrl)), "..", "build-id");
}

function readBuildId(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}
