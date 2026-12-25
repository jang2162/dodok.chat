import { randomBytes } from "node:crypto";
import type { TestProject } from "vitest/node";
import { createLogin, createTemplate, dropClones, NoTestServer } from "./pg";

declare module "vitest" {
  interface ProvidedContext {
    testDb: { template: string; login: { name: string; password: string } } | null;
  }
}

/** 스키마까지 올린 본 하나를 만들어 모든 시험 파일이 복제한다(helpers/db.ts). DB 가 필요 없는 시험만 돌릴 수도 있어, 없으면 쓰는 때에 알린다 */
export default async function setup(project: TestProject): Promise<(() => Promise<void>) | void> {
  const login = {
    name: `test_serve_${randomBytes(6).toString("hex")}`,
    password: randomBytes(16).toString("hex"),
  };
  let template: Awaited<ReturnType<typeof createTemplate>>;
  try {
    template = await createTemplate(login);
  } catch (err) {
    if (!(err instanceof NoTestServer)) throw err;
    process.stderr.write(`${err.message}\n`);
    project.provide("testDb", null);
    return;
  }
  project.provide("testDb", { template: template.name, login });
  return async () => {
    await dropClones(template.name);
    await template.drop();
    await createLogin.drop(login.name);
  };
}
