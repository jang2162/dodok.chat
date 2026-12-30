import type { Conversation, Id, RunEvent, ServerToClientEvents } from "@dodok/shared";
import type { ChannelRecord } from "../modules/channels/service";

type Payload<K extends keyof ServerToClientEvents> = Parameters<ServerToClientEvents[K]>[0];

/**
 * 모듈 간 통지 이벤트. DB 쓰기 → bus emit → realtime 팬아웃.
 * 페이로드는 wire ServerToClientEvents(계약 스펙 7.2) 와 같고, 룸을 고르려고 run.event 는 channelId 를, conversation.read 는 userId 를 더 싣는다.
 */
export type BusEvents = {
  // silent — 서버 안에서만(팬아웃이 걷는다): 푸시 트리거가 건너뛴다. 연결을 닫으며 끝낸 런에 늦게 온 정본, 보관한 에이전트·보관한
  // 채널·닫힌 세션의 정본(런이 있든 없든 — runs/orchestrator.ts onCanonical)
  "message.created": Payload<"message.created"> & { silent?: true };
  "message.updated": Payload<"message.updated">;
  "run.state": Payload<"run.state">;
  "run.event": { event: RunEvent; channelId: Id };
  // 러너 백그라운드 작업 — 그 채널 룸으로(볼 권한은 활동 탭과 같다, runs/background.ts)
  "tasks.updated": Payload<"tasks.updated">;
  // 승인은 워크스페이스 룸으로 — 다른 채널을 보고 있어도 카드·알림이 닿아야 한다(판정 7, events.ts)
  "approval.requested": Payload<"approval.requested">;
  "approval.resolved": Payload<"approval.resolved">;
  // 서버 안의 채널을 싣는다 — 받을 사람은 DB 의 종류로 정해야 한다. 팬아웃이 toWireChannel 로 바꿔 낸다
  "channel.created": { channel: ChannelRecord };
  "channel.updated": { channel: ChannelRecord };
  "channel.member.changed": Payload<"channel.member.changed">;
  // 더는 읽지 못하는 채널 — 그 채널 룸을 비우고 알린다(events.ts). to 가 없으면 모두에게(누구나 읽던 채널을 지웠다), 있으면 그 사람들에게만
  // (비공개 채널을 지웠거나 그 사람을 내보냈다). 빈 목록이면 내지 않는다
  "channel.hidden": Payload<"channel.hidden"> & { to?: Id[] };
  // 세션 만들기·제목·닫기·다시 열기 — 그 채널 룸으로(events.ts)
  "conversation.created": Payload<"conversation.created">;
  "conversation.updated": Payload<"conversation.updated">;
  "document.changed": Payload<"document.changed">;
  "board.changed": Payload<"board.changed">;
  // 러너 에이전트의 세션 설정이 바뀌었다 — 그 채널 룸으로(events.ts, conversations/agent-settings.routes.ts)
  "conversation.agent_settings": Payload<"conversation.agent_settings">;
  "conversation.agents": Payload<"conversation.agents">;
  // 채널에서 도는 일(modules/work/hub.ts) — 팬아웃이 channelAudience 로 받을 사람을 정하고, needs 는 받는 사람마다 「내가 답할 것」 하나로
  // 바꿔 싣는다. only 가 있으면 그 사람들에게만
  "channel.work": { channelId: Id; agentIds: Id[]; needs: Id[]; only?: Id[] };
  // 사람 목록 — 워크스페이스 방으로(가입·역할·표시 이름·비활성화·다시 활성화 뒤, members/people.ts broadcastPeople)
  "people.changed": Payload<"people.changed">;
  // 에이전트가 바뀌었다(등록·수정·옮기기·보관·되살리기) — 워크스페이스 방으로, 본문 없음(agents/routes.ts)
  "agents.changed": Payload<"agents.changed">;
  // 사용자 한 명의 읽음 위치가 올랐다 — 그 사용자의 user 룸으로(다른 기기·탭이 맞춘다, events.ts). userId 는 팬아웃이 룸을 고르는 데만 쓴다
  "conversation.read": Payload<"conversation.read"> & { userId: Id };
  typing: Payload<"typing">;
  "adapter.status": Payload<"adapter.status">;
  // userId 가 있으면 그 사람의 user 룸으로만(DM 의 알림 — 계획 판정 PD4), 없으면 전체. userId 는 팬아웃이 룸을 고르는 데만 쓴다
  "system.notice": Payload<"system.notice"> & { userId?: Id };
  // 연결 상태(설정 마법사) — 전체 상태를 싣고, 팬아웃이 사람마다 거른다(admin 이상은 전체, member 는 자기 연결만 — events.ts)
  "setup.status": Payload<"setup.status">;
  // 연결 목록이 바뀌었다 — 워크스페이스 방으로, 본문 없음(연결 탭 통합 스펙 5.3)
  "connections.changed": Payload<"connections.changed">;
  // 운영 사건 — owner·admin 사용자 룸으로(events.ts)
  "ops.event": Payload<"ops.event">;
  // 본인 상태가 바뀌었다 — 그 사람의 user 룸으로(다른 탭·기기가 맞춘다, events.ts). userId 는 팬아웃이 룸을 고르는 데만 쓴다
  "me.status": Payload<"me.status"> & { userId: Id };
  // 개인 섹션 배치가 바뀌었다 — 그 사람의 user 룸으로(사이드바 섹션 스펙 B4). userId 는 팬아웃이 룸을 고르는 데만 쓴다
  "me.sidebar": Payload<"me.sidebar"> & { userId: Id };
  // 그 채널의 세션 고정·그룹이 바뀌었다 — 그 사람의 user 룸으로(세션 그룹 스펙 G2)
  "me.sessionLayout": Payload<"me.sessionLayout"> & { userId: Id };
  // 푸시 거르기를 지난 알림 — 그 사람의 user 룸으로(push/service.ts onDeliver, events.ts). userId 는 팬아웃이 룸을 고르는 데만 쓴다
  "me.notify": Payload<"me.notify"> & { userId: Id };
  // 접속 점이 바뀐 줄 — 워크스페이스 방으로(modules/presence/hub.ts)
  "presence.changed": Payload<"presence.changed">;
  // 서버 안에서만 — 항목이 「확인 필요」에 들어섰다. 푸시 트리거가 맡긴 사람에게 알린다. conversationId 는 맡긴 서브세션이다
  "board.attention": {
    channelId: Id;
    itemId: Id;
    number: number | null;
    conversationId: Id;
    userId: Id;
  };
  // 서버 안에서만 — 서브세션이 「확인 필요」에 들어섰다(서브세션 스펙 「확인 필요와 알림」). 푸시 트리거(push/service.ts)가 userIds 에게
  // 알린다. 팬아웃은 이 이벤트를 내보내지 않는다 — 화면은 같이 나가는 conversation.updated 로 안다
  "subsession.attention": { conversation: Conversation; userIds: Id[] };
};

/** 둘로 나눠 적는다 — `=> void | Promise<void>` 하나면 값을 돌려주는 처리기(`(p) => list.push(p)`)를 받지 않는다 */
type Handler<K extends keyof BusEvents> =
  | ((payload: BusEvents[K]) => void)
  | ((payload: BusEvents[K]) => Promise<void>);

/**
 * 프로세스 안 타입드 이벤트 버스. 모듈은 Socket.IO 를 직접 만지지 않고 여기로 알린다.
 * `emit` 은 받는 쪽을 붙은 순서대로 하나씩 부르고 끝까지 기다린다 — 구역 안에서 알리면 받는 쪽의 일도 그 구역에서 끝나, 알린 쪽의 다음
 * 줄은 위임·확인 필요 같은 뒤따르는 상태까지 본다. 그래서 받는 쪽은 바깥 일을 기다리지 않는다(띄우고 돌아온다)
 */
export class ServerBus {
  readonly #handlers = new Map<keyof BusEvents, Handler<never>[]>();
  readonly #section: (work: () => Promise<void>) => Promise<void>;

  /** `section` 은 조직의 `db.section` — 구역 밖에서 알려도 받는 쪽은 구역에서 돈다. 받는 쪽이 DB 를 읽는다 */
  constructor(section: (work: () => Promise<void>) => Promise<void> = (work) => work()) {
    this.#section = section;
  }

  async emit<K extends keyof BusEvents>(event: K, payload: BusEvents[K]): Promise<void> {
    // 부르는 사이 떼거나 붙여도 이번 알림은 시작할 때의 목록으로
    const handlers = [...(this.#handlers.get(event) ?? [])] as Handler<K>[];
    if (handlers.length === 0) return;
    await this.#section(async () => {
      for (const handler of handlers) {
        const pending = handler(payload) as Promise<void> | undefined;
        if (pending) await pending;
      }
    });
  }

  /** 해제 함수를 돌려준다. */
  on<K extends keyof BusEvents>(event: K, handler: Handler<K>): () => void {
    const added = handler as Handler<never>;
    this.#handlers.set(event, [...(this.#handlers.get(event) ?? []), added]);
    return () => {
      const list = this.#handlers.get(event) ?? [];
      const at = list.indexOf(added);
      if (at !== -1)
        this.#handlers.set(
          event,
          list.filter((_, i) => i !== at),
        );
    };
  }
}
