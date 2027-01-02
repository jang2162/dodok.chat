/**
 * 웹 화면을 찍어 이미지와 웹 캡처(`.html`)를 `temp/captures/` 에 둔다(`pnpm captures`). 폴더 안의 경로가 Capturebound 의 화면 키다(docs/guides/captures.md).
 *
 * 코드가 같으면 그림도 같아야 한다. 조금이라도 다르면 고치지 않은 화면이 새 버전으로 올라간다. 그래서 서버의 시계를 정한 때에서 시작하고
 * 브라우저의 시계는 세우고, 무작위인 문서 주소는 정해진 글로 바꿔 보인다. **자료는 모두 지어낸 것이다. 올린 캡처는 지울 수 없다.**
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { AddressInfo } from "node:net";
import { saveWebCapture } from "capturebound/web";
import { type Browser, type BrowserContextOptions, chromium, type Page } from "playwright-core";

/** 브라우저 안에서 도는 함수가 쓴다. 서버의 타입에는 화면의 것이 없다 */
// oxlint-disable-next-line typescript/no-explicit-any
declare const document: any;

const ROOT = resolve(import.meta.dirname, "../../..");
const OUT = join(ROOT, "temp/captures");
const ORIGIN = "http://dodok.example.com";
/** 화요일 오전 10시(서울). 브라우저가 쿠키의 기한을 진짜 시계로 보므로 지난날이면 로그인이 풀린다 */
const START = Date.parse("2030-01-08T01:00:00Z");
/** 화면이 보는 지금. 씨앗을 넣는 데 드는 시간보다 넉넉히 뒤 */
const NOW = START + 10 * 60_000;
const PROFILES: Record<string, BrowserContextOptions> = {
  "desktop-1440": { viewport: { width: 1440, height: 900 } },
  "mobile-390": {
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    hasTouch: true,
    isMobile: true,
  },
};

// 서버의 코드를 불러오기 전에 바꾼다
const RealDate = Date;
const offset = START - RealDate.now();
globalThis.Date = class extends RealDate {
  constructor(...args: unknown[]) {
    super(...((args.length > 0 ? args : [RealDate.now() + offset]) as [number]));
  }
  static override now = () => RealDate.now() + offset;
} as DateConstructor;

const { startDevFake, DEV_FAKE_OWNER_PASSWORD } = await import("./dev-fake");
const { eq } = await import("drizzle-orm");
const { agents, channels, conversations } = await import("../src/db/schema");
const { addMember, createChannel } = await import("../src/modules/channels/service");
const { createConversation } = await import("../src/modules/conversations/store");
const { createAgentMessage, createUserMessage } = await import("../src/modules/messages/service");
const { uploadAttachment } = await import("../src/modules/attachments/service");

const dataDir = mkdtempSync(join(tmpdir(), "dodok-captures-"));
const dev = await startDevFake({
  port: 0,
  dataDir,
  appOrigin: ORIGIN,
  logLevel: "warn",
  attachmentsEnv: { DODOK_WEB_DIR: join(ROOT, "apps/web/dist"), DODOK_BUILD_ID: "0000000" },
  limits: { restPerMin: 100_000 },
});
const { app } = dev;
const { port } = app.fastify.server.address() as AddressInfo;

/** 화면의 서버를 API 로 부른다 */
const login = await fetch(`${dev.url}/api/auth/sign-in`, {
  method: "POST",
  headers: { "content-type": "application/json", origin: ORIGIN },
  body: JSON.stringify({ login: "owner", password: DEV_FAKE_OWNER_PASSWORD }),
});
const cookie = login.headers.getSetCookie()[0]!.split(";")[0]!;
async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(dev.url + path, {
    method,
    headers: {
      cookie,
      origin: ORIGIN,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

async function seed() {
  const { db, bus, workspaceId, ownerUserId } = app;
  // 개발용 이름이 옆에 보이지 않게
  await db.update(channels).set({ name: "공지" }).where(eq(channels.name, "세션"));
  await db
    .update(conversations)
    .set({ title: "연말 근무표" })
    .where(eq(conversations.title, "dev:fake 새 세션"));
  const channel = await createChannel(db, {
    workspaceId,
    createdBy: ownerUserId,
    name: "배송",
    topic: "주문과 배송",
  });
  const [agent] = await db.select().from(agents).where(eq(agents.handle, "dev"));
  await addMember(db, channel.id, { memberType: "agent", memberId: agent!.id }, app.logger);
  const talk = (title: string) =>
    createConversation(db, {
      channelId: channel.id,
      title,
      titleSource: "user",
      createdBy: { type: "user", id: ownerUserId },
      createdAt: new Date(),
    });
  let n = 0;
  const ask = (conversationId: string, bodyMd: string, attachments?: string[]) =>
    createUserMessage(db, bus, {
      conversationId,
      authorId: ownerUserId,
      bodyMd,
      clientMsgId: `captures-${++n}`,
      ...(attachments ? { attachments } : {}),
    });
  const answer = (conversationId: string, bodyMd: string) =>
    createAgentMessage(db, bus, {
      conversationId,
      agentId: agent!.id,
      externalId: `captures-${++n}`,
      bodyMd,
    });

  const stock = await talk("새해 재고 정리");
  await ask(stock.id, "재고가 열 권 아래인 책을 알려 주세요.");
  await answer(stock.id, "세 권입니다. 목록을 첫 답글에 적어 두었습니다.");

  const late = await talk("배송 지연 조사");
  const report = await uploadAttachment(
    { db, store: app.blobStore, locks: app.blobLocks },
    {
      channelId: channel.id,
      uploader: { type: "user", userId: ownerUserId },
      bytes: readFileSync(join(import.meta.dirname, "dev-fake-documents/report.md")),
      nameHint: "배송 지연 조사.md",
      mimeHint: "text/markdown",
    },
  );
  await ask(
    late.id,
    "지난주부터 배송이 늦어졌다는 문의가 많습니다. 원인을 찾아 주세요. 지난번 조사 메모를 붙입니다.",
    [report.id],
  );
  await answer(
    late.id,
    `주문 기록에서 단계마다 걸린 시간을 비교했습니다. 늦어진 곳은 택배가 아니라 **포장 대기**입니다.

| 단계 | 11월 | 지난주 |
| --- | ---: | ---: |
| 결제 확인 | 0.2일 | 0.2일 |
| 포장 대기 | 0.8일 | 1.9일 |
| 택배 이동 | 1.3일 | 1.3일 |

- 저녁 6시 뒤에 들어온 주문이 29%에서 47%로 늘었습니다.
- 저녁 주문은 모두 다음 날 오전에 포장합니다.`,
  );
  const { documentId } = await api<{ documentId: string }>(
    "POST",
    "/api/v1/orgs/default/documents/from-attachment",
    { attachmentId: report.id },
  );
  await ask(late.id, "좋습니다. 팀에 보여 줄 문서로 정리해 주세요.");
  await answer(
    late.id,
    `문서로 정리했습니다. 저녁 포장 조를 먼저 정하면 됩니다.\n\n${ORIGIN}/d/${documentId}`,
  );

  const hook = (path: string, body: unknown) => api("POST", path, body);
  await hook("/__devfake/disk", { freeBytes: 48_000_000_000, totalBytes: 120_000_000_000 });
  await hook("/__devfake/ops/event", { kind: "run_failed", key: "captures", severity: "warn" });
  await api("PATCH", "/api/v1/orgs/default/ops/settings", { publicDocuments: true });
  return { chat: `/c/${channel.id}/s/${late.id}`, documentId };
}

/** 무작위인 문서의 id 와 공개 주소 대신 보일 글. 길이가 같다 */
const hidden = new Map<string, string>();

async function open(browser: Browser, options: BrowserContextOptions, signedIn: boolean): Promise<Page> {
  const context = await browser.newContext({
    ...options,
    baseURL: ORIGIN,
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  if (signedIn) {
    const [name, value] = [cookie.slice(0, cookie.indexOf("=")), cookie.slice(cookie.indexOf("=") + 1)];
    await context.addCookies([{ name, value, url: ORIGIN }]);
  }
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  // page.clock 을 쓰지 않는다. requestAnimationFrame 까지 서서, 휴대폰 폭의 창(React Aria 의 모달)이 투명한 채 찍힌다
  // 글자로 준다. 함수로 주면 tsx 가 넣는 도우미(`__name`)가 브라우저에 없어 조용히 실패한다
  await page.addInitScript(`{
    const Real = Date;
    globalThis.Date = class extends Real {
      constructor(...args) { super(...(args.length > 0 ? args : [${NOW}])); }
      static now() { return ${NOW}; }
    };
  }`);
  return page;
}

/** 창이 보인다. `waitFor` 는 투명한 것도 보인다고 한다 */
async function shown(page: Page): Promise<void> {
  await page.getByRole("dialog").waitFor();
  await page.waitForFunction(() => {
    const dialog = document.querySelector('[role="dialog"]');
    return (
      dialog?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) === true &&
      dialog.getAnimations({ subtree: true }).length === 0
    );
  });
}

/** 불러오는 중인 곳이 없고 글꼴과 그림이 다 온 뒤, 세 번 이어서 같으면 찍고 웹 캡처를 옆에 둔다 */
async function snap(page: Page, key: string, profile: string): Promise<void> {
  await page.waitForFunction(() => !document.body.innerText.includes("불러오는 중"));
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(Array.from(document.images, (image: any) => image.decode().catch(() => undefined)));
  });
  const shot = async (path?: string) => {
    await page.evaluate(`{
      const pairs = ${JSON.stringify([...hidden])};
      const swap = (text) => pairs.reduce((t, [from, to]) => t.replaceAll(from, to), text);
      for (const input of document.querySelectorAll("input")) if (swap(input.value) !== input.value) input.value = swap(input.value);
      for (const input of document.querySelectorAll("input")) input.scrollLeft = 0;
      // 사람의 색은 무작위인 id 로 정해진다. 같은 표(identity-avatar.tsx)에서 이름의 첫 글자로 고른다
      for (const face of document.querySelectorAll('[data-kind="person"] > [data-slot="avatar-fallback"]')) {
        const hue = [47.5, 90, 130, 172.5, 217.5, 262.5, 307.5, 357.5][face.textContent.charCodeAt(0) % 8];
        face.style.backgroundColor = "oklch(var(--person-tint-l) var(--person-tint-c) " + hue + ")";
        face.style.color = "oklch(var(--person-ink-l) var(--person-ink-c) " + hue + ")";
      }
      // DB 의 크기는 PostgreSQL 이 언제 정리하느냐에 따라 달라진다
      for (const row of document.querySelectorAll("[data-status-row]")) {
        const size = row.querySelector("dt").textContent === "DB" && row.querySelector("dd");
        if (size && size.textContent !== "11.6 MB") size.textContent = "11.6 MB";
      }
      const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (texts.nextNode()) if (swap(texts.currentNode.data) !== texts.currentNode.data) texts.currentNode.data = swap(texts.currentNode.data);
    }`);
    return page.screenshot({ animations: "disabled", caret: "hide", ...(path ? { path } : {}) });
  };
  let last = await shot();
  for (let same = 0, tries = 0; same < 2; tries++) {
    if (tries > 30) throw new Error(`화면이 멎지 않는다: ${key}~${profile}`);
    await page.waitForTimeout(250);
    const next = await shot();
    same = next.equals(last) ? same + 1 : 0;
    last = next;
  }
  const file = join(OUT, `${key}~${profile}.png`);
  mkdirSync(dirname(file), { recursive: true });
  await shot(file);
  await saveWebCapture(page, file);
}

try {
  const { chat, documentId } = await seed();
  hidden.set(documentId, "01900000-0000-7000-8000-000000000001");
  const report = (page: Page) =>
    page.frameLocator("iframe").getByText("왜 포장에서 밀렸나").first().waitFor({ state: "attached" });
  const text = (page: Page, value: string) =>
    page.getByText(value).filter({ visible: true }).first().waitFor();
  /** 답이 따로 오는 것들. 참여자의 수, 문서 카드의 제목 */
  const talk = async (page: Page) => {
    await text(page, "저녁 포장 조를 먼저");
    await page
      .getByRole("button", { name: "참여자 2명", exact: true })
      .first()
      .waitFor({ state: "attached" });
    await page
      .getByRole("button", { name: "문서 모퉁이 서점 배송 지연 조사 열기" })
      .waitFor({ state: "attached" });
  };
  const share = async (page: Page) => {
    await page.goto(`/d/${documentId}`);
    await report(page);
    await page.getByRole("button", { name: "공유", exact: true }).click();
    await shown(page);
  };

  /** 화면 키와 여는 길. **키는 한 번 올리면 바꾸지 않는다.** 보이는 이름은 capturebound.yaml 에 적는다 */
  type Shot = [key: string, open: (page: Page) => Promise<unknown>];
  const signedIn: Shot[] = [
    ["chat", async (page) => (await page.goto(chat), await talk(page))],
    ["files", async (page) => (await page.goto("/files"), await text(page, "배송 지연 조사.md"))],
    ["document/panel", async (page) => (await page.goto(`${chat}/d/${documentId}`), await report(page))],
    ["document/full", async (page) => (await page.goto(`/d/${documentId}`), await report(page))],
    ["document/share", share],
    [
      "settings/operations",
      async (page) => (await page.goto("/settings/operations"), await text(page, "디스크 여유")),
    ],
  ];

  rmSync(OUT, { recursive: true, force: true });
  // 바뀐 자리만 다시 그리면 그림이 오는 순서에 따라 가장자리의 색이 달라진다
  const browser = await chromium.launch({
    args: [
      "--disable-partial-raster",
      "--num-raster-threads=1",
      "--disable-gpu",
      `--host-resolver-rules=MAP dodok.example.com:80 127.0.0.1:${port}`,
      `--unsafely-treat-insecure-origin-as-secure=${ORIGIN}`,
    ],
  });
  const take = (shots: Shot[], withLogin: boolean) =>
    Promise.all(
      Object.entries(PROFILES).map(async ([profile, options]) => {
        for (const [key, go] of shots) {
          const page = await open(browser, options, withLogin);
          await go(page);
          await snap(page, key, profile);
          await page.context().close();
        }
      }),
    );
  try {
    // 공개하기 전의 화면부터 찍는다
    await take(signedIn, true);
    const { link } = await api<{ link: { path: string } }>(
      "PUT",
      `/api/v1/orgs/default/documents/${documentId}/link`,
      { version: 1, days: 7 },
    );
    hidden.set(link.path, `/p/${"example-address-not-a-real-link".padEnd(link.path.length - 3, "0")}`);
    await take([["document/share@public", share]], true);
    await take(
      [
        ["login", async (page) => (await page.goto("/login"), await page.locator("input").first().waitFor())],
        ["public/document", async (page) => (await page.goto(link.path), await report(page))],
        [
          "public/gone",
          async (page) => (await page.goto("/p/none"), await text(page, "문서를 열 수 없습니다")),
        ],
      ],
      false,
    );
  } finally {
    await browser.close();
  }
  console.log(`찍었습니다: ${OUT}`);
} finally {
  await dev.close();
  rmSync(dataDir, { recursive: true, force: true });
}
process.exit(0);
