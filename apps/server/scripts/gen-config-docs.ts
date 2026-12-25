/** docs/guides/configuration.md 를 설정 스키마에서 만든다 — `pnpm -F @dodok/server config:docs`. 시험이 차이를 잡는다(test/config.test.ts) */
import { renderConfigDocs } from "@sillplate/config";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { configSchema } from "../src/config";

export const CONFIG_DOCS = resolve(import.meta.dirname, "../../../docs/guides/configuration.md");

export function configDocs(): string {
  const table = renderConfigDocs(configSchema, "서버 환경 변수");
  const [title, ...rest] = table.split("\n");
  return [
    title,
    "",
    "<!-- 만들어진 파일이다. apps/server/src/config.ts 를 고치고 pnpm -F @dodok/server config:docs 를 돌린다 -->",
    "",
    "서버가 읽는 변수 전부다. 배포할 때 무엇을 채우는지와 옛 이름은 [배포 문서](docker-deploy.md)에 있다.",
    "",
    "- 비밀인 변수는 `<이름>_FILE` 로 파일 경로를 줄 수 있다. 둘 다 주면 시작하지 않는다.",
    "- 빈 값(`KEY=`)은 없는 것으로 본다.",
    "- 지금 값은 `docker compose exec app dodok-server config check` 가 비밀을 가려 보여 준다.",
    "- 「공개」 는 로그인 없이 부르는 `GET /api/config` 에 나가는 이름이다.",
    ...rest,
  ].join("\n");
}

if (process.argv[1] === import.meta.filename) writeFileSync(CONFIG_DOCS, configDocs());
