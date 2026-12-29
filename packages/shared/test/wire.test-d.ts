import { describe, expectTypeOf, it } from "vitest";
import type { Ack } from "../src/common";
import type { InvitedAgent } from "../src/conversations";
import type { Conversation, Message } from "../src/domain";
import type { OpsEvent, OpsUnacked } from "../src/ops";
import type { PushPayload } from "../src/push";
import type { ChannelActivity, ConversationRead, ConversationReadUpdate } from "../src/reads";
import type { SetupStatus } from "../src/setup";
import type { SessionLayout } from "../src/session-layout";
import type { SidebarLayout } from "../src/sidebar";
import type { ClientToServerEvents, MessageSend, ServerToClientEvents } from "../src/wire";

describe("wire event maps", () => {
  it("클라이언트→서버 이벤트 이름", () => {
    expectTypeOf<keyof ClientToServerEvents>().toEqualTypeOf<
      | "channel.subscribe"
      | "channel.unsubscribe"
      | "message.send"
      | "run.abort"
      | "task.stop"
      | "run.events.replay"
      | "component.interact"
      | "surface.action"
      | "approval.resolve"
      | "typing"
      | "presence.update"
      | "conversation.read"
      | "reaction.set"
    >();
  });
  it("서버→클라이언트 이벤트 이름", () => {
    expectTypeOf<keyof ServerToClientEvents>().toEqualTypeOf<
      | "message.created"
      | "message.updated"
      | "run.state"
      | "run.event"
      | "tasks.updated"
      | "approval.requested"
      | "approval.resolved"
      | "channel.created"
      | "channel.updated"
      | "channel.member.changed"
      | "channel.hidden"
      | "conversation.created"
      | "conversation.updated"
      | "document.changed"
      | "board.changed"
      | "conversation.agent_settings"
      | "conversation.agents"
      | "conversation.read"
      | "channel.activity"
      | "channel.work"
      | "channel.work.snapshot"
      | "people.changed"
      | "agents.changed"
      | "typing"
      | "adapter.status"
      | "setup.status"
      | "connections.changed"
      | "ops.event"
      | "system.notice"
      | "presence.snapshot"
      | "presence.changed"
      | "me.status"
      | "me.sidebar"
      | "me.sessionLayout"
      | "me.notify"
    >();
  });
  it("me.notify 페이로드는 { notification: PushPayload } — 웹 푸시와 같은 알림", () => {
    expectTypeOf<Parameters<ServerToClientEvents["me.notify"]>[0]>().toEqualTypeOf<{
      notification: PushPayload;
    }>();
  });
  it("channel.hidden 페이로드는 { channelIds } — 목록에서 지운 채널 id 전부", () => {
    expectTypeOf<Parameters<ServerToClientEvents["channel.hidden"]>[0]>().toEqualTypeOf<{
      channelIds: string[];
    }>();
  });
  it("conversation.agents 페이로드는 { channelId, conversationId, invited } — 그 대화의 초대 전체", () => {
    expectTypeOf<Parameters<ServerToClientEvents["conversation.agents"]>[0]>().toEqualTypeOf<{
      channelId: string;
      conversationId: string;
      invited: InvitedAgent[];
    }>();
  });
  it("me.sidebar 페이로드는 { layout } 로 감싼다", () => {
    expectTypeOf<Parameters<ServerToClientEvents["me.sidebar"]>[0]>().toEqualTypeOf<{
      layout: SidebarLayout;
    }>();
  });
  it("me.sessionLayout 페이로드는 { channelId, layout }", () => {
    expectTypeOf<Parameters<ServerToClientEvents["me.sessionLayout"]>[0]>().toEqualTypeOf<{
      channelId: string;
      layout: SessionLayout;
    }>();
  });
  it("setup.status 페이로드는 { status } 로 감싼다", () => {
    expectTypeOf<Parameters<ServerToClientEvents["setup.status"]>[0]>().toEqualTypeOf<{
      status: SetupStatus;
    }>();
  });
  it("connections.changed 는 본문이 없다 — 받은 쪽이 GET /connections 를 다시 받는다", () => {
    expectTypeOf<Parameters<ServerToClientEvents["connections.changed"]>[0]>().toEqualTypeOf<
      Record<string, never>
    >();
  });
  it("agents.changed 는 본문이 없다 — 받은 쪽이 다시 받는다", () => {
    expectTypeOf<Parameters<ServerToClientEvents["agents.changed"]>[0]>().toEqualTypeOf<
      Record<string, never>
    >();
  });
  it("ops.event 페이로드는 { event, unacked }", () => {
    expectTypeOf<Parameters<ServerToClientEvents["ops.event"]>[0]>().toEqualTypeOf<{
      event: OpsEvent;
      unacked: OpsUnacked;
    }>();
  });
  it("conversation.read — 클라이언트는 seq 를 보내고 ack 으로 읽음 위치를, 서버는 그 사용자의 다른 소켓에 읽음 위치를", () => {
    expectTypeOf<
      Parameters<ClientToServerEvents["conversation.read"]>[0]
    >().toEqualTypeOf<ConversationRead>();
    expectTypeOf<Parameters<ClientToServerEvents["conversation.read"]>[1]>().toEqualTypeOf<
      Ack<{ lastReadSeq: number }>
    >();
    expectTypeOf<
      Parameters<ServerToClientEvents["conversation.read"]>[0]
    >().toEqualTypeOf<ConversationReadUpdate>();
  });
  it("channel.activity 페이로드는 본문 없는 ChannelActivity", () => {
    expectTypeOf<Parameters<ServerToClientEvents["channel.activity"]>[0]>().toEqualTypeOf<ChannelActivity>();
  });
  it("message.send의 페이로드와 ack 타입", () => {
    expectTypeOf<Parameters<ClientToServerEvents["message.send"]>[0]>().toEqualTypeOf<MessageSend>();
    expectTypeOf<Parameters<ClientToServerEvents["message.send"]>[1]>().toEqualTypeOf<
      Ack<{ message: Message; conversation?: Conversation }>
    >();
  });
  it("conversation.created·updated 페이로드는 { conversation }", () => {
    expectTypeOf<Parameters<ServerToClientEvents["conversation.created"]>[0]>().toEqualTypeOf<{
      conversation: Conversation;
    }>();
    expectTypeOf<Parameters<ServerToClientEvents["conversation.updated"]>[0]>().toEqualTypeOf<{
      conversation: Conversation;
    }>();
  });
});
