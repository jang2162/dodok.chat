import type { FastifyInstance } from "fastify";
import type { Auth } from "../../auth";
import { authorizeRead } from "../../auth/policies";
import { requirePolicy } from "../../auth/roles";
import { sessionUser } from "../../auth/routes";
import type { Db } from "../../db/client";
import { inSection } from "../../http/in-section";
import { decidableApprovals, recentConversations } from "./service";

export function registerHomeRoutes(
  fastify: FastifyInstance,
  ctx: { auth: Auth; db: Db; workspaceId: string },
): void {
  const { db } = ctx;
  const opts = { preHandler: requirePolicy(ctx, authorizeRead), config: { orgOnly: true } };
  fastify.get(
    "/api/v1/orgs/:orgSlug/home/approvals",
    opts,
    inSection(db, async (request) => {
      const { id, workspaceId } = sessionUser(request);
      return decidableApprovals(db, workspaceId, id, new Date());
    }),
  );
  fastify.get(
    "/api/v1/orgs/:orgSlug/home/conversations",
    opts,
    inSection(db, async (request) => recentConversations(db, sessionUser(request).id)),
  );
}
