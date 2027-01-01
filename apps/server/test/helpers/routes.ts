import type { FastifyInstance } from "fastify";

/** 서버에 등록된 주소 모두 — `GET /api/v1/auth/me` 꼴. HEAD 와 OPTIONS 는 뺀다 */
export function routesOf(fastify: FastifyInstance): string[] {
  const out: string[] = [];
  const path: string[] = [];
  for (const line of fastify.printRoutes({ commonPrefix: false, includeHooks: false }).split("\n")) {
    const at = line.search(/[^\s│├└─]/);
    if (at < 0) continue;
    const [, part, methods = ""] = /^(.*?)(?: \(([A-Z, ]+)\))?$/.exec(line.slice(at).trim())!;
    const depth = Math.max(0, Math.floor(at / 4) - 1);
    path.length = depth;
    path[depth] = part!;
    for (const m of methods.split(", "))
      if (m !== "" && m !== "HEAD" && m !== "OPTIONS") out.push(`${m} ${path.join("")}`);
  }
  return out;
}
