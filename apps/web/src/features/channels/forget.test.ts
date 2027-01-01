import type { Channel } from "@dodok/shared";
import type { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@/api/http";
import { qk } from "@/api/queries";
import { createQueryClient } from "@/app/queryClient";
import { draftsOf } from "@/features/composer/drafts";
import { emptyTimeline, NEW_CONVERSATION, upsertMany } from "@/features/messages/timeline";
import { PERSIST_KEY, startPersistence } from "@/pwa/persist";
import { attachHandlers } from "@/realtime/handlers";
import { createSubscriptions } from "@/realtime/subscriptions";
import { toast } from "@/ui/toast";
import { createFakeSocket } from "../../../test/fakeSocket";
import { CH, CH2, msg, uid } from "../../../test/fixtures";
import { memoryStorage } from "../../../test/memoryStorage";
import { channelOf, json, ME } from "../../../test/shellApi";
import { useLostChannels } from "./private";

// 연결이 없던 사이 볼 수 없게 된 채널 — `channel.hidden` 을 받지 못했다. 받아 둔 것과 저장한 사본에서 지운다
vi.mock("@/ui/toast", () => ({ toast: { info: vi.fn(), warning: vi.fn(), error: vi.fn() } }));

const SECRET = "비밀 이야기";
const [ARCHIVED, OLD, TIMELINE_ONLY, DM, LONE_DM] = [uid(41), uid(42), uid(43), uid(44), uid(45)];

let server: { channels: Channel[]; archived: Channel[]; dms: string[]; readable: string[]; down: boolean };
/** 채널 하나를 물은 것 */
let asked: string[];
/** 살아 있는 목록의 답을 붙들어 둔다 */
let hold: Promise<void> | undefined;
const stops: Array<() => void> = [];

beforeEach(() => {
  server = {
    channels: [channelOf(CH2, { name: "공지" })],
    archived: [],
    dms: [],
    readable: [],
    down: false,
  };
  asked = [];
  hold = undefined;
  useLostChannels.setState({ names: {} });
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input).replace("/api/v1/orgs/default", "");
      if (url === "/channels") {
        const channels = server.channels;
        await hold;
        return json(200, { channels });
      }
      if (url === "/channels?archived=1") return json(200, { channels: server.archived });
      if (url === "/dms") return json(200, { dms: server.dms.map((id) => ({ channel: { id } })) });
      if (url === "/directs") return json(200, { directs: [] });
      const one = /^\/channels\/([^/]+)$/.exec(url)?.[1];
      if (one) {
        asked.push(one);
        if (server.down) return json(500, { code: "INTERNAL", message: "x" });
        if (server.readable.includes(one)) return json(200, { channel: channelOf(one) });
      }
      return json(404, { code: "NOT_FOUND", message: "channel not found" });
    }),
  );
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function attach(qc: QueryClient) {
  const fake = createFakeSocket();
  stops.push(
    attachHandlers(fake.wire, {
      queryClient: qc,
      subscriptions: createSubscriptions({ socket: fake.wire, queryClient: qc }),
      onUnauthorized: vi.fn(),
      notify: {
        currentChannelId: () => undefined,
        currentConversationId: () => undefined,
        openActivity: vi.fn(),
      },
    }),
  );
  return fake;
}

const keep = (qc: QueryClient, id: string, text: string) => {
  qc.setQueryData(qk.channel(id), channelOf(id, { name: `이름-${id}` }));
  qc.setQueryData(qk.members(id), []);
  qc.setQueryData(
    qk.timeline(id, id),
    upsertMany(emptyTimeline(), [msg(1, { channelId: id, conversationId: id, bodyMd: text })]),
  );
};

async function open(storage: ReturnType<typeof memoryStorage>) {
  const qc = createQueryClient(() => {});
  const p = await startPersistence(qc, { buster: "b", storage, throttleMs: 0 });
  stops.push(p.stop);
  return { qc, close: p.stop };
}

/** 두 채널을 보고 닫은 앱이 남긴 사본 */
async function savedCopy() {
  const storage = memoryStorage();
  const { qc, close } = await open(storage);
  qc.setQueryData(qk.me, ME);
  qc.setQueryData(qk.channels, [channelOf(CH, { name: "채용" }), channelOf(CH2, { name: "공지" })]);
  qc.setQueryData(qk.recentChannels, [CH, CH2]);
  qc.setQueryData(qk.recentConversations, { [CH]: CH, [CH2]: CH2 });
  qc.setQueryData(qk.recentThreads, { [CH]: { conversationId: CH, rootId: uid(1) } });
  keep(qc, CH, SECRET);
  keep(qc, CH2, "공지 글");
  await vi.waitFor(() => expect(storage.map.get(PERSIST_KEY)).toContain("공지 글"));
  expect(storage.map.get(PERSIST_KEY)).toContain(SECRET);
  close();
  return storage;
}

describe("앱을 닫은 사이 빠진 채널", () => {
  it.each([
    ["메모리에 있을 때", false],
    ["메모리에서는 이미 빠지고 옛 사본에만 있을 때", true],
  ])("처음 붙을 때 저장한 사본에서 지운다 — %s", async (_, evicted) => {
    const storage = await savedCopy();
    const { qc } = await open(storage);
    if (evicted) {
      // 셸이 목록을 먼저 새로 받았고, 채널 쪽은 관찰자가 없어 빠졌다
      qc.setQueryData(qk.channels, server.channels);
      for (const head of ["channel", "members", "timeline"]) qc.removeQueries({ queryKey: [head, CH] });
    }
    attach(qc).serverEmit("connect");
    await vi.waitFor(() => expect(storage.map.get(PERSIST_KEY)).not.toContain(CH));
    // 다음 저장이 옛 사본에서 다시 붙이지 않는다
    qc.setQueryData(qk.agents, [{ id: "mark" }]);
    await vi.waitFor(() => expect(storage.map.get(PERSIST_KEY)).toContain("mark"));
    const copy = storage.map.get(PERSIST_KEY);
    expect(copy).not.toContain(CH);
    expect(copy).not.toContain(SECRET);
    expect(copy).toContain("공지 글");
  });
});

describe("홈의 최근 대화에만 있던 채널", () => {
  it("열어 본 적이 없어도 사본에서 세션의 이름을 지운다", async () => {
    const storage = memoryStorage();
    const { qc } = await open(storage);
    qc.setQueryData(qk.me, ME);
    qc.setQueryData(
      ["home", "conversations"],
      [{ id: uid(51), channelId: CH, title: SECRET, lastMessageAt: "2027-01-01T00:00:00.000Z" }],
    );
    await vi.waitFor(() => expect(storage.map.get(PERSIST_KEY)).toContain(SECRET));
    attach(qc).serverEmit("connect");
    await vi.waitFor(() => expect(storage.map.get(PERSIST_KEY)).not.toContain(SECRET));
  });
});

describe("끊긴 사이 빠진 채널", () => {
  /** 다시 붙는다 — 처음 붙을 때는 아는 것이 없다 */
  function reconnect(qc: QueryClient, seed: () => void) {
    const fake = attach(qc);
    fake.serverEmit("connect");
    fake.serverEmit("disconnect", "transport close");
    seed();
    fake.serverEmit("connect");
    return fake;
  }

  it("보관한 채널, 최근 목록이나 받아 둔 것에만 있는 채널도 지운다. 볼 수 있는 보관한 채널은 둔다", async () => {
    const qc = createQueryClient(() => {});
    const kept = uid(46);
    server.archived = [channelOf(kept)];
    reconnect(qc, () => {
      qc.setQueryData(qk.archivedChannels, [channelOf(ARCHIVED), channelOf(kept)]);
      qc.setQueryData(qk.recentConversations, { [OLD]: OLD, [CH2]: CH2 });
      keep(qc, ARCHIVED, SECRET);
      keep(qc, kept, "남을 글");
      qc.setQueryData(qk.timeline(TIMELINE_ONLY, uid(5)), emptyTimeline());
    });
    await vi.waitFor(() => expect(qc.getQueryData(qk.timeline(ARCHIVED, ARCHIVED))).toBeUndefined());
    expect(qc.getQueryData(qk.channel(ARCHIVED))).toBeUndefined();
    expect(qc.getQueryData(qk.timeline(TIMELINE_ONLY, uid(5)))).toBeUndefined();
    expect(qc.getQueryData(qk.recentConversations)).toEqual({ [CH2]: CH2 });
    expect(qc.getQueryData(qk.channel(kept))).toBeDefined();
    expect(asked.toSorted()).toEqual([ARCHIVED, OLD, TIMELINE_ONLY].toSorted());
  });

  it("DM 은 채널 목록에 없어도 지우지 않는다 — DM 목록에 있으면 묻지 않고, 없으면 서버에 묻는다", async () => {
    const qc = createQueryClient(() => {});
    server.dms = [DM];
    server.readable = [LONE_DM];
    reconnect(qc, () => {
      qc.setQueryData(qk.recentChannels, [DM, LONE_DM, OLD]);
      keep(qc, DM, "DM 글");
      keep(qc, LONE_DM, "다른 DM 글");
    });
    await vi.waitFor(() => expect(qc.getQueryData(qk.recentChannels)).toEqual([DM, LONE_DM]));
    expect(qc.getQueryData(qk.timeline(DM, DM))).toBeDefined();
    expect(qc.getQueryData(qk.timeline(LONE_DM, LONE_DM))).toBeDefined();
    expect(asked).not.toContain(DM);
  });

  it("서버가 없다고 답한 것만 지운다 — 그 밖의 실패에는 둔다", async () => {
    const qc = createQueryClient(() => {});
    server.down = true;
    reconnect(qc, () => keep(qc, CH, "글"));
    await vi.waitFor(() => expect(asked).toContain(CH));
    await new Promise((r) => setTimeout(r, 20));
    expect(qc.getQueryData(qk.timeline(CH, CH))).toBeDefined();
  });

  it("목록을 받는 사이 생긴 채널과 사라진 채널을 옛 답으로 덮지 않는다", async () => {
    const qc = createQueryClient(() => {});
    let release = () => {};
    server.channels = [channelOf(CH), channelOf(CH2)];
    const fake = reconnect(qc, () => {
      hold = new Promise((r) => (release = r));
      qc.setQueryData(qk.channels, server.channels);
    });
    const made = channelOf(uid(47));
    server.channels = [channelOf(CH2), made];
    server.readable = [made.id];
    fake.serverEmit("channel.created", { channel: made });
    fake.serverEmit("channel.hidden", { channelIds: [CH] });
    release();
    await new Promise((r) => setTimeout(r, 50));
    expect(qc.getQueryData<Channel[]>(qk.channels)?.map((c) => c.id)).toEqual([CH2, made.id]);
  });
});

describe("지운 뒤", () => {
  it("다른 채널의 새 세션에 쓰던 글은 둔다", () => {
    const qc = createQueryClient(() => {});
    const fake = attach(qc);
    qc.setQueryData(qk.timeline(CH, NEW_CONVERSATION), emptyTimeline());
    qc.setQueryData(qk.timeline(CH2, NEW_CONVERSATION), emptyTimeline());
    for (const id of [CH, CH2]) draftsOf(qc).set(`${id}:${NEW_CONVERSATION}`, { doc: { type: "doc" } });
    fake.serverEmit("channel.hidden", { channelIds: [CH] });
    expect([...draftsOf(qc).keys()]).toEqual([`${CH2}:${NEW_CONVERSATION}`]);
    expect(qc.getQueryData(qk.timeline(CH2, NEW_CONVERSATION))).toBeDefined();
  });

  it("그 채널의 것을 다시 받다가 온 404 는 토스트하지 않는다 — 다른 404 와 그 채널의 다른 오류는 그대로", async () => {
    const qc = createQueryClient(() => {});
    const fake = attach(qc);
    const session = uid(5);
    qc.setQueryData(qk.channels, [channelOf(CH, { name: "채용" })]);
    qc.setQueryData(qk.timeline(CH, session), emptyTimeline());
    fake.serverEmit("channel.hidden", { channelIds: [CH] });
    const fail = (queryKey: readonly unknown[], status = 404) =>
      qc
        .fetchQuery({
          queryKey,
          queryFn: () => Promise.reject(new ApiRequestError(status, "NOT_FOUND", "channel not found")),
        })
        .catch(() => undefined);
    await fail(qk.members(CH));
    await fail(["conversation", session]);
    expect(toast.error).not.toHaveBeenCalled();
    await fail(qk.members(CH2));
    expect(toast.error).toHaveBeenCalledTimes(1);
    await fail(["files", CH], 400);
    expect(toast.error).toHaveBeenCalledTimes(2);
    // 다시 초대되면 그 채널의 404 도 여느 404 다
    fake.serverEmit("channel.created", { channel: channelOf(CH, { name: "채용" }) });
    await fail(qk.members(CH));
    expect(toast.error).toHaveBeenCalledTimes(3);
  });
});
