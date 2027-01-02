/**
 * 푸시 알림의 wire 사본(데스크톱 스펙 6.5) — 실제 서버를 띄워 멘션 글 → 푸시 트리거 → 거르기 → onDeliver → 버스 me.notify →
 * 그 사람의 user 룸까지 한 줄로 지나는지 본다. 웹 구독·기기가 하나도 없어도 간다. 단위 시험(push.service·realtime.events)은
 * app.ts 의 onDeliver 배선을 지나지 않는다 — 그 줄이 빠지면 여기서 걸린다.
 */
import type { ServerToClientEvents } from "@dodok/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { createChannel } from "../src/modules/channels/service";
import { createUserMessage } from "../src/modules/messages/service";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { seedConversation } from "./helpers/seed";
import { connectWire, recordEvents, waitFor, type WireClient } from "./helpers/wire";

type Who = "owner" | "mia" | "kim";
const WHO: Who[] = ["owner", "mia", "kim"];
const EVENTS: (keyof ServerToClientEvents)[] = ["me.notify"];

describe("me.notify — 멘션된 사람의 소켓만 받는다", () => {
  let app: App;
  const tokens = {} as Record<Who, string>;
  const ids = {} as Record<Who, string>;
  const sockets = {} as Record<Who, WireClient>;

  beforeAll(async () => {
    app = await bootTestApp();
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    tokens.owner = (await login(app)).cookie;
    ids.owner = app.ownerUserId;
    for (const who of ["mia", "kim"] as const) {
      const user = await userWithRole(app, `wm-${who}`, "member");
      tokens[who] = user.cookie;
      ids[who] = user.id;
    }
  });
  afterEach(() => {
    for (const who of WHO) sockets[who]?.close();
  });
  afterAll(async () => {
    await app.close();
  });

  it("owner 가 mia 를 부르면 mia 만, 이어서 kim 을 부르면 kim 만 받는다", async () => {
    for (const who of WHO) sockets[who] = await connectWire(app, tokens[who]);
    const seen = Object.fromEntries(WHO.map((who) => [who, recordEvents(sockets[who], EVENTS)])) as Record<
      Who,
      { event: keyof ServerToClientEvents; payload: unknown }[]
    >;
    const channel = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: ids.owner,
      name: "wire-mirror",
    });
    const conversationId = await seedConversation(app.db, channel.id);

    const toMia = waitFor(sockets.mia, "me.notify", (p) => p.notification.channelId === channel.id);
    await createUserMessage(app.db, app.bus, {
      conversationId,
      authorId: ids.owner,
      bodyMd: "@wm-mia 봐 줘",
      clientMsgId: "wm-1",
    });
    const got = await toMia;
    expect(got.notification).toMatchObject({ kind: "mention", channelId: channel.id });

    // 같은 소켓은 순서를 지킨다 — kim 이 둘째 알림을 받았으면 첫째가 kim 에게 갔다면 이미 와 있다
    const toKim = waitFor(sockets.kim, "me.notify", (p) => p.notification.channelId === channel.id);
    await createUserMessage(app.db, app.bus, {
      conversationId,
      authorId: ids.owner,
      bodyMd: "@wm-kim 너도",
      clientMsgId: "wm-2",
    });
    await toKim;
    // owner(작성자) 소켓은 ack 왕복 뒤에 본다 — 앞서 보낸 것이 있었다면 그 전에 닿아 있다
    expect((await sockets.owner.emitWithAck("channel.subscribe", { channelId: channel.id })).ok).toBe(true);
    expect((await sockets.mia.emitWithAck("channel.subscribe", { channelId: channel.id })).ok).toBe(true);

    expect(seen.mia).toHaveLength(1);
    expect(seen.kim).toHaveLength(1);
    expect(seen.owner).toEqual([]);
  });
});
