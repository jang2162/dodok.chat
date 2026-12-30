import { roleInChannel } from "../channels/seats";
import {
  BoardAnswerBody,
  BoardCommentBody,
  BoardItemAcceptBody,
  type BoardItemDetail,
  BoardItemReadBody,
  BoardItemWaitBody,
  BoardPatchBody,
  BoardProjectBody,
  BoardRefreshBody,
  type BoardSettings,
  BoardItemCloseBody,
  BoardItemCreateBody,
  BoardItemPatchBody,
  BoardItemReopenBody,
  BoardTreeRemoveBody,
  BoardItemsQuery,
  BoardOverviewGroup,
  BoardOverviewQuery,
  BoardItemStartBody,
  BoardLinkBody,
  Id,
  PROJECT_FRESH_MS,
  prOfUrl,
  roleAtLeast,
} from "@dodok/shared";
import { inArray } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Auth } from "../../auth";
import { requireAtLeast } from "../../auth/policies";
import { requireSession, sessionUser } from "../../auth/routes";
import { inSection } from "../../http/in-section";
import { parseBody, parseParams, parseQuery } from "../../http/validate";
import { assertChannelWritable, loadReadableChannel } from "../channels/service";
import { connectableProjects, ownsProjects } from "./project-store";
import { connectProject, disconnectProject, type ProjectReads } from "./projects";
import { answerQuestions, resendAnswer } from "./questions";
import {
  acceptItem,
  addComment,
  addItem,
  addLink,
  type BoardCaller,
  closeItem,
  createBoard,
  editItem,
  readItem,
  removeLink,
  reopenItem,
  patchBoard,
  waitItem,
} from "./service";
import { type BoardConnections, boardSettings } from "./settings";
import { agents } from "../../db/schema";
import { myTurnTotal, overview, overviewItems } from "./overview";
import type { ProjectPaths } from "../runners/project-paths";
import type { BoardTreeKeeper } from "./trees";
import { type BoardStartDeps, briefFor, startItem } from "./start";
import {
  type BoardItem,
  boardOfChannel,
  boardView,
  itemDetail,
  listItems,
  readableBoard,
  readableItem,
} from "./store";

const ROOT = "/api/v1/orgs/:orgSlug";
const Params = z.object({ id: Id });
const LinkParams = z.object({ id: Id, linkId: Id });

/**
 * 현황판(현황판 스펙 5.8). 모든 처리기는 읽을 수 있는 채널인지를 먼저 본다 — 못 읽는 채널의 것은 없는 것과 같은 404 다. 쓰기는 그 채널에
 * 쓸 수 있는 멤버, 만들기와 담당 봇은 관리자, 맡기기는 세션을 만들 수 있는 사람, 답하기는 지목된 사람과 관리자
 */
export function registerBoardRoutes(
  fastify: FastifyInstance,
  ctx: BoardStartDeps & {
    treeKeeper: BoardTreeKeeper;
    paths: Pick<ProjectPaths, "check">;
    auth: Auth;
    workspaceId: string;
    connections: BoardConnections;
    reads: ProjectReads;
  },
): void {
  const { db } = ctx;
  const opts = { onRequest: requireSession(ctx), config: { orgOnly: true } };
  const idOf = (request: FastifyRequest) => parseParams(Params, request.params).id;
  const callerOf = (request: FastifyRequest): BoardCaller => {
    const { id } = sessionUser(request);
    return { reader: id, by: { type: "user", id }, userId: id };
  };
  /** 항목을 바꾸는 처리기 — 답은 늘 바뀐 상세다 */
  const changing = (work: (request: FastifyRequest, caller: BoardCaller) => Promise<BoardItem>) =>
    inSection(db, async (request: FastifyRequest): Promise<BoardItemDetail> => {
      const caller = callerOf(request);
      return itemDetail(db, await work(request, caller), caller.userId);
    });
  const created =
    (handler: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const body = await handler(request, reply);
      return reply.code(201).send(body);
    };

  fastify.get(
    `${ROOT}/channels/:id/board`,
    opts,
    inSection(db, async (request) => {
      const user = sessionUser(request);
      const channel = await loadReadableChannel(db, idOf(request), user.workspaceId, user.id);
      return boardView(db, await boardOfChannel(db, channel.id), user.id);
    }),
  );
  fastify.post(
    `${ROOT}/channels/:id/board`,
    opts,
    created(
      inSection(db, async (request) => {
        const user = sessionUser(request);
        const channel = await loadReadableChannel(db, idOf(request), user.workspaceId, user.id);
        requireAtLeast(await roleInChannel(db, channel, user), "admin");
        return boardView(db, await createBoard(ctx, channel.id, user.id), user.id);
      }),
    ),
  );
  fastify.patch(
    `${ROOT}/boards/:id`,
    opts,
    inSection(db, async (request) => {
      const user = sessionUser(request);
      const caller = callerOf(request);
      // 못 읽는 채널의 것은 역할을 보기 전에 없는 것과 같다
      const board = await readableBoard(db, user.id, idOf(request));
      const channel = await loadReadableChannel(db, board.channelId, user.workspaceId, user.id);
      requireAtLeast(await roleInChannel(db, channel, user), "admin");
      const patch = parseBody(BoardPatchBody, request.body);
      return boardView(db, await patchBoard(ctx, caller, board.id, patch), user.id);
    }),
  );
  fastify.get(
    `${ROOT}/boards/:id/settings`,
    opts,
    inSection(db, async (request) => {
      const user = sessionUser(request);
      const board = await readableBoard(db, user.id, idOf(request));
      const admin = roleAtLeast(user.role, "admin");
      if (!admin && !(await ownsProjects(db, user.id))) requireAtLeast(user.role, "admin");
      return {
        ...(admin ? await boardSettings(db, ctx.connections, board) : { outdated: [] }),
        connectable: await connectableProjects(db, user.id, board.channelId),
      } satisfies BoardSettings;
    }),
  );
  fastify.post(
    `${ROOT}/boards/:id/projects`,
    opts,
    inSection(db, async (request) => {
      const caller = callerOf(request);
      const { userId } = caller;
      const body = parseBody(BoardProjectBody, request.body);
      const board = await connectProject(ctx, { ...caller, userId: userId! }, idOf(request), body);
      // 답을 붙들지 않는다 — 읽으면 board.changed 로 온다
      db.detached(() => void ctx.reads.refresh(board.id, 0));
      return boardView(db, board, userId!);
    }),
  );
  fastify.delete(
    `${ROOT}/boards/:id/projects/:linkId`,
    opts,
    inSection(db, async (request) => {
      const user = sessionUser(request);
      const { id, linkId } = parseParams(LinkParams, request.params);
      const caller = { ...callerOf(request), userId: user.id };
      const board = await disconnectProject(ctx, caller, id, linkId, roleAtLeast(user.role, "admin"));
      return boardView(db, board, user.id);
    }),
  );
  // 러너의 답을 기다리는 동안 DB 의 구역을 잡지 않는다
  fastify.post(`${ROOT}/boards/:id/refresh`, opts, async (request) => {
    const user = sessionUser(request);
    const { auto } = parseBody(BoardRefreshBody, request.body);
    const id = idOf(request);
    await db.section(async () => assertChannelWritable(db, (await readableBoard(db, user.id, id)).channelId));
    await ctx.reads.refresh(id, auto ? PROJECT_FRESH_MS : undefined);
    return db.section(async () => boardView(db, await readableBoard(db, user.id, id), user.id));
  });
  fastify.get(
    `${ROOT}/boards/:id/items`,
    opts,
    inSection(db, async (request) => {
      const user = sessionUser(request);
      const board = await readableBoard(db, user.id, idOf(request));
      return listItems(db, board, user.id, parseQuery(BoardItemsQuery, request.query));
    }),
  );
  fastify.post(
    `${ROOT}/boards/:id/items`,
    opts,
    created(
      changing((request, caller) =>
        addItem(ctx, caller, idOf(request), parseBody(BoardItemCreateBody, request.body)),
      ),
    ),
  );
  fastify.get(
    `${ROOT}/board-items/overview`,
    opts,
    inSection(db, async (request) => overview(db, sessionUser(request).id)),
  );
  // 사이드바의 숫자
  fastify.get(
    `${ROOT}/board-items/my-turn`,
    opts,
    inSection(db, async (request) => ({ total: await myTurnTotal(db, sessionUser(request).id) })),
  );
  fastify.get(
    `${ROOT}/board-items/overview/:group`,
    opts,
    inSection(db, async (request) => {
      const { group } = parseParams(z.object({ group: BoardOverviewGroup }), request.params);
      const { cursor } = parseQuery(BoardOverviewQuery, request.query);
      return overviewItems(db, sessionUser(request).id, group, cursor);
    }),
  );
  fastify.get(
    `${ROOT}/board-items/:id`,
    opts,
    changing((request) => readableItem(db, sessionUser(request).id, idOf(request))),
  );
  fastify.patch(
    `${ROOT}/board-items/:id`,
    opts,
    changing((request, caller) =>
      editItem(ctx, caller, idOf(request), parseBody(BoardItemPatchBody, request.body)),
    ),
  );
  fastify.get(`${ROOT}/board-items/:id/brief`, opts, async (request) => {
    const read = async () => db.section(async () => briefFor(ctx, callerOf(request), idOf(request)));
    const brief = await read();
    if (brief.gone.length === 0) return brief;
    // 맡기기를 막는 표시다 — 그사이 폴더가 돌아왔는지 다시 확인하고 답한다
    const tokens = await db.section(async () =>
      db
        .selectDistinct({ id: agents.runnerTokenId })
        .from(agents)
        .where(
          inArray(
            agents.id,
            brief.gone.map((g) => g.agentId),
          ),
        ),
    );
    await Promise.all(tokens.map(async ({ id }) => (id === null ? undefined : ctx.paths.check(id))));
    return read();
  });
  fastify.post(
    `${ROOT}/board-items/:id/start`,
    opts,
    changing((request, caller) =>
      startItem(ctx, caller, idOf(request), parseBody(BoardItemStartBody, request.body)),
    ),
  );
  fastify.post(
    `${ROOT}/board-items/:id/close`,
    opts,
    changing((request, caller) =>
      closeItem(ctx, caller, idOf(request), parseBody(BoardItemCloseBody, request.body)),
    ),
  );
  // 러너의 답을 기다리는 동안 DB 의 구역을 잡지 않는다
  const treeWork =
    (work: (itemId: string, request: FastifyRequest) => Promise<void>) =>
    async (request: FastifyRequest): Promise<BoardItemDetail> => {
      const user = sessionUser(request);
      const id = idOf(request);
      await db.section(async () => readableItem(db, user.id, id));
      await work(id, request);
      return db.section(async () => itemDetail(db, await readableItem(db, user.id, id), user.id));
    };
  fastify.post(
    `${ROOT}/board-items/:id/tree/refresh`,
    opts,
    treeWork(async (id) => ctx.treeKeeper.refresh(id)),
  );
  fastify.post(
    `${ROOT}/board-items/:id/tree/remove`,
    opts,
    treeWork(async (id, request) => {
      const { ignoredKey } = parseBody(BoardTreeRemoveBody, request.body);
      await db.section(async () =>
        assertChannelWritable(db, (await readableItem(db, sessionUser(request).id, id)).channelId),
      );
      await ctx.treeKeeper.removeByPerson(id, sessionUser(request).id, ignoredKey);
    }),
  );
  fastify.post(
    `${ROOT}/board-items/:id/reopen`,
    opts,
    changing((request, caller) =>
      reopenItem(ctx, caller, idOf(request), parseBody(BoardItemReopenBody, request.body).version),
    ),
  );
  fastify.post(
    `${ROOT}/board-items/:id/wait`,
    opts,
    changing((request, caller) =>
      waitItem(ctx, caller, idOf(request), parseBody(BoardItemWaitBody, request.body)),
    ),
  );
  fastify.post(
    `${ROOT}/board-items/:id/accept`,
    opts,
    changing((request, caller) =>
      acceptItem(ctx, caller, idOf(request), parseBody(BoardItemAcceptBody, request.body).version),
    ),
  );
  fastify.post(
    `${ROOT}/board-items/:id/read`,
    opts,
    changing((request, caller) =>
      readItem(ctx, caller, idOf(request), parseBody(BoardItemReadBody, request.body).seq),
    ),
  );
  fastify.post(
    `${ROOT}/board-questions/:id/answer`,
    opts,
    changing((request, caller) =>
      answerQuestions(ctx, caller, idOf(request), parseBody(BoardAnswerBody, request.body).answers),
    ),
  );
  fastify.post(
    `${ROOT}/board-questions/:id/resend`,
    opts,
    changing((request, caller) => resendAnswer(ctx, caller, idOf(request))),
  );
  fastify.post(
    `${ROOT}/board-items/:id/comments`,
    opts,
    changing((request, caller) =>
      addComment(ctx, caller, idOf(request), parseBody(BoardCommentBody, request.body).text),
    ),
  );
  fastify.post(
    `${ROOT}/board-items/:id/links`,
    opts,
    changing(async (request, caller) => {
      const body = parseBody(BoardLinkBody, request.body);
      const item = await addLink(ctx, caller, idOf(request), body);
      if (prOfUrl(body.url)) db.detached(() => void ctx.reads.refresh(item.boardId));
      return item;
    }),
  );
  fastify.delete(
    `${ROOT}/board-items/:id/links/:linkId`,
    opts,
    changing((request, caller) => {
      const { id, linkId } = parseParams(LinkParams, request.params);
      return removeLink(ctx, caller, id, linkId);
    }),
  );
}
