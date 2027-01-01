import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { SetupStatus } from "@dodok/shared";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { qk } from "@/api/queries";
import { makeAgent } from "../../../test/agentsPage";
import { ME, TEST_GATEWAY } from "../../../test/shellApi";
import {
  PUBLIC_URL,
  SHA_A,
  SHA_B,
  SHA_FILE,
  renderConnection,
  statusOf,
  TOKENS_PATH,
  gatewayDetailPath,
  stubSetupServer,
  tokenId,
  tokenOf,
} from "../../../test/setupServer";
import { pluginInstallCommand } from "./sections";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const region = (name: string) => screen.findByRole("region", { name });
/** Gateway 상세 본문(머리·섹션) — 「연결」 탭의 `/settings/connection/gateway/<id>` */
const detail = () => screen.findByTestId("gateway-detail");
/** 「플러그인」 섹션 안의 설치 상자(접힘 `details`) */
const installBox = async () =>
  (await within(await region("플러그인")).findByText(/^(플러그인 설치|다시 설치 방법)$/)).closest(
    "details",
  ) as HTMLElement;

describe("권한", () => {
  it("관리할 수 없는 사람(남의 Gateway 의 member)은 머리(이름·상태)와 에이전트만 — 플러그인·브리지 토큰이 없고 setup API 를 부르지 않는다", async () => {
    // 다른 Gateway 의 에이전트를 섞는다 — 카드는 이 Gateway 의 것만 센다
    const server = stubSetupServer({
      agents: [
        makeAgent({ providerAgentId: "dev", handle: "dev", name: "Dev 에이전트" }),
        makeAgent({
          providerAgentId: "main",
          handle: "main",
          name: "Main 에이전트",
          gateway: { id: "0190a000-0000-7000-8000-00000000beef", name: "집" },
        }),
      ],
    });
    renderConnection({ ...ME, role: "member" }, undefined, gatewayDetailPath(TEST_GATEWAY.id));
    const gw = await detail();
    expect(within(gw).getByRole("heading", { level: 1, name: "사무실" })).toBeInTheDocument();
    expect(within(gw).getByText("연결됨")).toBeInTheDocument();
    const agents = await within(gw).findByRole("region", { name: "에이전트" });
    await within(agents).findByText("Dev 에이전트");
    expect(within(agents).queryByText("Main 에이전트")).not.toBeInTheDocument();
    // 개수는 카드 머리의 제목 옆 — 이 Gateway 의 에이전트 1
    expect(
      within(agents).getByRole("heading", { level: 2, name: "에이전트" }).nextElementSibling,
    ).toHaveTextContent(/^1$/);
    expect(screen.queryByRole("region", { name: "플러그인" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "브리지 토큰" })).not.toBeInTheDocument();
    expect(gw).not.toHaveTextContent("wss://");
    expect(server.setupCalls()).toEqual([]);
  });

  it("role 이 없는 옛 me 도 owner 가 아닌 것으로 본다", async () => {
    const server = stubSetupServer();
    renderConnection(
      { user: ME.user, workspaceId: ME.workspaceId },
      undefined,
      gatewayDetailPath(TEST_GATEWAY.id),
    );
    expect(
      await within(await detail()).findByRole("heading", { level: 1, name: "사무실" }),
    ).toBeInTheDocument();
    expect(server.setupCalls()).toEqual([]);
  });

  it("없는 Gateway id 면 「이 연결을 찾을 수 없습니다」와 「← 에이전트와 연결」", async () => {
    stubSetupServer();
    renderConnection(undefined, undefined, gatewayDetailPath("0190a000-0000-7000-8000-00000000dead"));
    const gone = await screen.findByTestId("connection-not-found");
    expect(gone).toHaveTextContent("이 연결을 찾을 수 없습니다");
    expect(within(gone).getByRole("link", { name: "에이전트와 연결" })).toHaveAttribute(
      "href",
      "/settings/connection",
    );
  });

  it("상세를 연 채 다른 곳에서 지워지면(setup.status 에서 빠짐) 「이 연결을 찾을 수 없습니다」", async () => {
    let gone = false;
    stubSetupServer({ status: () => (gone ? statusOf({ noGateway: true }) : statusOf()) });
    const qc = renderConnection();
    await detail();
    gone = true;
    await act(() => qc.invalidateQueries({ queryKey: qk.setupStatus }));
    expect(await screen.findByText("이 연결을 찾을 수 없습니다")).toBeInTheDocument();
  });
});

describe("Gateway 머리", () => {
  it("이름(h1)·상태 배지, 한 줄 메타 「OpenClaw Gateway · 주소 · 버전」 — 서버 버전 칸은 없다", async () => {
    stubSetupServer({ status: statusOf({ server: { version: "1.2.3" } }) });
    renderConnection();
    const gw = await detail();
    expect(within(gw).getByRole("heading", { level: 1, name: "사무실" })).toBeInTheDocument();
    expect(within(gw).getByText("연결됨")).toBeInTheDocument();
    expect(gw).toHaveTextContent("OpenClaw Gateway · wss://gateway.example.com · 2026.9.5");
    expect(screen.queryByRole("region", { name: "서버" })).not.toBeInTheDocument();
    expect(screen.queryByText(/1\.2\.3/)).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "에이전트와 연결" })).toBeInTheDocument();
  });

  it("drift 면 버전 옆에 「저장소가 검증한 버전(핀)과 다릅니다」", async () => {
    stubSetupServer({
      status: statusOf({ gateway: { version: "2026.9.5", pinned: "2026.9.4", drift: true } }),
    });
    renderConnection();
    const gw = await detail();
    expect(await within(gw).findByText(/: 검증한 버전\(2026\.9\.4\)과 다릅니다/)).toBeInTheDocument();
  });

  it("drift 가 아니면 그 줄이 없다", async () => {
    stubSetupServer({
      status: statusOf({ gateway: { version: "2026.9.4", pinned: "2026.9.4", drift: false } }),
    });
    renderConnection();
    const gw = await detail();
    await within(gw).findByText("연결됨");
    expect(gw).not.toHaveTextContent("저장소가 검증한");
  });

  it("down 이면 Gateway 주소·토큰과 서버 로그를 보라고 안내한다 — .env 는 더 말하지 않는다", async () => {
    stubSetupServer({ status: statusOf({ gateway: { state: "down", version: null } }) });
    renderConnection();
    const gw = await detail();
    expect(await within(gw).findByText("연결 안 됨")).toBeInTheDocument();
    expect(gw).toHaveTextContent("Gateway 주소·토큰과 서버 로그를 확인하세요.");
    expect(gw).not.toHaveTextContent(".env");
    expect(gw).not.toHaveTextContent("OPENCLAW_GATEWAY_URL");
  });

  it("Gateway 가 없으면 트리에 빈 상태 한 줄과 「연결 추가」, 브리지 토큰은 부르지 않는다(Review Focus 5)", async () => {
    const server = stubSetupServer({ status: statusOf({ noGateway: true, plugin: null }) });
    renderConnection(undefined, undefined, "/settings/connection");
    const nav = await screen.findByRole("navigation", { name: "연결 목록" });
    expect(await within(nav).findByText("연결이 없습니다")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "연결 추가" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "브리지 토큰" })).not.toBeInTheDocument();
    expect(server.calls.filter((c) => c.url.includes("bridge-tokens"))).toEqual([]);
  });

  it("꺼 둔 Gateway 는 「꺼짐」, 상세 제목이 Gateway 이름이다", async () => {
    stubSetupServer({ status: statusOf({ gateway: { state: "disabled", version: null } }) });
    renderConnection();
    const gw = await detail();
    expect(await within(gw).findByText("꺼짐")).toBeInTheDocument();
    expect(gw).toHaveTextContent("사무실");
  });

  it.each(["connected", "reconnecting"] as const)(
    "%s 이면(페어링 대기도 아니면) 주소·서버 로그 안내가 없다",
    async (state) => {
      stubSetupServer({ status: statusOf({ gateway: { state } }) });
      renderConnection();
      const gw = await detail();
      expect(await within(gw).findByText(state === "connected" ? "연결됨" : "재연결 중")).toBeInTheDocument();
      expect(gw).not.toHaveTextContent("서버 로그");
    },
  );

  it("페어링 대기 — 요청 id 와 승인 명령을 복사한다, 5분 전에는 강조하지 않는다", async () => {
    const since = new Date(Date.now() - 60_000).toISOString();
    stubSetupServer({
      status: statusOf({ gateway: { state: "reconnecting", pairing: { requestId: "req-123", since } } }),
    });
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    renderConnection();
    const gw = await detail();
    expect(await within(gw).findByText("openclaw devices approve req-123")).toBeInTheDocument();
    expect(within(gw).getByText("페어링 대기")).toBeInTheDocument();
    expect(gw).toHaveTextContent("req-123");
    expect(within(gw).queryByText(/5분 넘게/)).not.toBeInTheDocument();
    await userEvent.click(within(gw).getByRole("button", { name: "승인 명령 복사" }));
    expect(writeText).toHaveBeenCalledWith("openclaw devices approve req-123");
    expect(await within(gw).findByText("복사됨")).toBeInTheDocument();
  });

  it("페어링 대기가 5분을 넘으면 강조한다", async () => {
    const since = new Date(Date.now() - 6 * 60_000).toISOString();
    stubSetupServer({
      status: statusOf({ gateway: { state: "reconnecting", pairing: { requestId: "req-123", since } } }),
    });
    renderConnection();
    const gw = await detail();
    expect(await within(gw).findByText(/5분 넘게 승인을 기다리고 있습니다/)).toBeInTheDocument();
  });

  it("요청 id 를 받지 못했으면 approve 명령 대신 devices list 로 찾으라고 한다", async () => {
    stubSetupServer({
      status: statusOf({
        gateway: { state: "reconnecting", pairing: { requestId: "", since: new Date().toISOString() } },
      }),
    });
    renderConnection();
    const gw = await detail();
    expect(await within(gw).findByText(/요청 id를 받지 못했습니다/)).toBeInTheDocument();
    expect(within(gw).getByText("openclaw devices list")).toBeInTheDocument();
    expect(gw).not.toHaveTextContent("devices approve");
  });

  it("복사가 실패하면 직접 선택해 복사하라고 알린다", async () => {
    stubSetupServer({
      status: statusOf({
        gateway: { state: "reconnecting", pairing: { requestId: "req-9", since: new Date().toISOString() } },
      }),
    });
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: { writeText: vi.fn(async () => Promise.reject(new Error("denied"))) },
    });
    renderConnection();
    const gw = await detail();
    await userEvent.click(await within(gw).findByRole("button", { name: "승인 명령 복사" }));
    expect(await within(gw).findByText(/직접 선택해 복사하세요/)).toBeInTheDocument();
  });
});

describe("플러그인", () => {
  it("접속·SDK·Gateway 버전 한 줄, 같은 빌드 — 붙어 있으면 설치 상자는 「다시 설치 방법」으로 접혀 「새 토큰 발급」의 설치 명령을 가리킨다", async () => {
    stubSetupServer();
    renderConnection();
    const pl = await region("플러그인");
    expect(await within(pl).findByText("서버와 같은 빌드입니다")).toBeInTheDocument();
    // 연결된 것은 배지로 알리지 않는다 — 버전 줄이 그 자리다
    expect(pl).not.toHaveTextContent("연결됨");
    expect(pl).toHaveTextContent("2026.9.4");
    expect(pl).toHaveTextContent("2026.9.5");
    expect(pl).not.toHaveTextContent(SHA_FILE);
    const head = await installBox();
    expect(head).not.toHaveAttribute("open");
    expect(within(head).getByText("다시 설치 방법")).toBeInTheDocument();
    // 받기 버튼·sha·크기·/tmp 설치 명령은 없다 — 설치는 「새 토큰 발급」이 주는 한 줄로 한다
    expect(within(head).queryByRole("button", { name: "플러그인 받기" })).not.toBeInTheDocument();
    expect(head).not.toHaveTextContent(SHA_FILE);
    expect(head).not.toHaveTextContent(SHA_A);
    expect(within(head).queryByTestId("plugin-install-commands")).not.toBeInTheDocument();
    expect(head).toHaveTextContent(/‘새 토큰 발급’에 표시되는 명령/);
    expect(screen.queryByRole("region", { name: "플러그인 받기" })).not.toBeInTheDocument();
  });

  it("docker-deploy.md 의 설치 한 줄은 대화상자의 한 줄과 같은 꼴이다 — 오리진·토큰 자리만 다르다", () => {
    const doc = readFileSync(
      resolve(import.meta.dirname, "../../../../../docs/guides/docker-deploy.md"),
      "utf8",
    );
    const want = pluginInstallCommand("https://<도메인>", "<브리지 토큰>");
    // 코드 블록 안의 줄 그대로(맨 앞 공백 포함) — 문서를 따라 치는 사람이 대화상자와 같은 줄을 본다
    const blocks = [...doc.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1] ?? "");
    const lines = blocks.flatMap((b) => b.split("\n")).filter((l) => l.includes("/plugin-install.sh |"));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toBe(want);
  });

  it("다른 빌드면 「「새 토큰 발급」의 설치 명령을 다시 돌리세요」 경고", async () => {
    stubSetupServer({ status: statusOf({ plugin: { bundleSha256: SHA_B }, pluginMatches: false }) });
    renderConnection();
    const pl = await region("플러그인");
    expect(
      await within(pl).findByText(/서버와 다른 빌드입니다. ‘새 토큰 발급’의 설치 명령을 다시 실행하세요/),
    ).toBeInTheDocument();
    expect(within(pl).queryByText("서버와 같은 빌드입니다")).not.toBeInTheDocument();
  });

  it("옛 플러그인(bundleSha256 없음)이면 「빌드를 알 수 없습니다」", async () => {
    stubSetupServer({ status: statusOf({ plugin: { bundleSha256: null }, pluginMatches: null }) });
    renderConnection();
    const pl = await region("플러그인");
    expect(
      await within(pl).findByText(/빌드를 확인할 수 없습니다. ‘새 토큰 발급’의 설치 명령을 다시 실행하세요/),
    ).toBeInTheDocument();
    expect(within(pl).queryByText(/다른 빌드/)).not.toBeInTheDocument();
    expect(within(pl).queryByText("서버와 같은 빌드입니다")).not.toBeInTheDocument();
  });

  it("접속한 플러그인이 없으면 그렇게 말하고 빌드 비교 문구는 없다 — 설치 상자는 펼친 채", async () => {
    stubSetupServer({ status: statusOf({ plugin: null, pluginMatches: null }) });
    renderConnection();
    const pl = await region("플러그인");
    expect(await within(pl).findByText(/접속한 플러그인이 없습니다/)).toBeInTheDocument();
    const box = await installBox();
    expect(box).toHaveAttribute("open");
    expect(within(box).getByText("플러그인 설치")).toBeInTheDocument();
    expect(within(pl).queryByText(/빌드를 확인할 수 없습니다/)).not.toBeInTheDocument();
    expect(within(pl).queryByText(/같은 빌드/)).not.toBeInTheDocument();
  });

  it("서버에 플러그인 파일이 없으면 설치 상자에 만드는 법", async () => {
    stubSetupServer({ status: statusOf({ pluginFile: { available: false }, pluginMatches: null }) });
    renderConnection();
    const head = await installBox();
    expect(
      await within(head).findByText("pnpm -F @dodok/openclaw-plugin run pack:plugin"),
    ).toBeInTheDocument();
    expect(head).not.toHaveTextContent(/‘새 토큰 발급’에 표시되는 명령/);
    const pl = await region("플러그인");
    // 번들 sha 를 보낸 플러그인이어도 서버 쪽을 모르면 「다시 돌리세요」라고 하지 않는다
    expect(within(pl).queryByText(/설치 명령을 다시 실행하세요/)).not.toBeInTheDocument();
  });
});

describe("플러그인 npm 판(플러그인 npm 배포 D3·D4·D6)", () => {
  const RELEASE = { state: "available" as const, version: "0.2.0", minHostVersion: "2026.9.4" };
  const npmPlugin = { version: "0.1.0", bundleSha256: SHA_B, npmUpdate: true, remoteUpdate: "on" as const };

  it("「플러그인 <판> · 최신 <판>」과 「업데이트」 — npm 판이면 다른 빌드는 경고가 아니라 안내", async () => {
    stubSetupServer({
      status: statusOf({
        plugin: npmPlugin,
        pluginMatches: false,
        pluginRelease: RELEASE,
        first: { pluginNpm: { installable: true, reason: null } },
      }),
    });
    renderConnection();
    const pl = await region("플러그인");
    expect(await within(pl).findByText("플러그인 0.1.0 · 최신 0.2.0")).toBeInTheDocument();
    expect(within(pl).getByRole("button", { name: "업데이트" })).toBeEnabled();
    const note = within(pl).getByText("서버와 다른 빌드입니다. npm 버전이면 정상입니다.");
    expect(note.closest("[role=alert]")).toBeNull();
    expect(within(pl).queryByText(/‘새 토큰 발급’의 설치 명령을 다시 실행하세요/)).not.toBeInTheDocument();
  });

  it("npm 판이면 번들 sha 를 몰라도 「빌드를 알 수 없습니다」 경고 대신 안내 — 판으로 가른다", async () => {
    stubSetupServer({
      status: statusOf({
        plugin: { ...npmPlugin, bundleSha256: null },
        pluginMatches: null,
        pluginRelease: RELEASE,
        first: { pluginNpm: { installable: true, reason: null } },
      }),
    });
    renderConnection();
    const pl = await region("플러그인");
    expect(
      await within(pl).findByText("서버와 다른 빌드입니다. npm 버전이면 정상입니다."),
    ).toBeInTheDocument();
    expect(within(pl).queryByText(/빌드를 알 수 없습니다/)).not.toBeInTheDocument();
  });

  it("최신과 같으면 단추가 없다", async () => {
    stubSetupServer({
      status: statusOf({
        plugin: { ...npmPlugin, version: "0.2.0" },
        pluginMatches: false,
        pluginRelease: RELEASE,
        first: { pluginNpm: { installable: true, reason: null } },
      }),
    });
    renderConnection();
    const pl = await region("플러그인");
    expect(await within(pl).findByText("플러그인 0.2.0 · 최신 0.2.0")).toBeInTheDocument();
    expect(within(pl).queryByRole("button", { name: "업데이트" })).not.toBeInTheDocument();
  });

  it("그 Gateway 판에 깔 수 없으면 단추가 잠기고 까닭을 보인다", async () => {
    const reason = "이 Gateway 버전(2026.9.3)에는 설치할 수 없습니다. Gateway를 업데이트하세요.";
    stubSetupServer({
      status: statusOf({
        plugin: npmPlugin,
        pluginMatches: false,
        pluginRelease: RELEASE,
        first: { pluginNpm: { installable: false, reason } },
      }),
    });
    renderConnection();
    const pl = await region("플러그인");
    expect(await within(pl).findByText(reason)).toBeInTheDocument();
    expect(within(pl).getByRole("button", { name: "업데이트" })).toBeDisabled();
  });

  it("맞는 npm 판이 없으면 그 문구, 단추가 없다", async () => {
    const reason = "이 서버와 호환되는 npm 버전이 없습니다. 서버와 같은 빌드로 설치하세요.";
    stubSetupServer({
      status: statusOf({
        plugin: npmPlugin,
        pluginMatches: false,
        pluginRelease: { state: "none" },
        first: { pluginNpm: { installable: false, reason } },
      }),
    });
    renderConnection();
    const pl = await region("플러그인");
    expect(await within(pl).findByText(reason)).toBeInTheDocument();
    expect(within(pl).queryByRole("button", { name: "업데이트" })).not.toBeInTheDocument();
  });

  it("프로토콜이 달라 거절된 플러그인 — 「이 플러그인 판(<판>)은 서버와 프로토콜이 다릅니다」 경고", async () => {
    stubSetupServer({
      status: statusOf({
        plugin: null,
        pluginMatches: null,
        rejected: { version: "0.9.0", protocol: 2, at: "2026-11-30T00:00:00.000Z" },
      }),
    });
    renderConnection();
    const pl = await region("플러그인");
    const band = await within(pl).findByRole("alert");
    expect(band).toHaveTextContent("이 플러그인 버전(0.9.0)은 서버와 프로토콜이 다릅니다");
  });
});

describe("브리지 토큰", () => {
  it("목록 — 라벨·dbt_ 앞 6자·지금 접속 중·폐기됨(그 Gateway 의 토큰)", async () => {
    stubSetupServer({
      tokens: [
        tokenOf(1, { label: "env", prefix: "abc123", connected: true }),
        tokenOf(2, { label: "노트북", prefix: "xyz789" }),
        tokenOf(3, { label: "옛것", prefix: "old000", revokedAt: "2026-09-24T00:00:00.000Z" }),
      ],
    });
    renderConnection();
    const br = await region("브리지 토큰");
    // env 라벨도 다른 라벨과 같다 — .env 에서 이어받는 토큰은 없다(멀티 Gateway 스펙 「.env」 절)
    const envRow = await within(br).findByRole("listitem", { name: "env" });
    expect(envRow).toHaveTextContent("dbt_abc123…");
    expect(envRow).toHaveTextContent("사용 중");
    // 상태 색(success 점 + 글) — 강조색 배지가 아니다(연결 재설계 스펙 「상태 색」)
    expect(within(envRow).getByText("사용 중")).toHaveAttribute("data-tone", "success");
    const row2 = within(br).getByRole("listitem", { name: "노트북" });
    expect(row2).toHaveTextContent("dbt_xyz789…");
    expect(row2).not.toHaveTextContent("사용 중");
    const row3 = within(br).getByRole("listitem", { name: "옛것" });
    expect(row3).toHaveTextContent("폐기됨");
    expect(within(row3).queryByRole("button", { name: /폐기/ })).not.toBeInTheDocument();
    // 브리지 주소는 설명 없이 라벨 + 값 한 줄로 남는다(2026-11-10 문구 걷기 리뷰)
    expect(within(br).getByTestId("bridge-url")).toHaveTextContent(`브리지 주소${PUBLIC_URL}`);
  });

  it("폐기된 줄에만 「제거」 — 확인 없이 POST 한 번, 줄이 빠지고 초점은 옆 폐기 줄의 「제거」로", async () => {
    const server = stubSetupServer({
      tokens: [
        tokenOf(1, { label: "env", connected: true }),
        tokenOf(2, { label: "옛것1", revokedAt: "2026-09-24T00:00:00.000Z" }),
        tokenOf(3, { label: "옛것2", revokedAt: "2026-09-24T00:00:00.000Z" }),
      ],
    });
    renderConnection();
    const br = await region("브리지 토큰");
    await within(br).findByRole("listitem", { name: "env" });
    expect(within(br).getAllByRole("button", { name: /목록에서 제거/ })).toHaveLength(2);
    await userEvent.click(within(br).getByRole("button", { name: "옛것1 목록에서 제거" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(within(br).queryByRole("listitem", { name: "옛것1" })).toBeNull());
    expect(server.count("POST", `${TOKENS_PATH}/${tokenId(2)}/hide`)).toBe(1);
    await waitFor(() =>
      expect(within(br).getByRole("button", { name: "옛것2 목록에서 제거" })).toHaveFocus(),
    );
  });

  it("「모두 제거」는 확인 뒤에만 POST — 폐기된 줄이 다 빠지면 단추도 사라진다", async () => {
    const server = stubSetupServer({
      tokens: [
        tokenOf(1, { label: "env", connected: true }),
        tokenOf(2, { label: "옛것1", revokedAt: "2026-09-24T00:00:00.000Z" }),
        tokenOf(3, { label: "옛것2", revokedAt: "2026-09-24T00:00:00.000Z" }),
      ],
    });
    renderConnection();
    const br = await region("브리지 토큰");
    await userEvent.click(await within(br).findByRole("button", { name: "모두 제거" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("2개를 목록에서 제거합니다. 기록은 남습니다.");
    expect(server.count("POST", `${TOKENS_PATH}/hide-inactive`)).toBe(0);
    await userEvent.click(within(dialog).getByRole("button", { name: "모두 제거" }));
    await waitFor(() => expect(within(br).queryByRole("listitem", { name: /옛것/ })).toBeNull());
    expect(server.count("POST", `${TOKENS_PATH}/hide-inactive`)).toBe(1);
    expect(within(br).queryByRole("button", { name: "모두 제거" })).toBeNull();
    expect(within(br).getByRole("listitem", { name: "env" })).toBeInTheDocument();
  });

  it("활성 토큰이 0개면 「사용할 수 있는 토큰이 없습니다」 — 폐기된 줄과 함께 보여도 모순되지 않는다", async () => {
    stubSetupServer({
      status: statusOf({ plugin: null, pluginMatches: null }),
      tokens: [tokenOf(1, { revokedAt: "2026-09-24T00:00:00.000Z" })],
    });
    renderConnection();
    const br = await region("브리지 토큰");
    expect(await within(br).findByText("사용할 수 있는 토큰이 없습니다")).toBeInTheDocument();
    expect(within(br).getByRole("listitem", { name: "토큰-1" })).toHaveTextContent("폐기됨");
  });

  it("폐기된 줄이 있어도 활성 토큰이 하나라도 있으면 「토큰이 없습니다」가 없다", async () => {
    stubSetupServer({
      status: statusOf({ plugin: { tokenId: tokenId(2) } }),
      tokens: [tokenOf(1, { revokedAt: "2026-09-24T00:00:00.000Z" }), tokenOf(2, { connected: true })],
    });
    renderConnection();
    const br = await region("브리지 토큰");
    await within(br).findByRole("listitem", { name: "토큰-2" });
    expect(br).not.toHaveTextContent("토큰이 없습니다");
    expect(br).not.toHaveTextContent("쓸 수 있는 토큰");
  });

  it("교체 — setup.status 로 접속 토큰이 새 것으로 옮겨 가면 「사용 중」이 옮고 옛 줄에 「이제 폐기해도 됩니다」", async () => {
    stubSetupServer({
      status: statusOf({ plugin: { tokenId: tokenId(1) } }),
      tokens: [tokenOf(1, { connected: true }), tokenOf(2)],
    });
    const qc = renderConnection();
    const br = await region("브리지 토큰");
    const oldRow = await within(br).findByRole("listitem", { name: "토큰-1" });
    const newRow = within(br).getByRole("listitem", { name: "토큰-2" });
    await waitFor(() => expect(oldRow).toHaveTextContent("사용 중"));
    // 새 토큰을 막 발급했을 뿐이면 어느 쪽도 폐기 권유가 없다
    expect(br).not.toHaveTextContent("플러그인이 새 토큰으로 연결되어 있어 폐기해도 됩니다.");

    act(() => {
      qc.setQueryData<SetupStatus>(qk.setupStatus, statusOf({ plugin: { tokenId: tokenId(2) } }));
    });
    await waitFor(() => expect(newRow).toHaveTextContent("사용 중"));
    expect(oldRow).not.toHaveTextContent("사용 중");
    expect(oldRow).toHaveTextContent("플러그인이 새 토큰으로 연결되어 있어 폐기해도 됩니다.");
    expect(newRow).not.toHaveTextContent("플러그인이 새 토큰으로 연결되어 있어 폐기해도 됩니다.");
  });

  it("이미 폐기한 옛 줄에는 「이제 폐기해도 됩니다」가 없다", async () => {
    stubSetupServer({
      status: statusOf({ plugin: { tokenId: tokenId(2) } }),
      tokens: [tokenOf(1, { revokedAt: "2026-09-24T00:00:00.000Z" }), tokenOf(2, { connected: true })],
    });
    renderConnection();
    const br = await region("브리지 토큰");
    const oldRow = await within(br).findByRole("listitem", { name: "토큰-1" });
    await waitFor(() =>
      expect(within(br).getByRole("listitem", { name: "토큰-2" })).toHaveTextContent("사용 중"),
    );
    expect(oldRow).toHaveTextContent("폐기됨");
    expect(br).not.toHaveTextContent("플러그인이 새 토큰으로 연결되어 있어 폐기해도 됩니다.");
  });

  describe("폐기", () => {
    it("접속 중이 아닌 토큰 — 확인 한 번 뒤 DELETE, 목록을 다시 받는다", async () => {
      const server = stubSetupServer({
        status: statusOf({ plugin: { tokenId: tokenId(2) } }),
        tokens: [tokenOf(1), tokenOf(2, { connected: true })],
      });
      renderConnection();
      const br = await region("브리지 토큰");
      const row = await within(br).findByRole("listitem", { name: "토큰-1" });
      await userEvent.click(within(row).getByRole("button", { name: "토큰-1 폐기" }));
      const dialog = await screen.findByRole("alertdialog");
      expect(dialog).not.toHaveTextContent("에이전트가 중지됩니다");
      await userEvent.click(within(dialog).getByRole("button", { name: "폐기" }));
      await waitFor(() => expect(row).toHaveTextContent("폐기됨"));
      expect(server.count("DELETE", `${TOKENS_PATH}/${tokenId(1)}`)).toBe(1);
    });

    it("확인 「폐기」를 같은 틱에 두 번 눌러도 DELETE 는 한 번(공용 ConfirmDialog 의 같은 틱 가드)", async () => {
      const server = stubSetupServer({
        status: statusOf({ plugin: { tokenId: tokenId(2) } }),
        tokens: [tokenOf(1), tokenOf(2, { connected: true })],
      });
      renderConnection();
      const br = await region("브리지 토큰");
      const row = await within(br).findByRole("listitem", { name: "토큰-1" });
      await userEvent.click(within(row).getByRole("button", { name: "토큰-1 폐기" }));
      const confirm = within(await screen.findByRole("alertdialog")).getByRole("button", { name: "폐기" });
      act(() => {
        confirm.click();
        confirm.click();
      });
      await waitFor(() => expect(row).toHaveTextContent("폐기됨"));
      expect(server.count("DELETE", `${TOKENS_PATH}/${tokenId(1)}`)).toBe(1);
    });

    it("접속 중인 토큰 — 「에이전트가 중지됩니다」 확인, 다른 활성 토큰이 있으면 한 번으로 끝", async () => {
      const server = stubSetupServer({
        status: statusOf({ plugin: { tokenId: tokenId(1) } }),
        tokens: [tokenOf(1, { connected: true }), tokenOf(2)],
      });
      renderConnection();
      const br = await region("브리지 토큰");
      const row = await within(br).findByRole("listitem", { name: "토큰-1" });
      await userEvent.click(within(row).getByRole("button", { name: "토큰-1 폐기" }));
      const dialog = await screen.findByRole("alertdialog");
      expect(dialog).toHaveTextContent("에이전트가 중지됩니다");
      await userEvent.click(within(dialog).getByRole("button", { name: "폐기" }));
      await waitFor(() => expect(server.count("DELETE", `${TOKENS_PATH}/${tokenId(1)}`)).toBe(1));
    });

    it("마지막 활성 토큰 — 두 번째 확인까지 가야 DELETE, 두 번째에서 취소하면 보내지 않는다", async () => {
      const server = stubSetupServer({
        status: statusOf({ plugin: { tokenId: tokenId(1) } }),
        tokens: [tokenOf(1, { connected: true }), tokenOf(2, { revokedAt: "2026-09-24T00:00:00.000Z" })],
      });
      renderConnection();
      const br = await region("브리지 토큰");
      const row = await within(br).findByRole("listitem", { name: "토큰-1" });
      const url = `${TOKENS_PATH}/${tokenId(1)}`;

      await userEvent.click(within(row).getByRole("button", { name: "토큰-1 폐기" }));
      await userEvent.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", { name: "폐기" }),
      );
      const second = await screen.findByRole("alertdialog");
      await waitFor(() => expect(second).toHaveTextContent("마지막 토큰을 폐기할까요?"));
      expect(server.count("DELETE", url)).toBe(0);
      await userEvent.click(within(second).getByRole("button", { name: "취소" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
      expect(server.count("DELETE", url)).toBe(0);

      await userEvent.click(within(row).getByRole("button", { name: "토큰-1 폐기" }));
      await userEvent.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", { name: "폐기" }),
      );
      await waitFor(() =>
        expect(screen.getByRole("alertdialog")).toHaveTextContent("마지막 토큰을 폐기할까요?"),
      );
      const confirm = within(screen.getByRole("alertdialog")).getByRole("button", { name: "폐기" });
      await waitFor(() => expect(confirm).not.toHaveAttribute("aria-disabled"), { timeout: 2000 });
      await userEvent.click(confirm);
      await waitFor(() => expect(server.count("DELETE", url)).toBe(1));
    });

    describe("마지막 활성 토큰의 두 번째 확인은 첫 확인의 입력이 번지지 않는다", () => {
      const url = `${TOKENS_PATH}/${tokenId(1)}`;
      async function openFirst() {
        const server = stubSetupServer({
          status: statusOf({ plugin: { tokenId: tokenId(1) } }),
          tokens: [tokenOf(1, { connected: true })],
        });
        renderConnection();
        const br = await region("브리지 토큰");
        const row = await within(br).findByRole("listitem", { name: "토큰-1" });
        await userEvent.click(within(row).getByRole("button", { name: "토큰-1 폐기" }));
        const dialog = await screen.findByRole("alertdialog");
        return { server, first: within(dialog).getByRole("button", { name: "폐기" }) };
      }

      // 두 번째 단계는 새 창이다 — 화면 읽기가 새 물음을 처음부터 읽는다
      const secondStep = () => screen.findByRole("alertdialog", { name: "마지막 토큰을 폐기할까요?" });

      it("두 번째 단계 — 확인 버튼은 새 요소로, 잠깐 잠겨 있고, 초점은 취소", async () => {
        const { server, first } = await openFirst();
        const footer = first.parentElement;
        expect([...(footer?.children ?? [])].map((b) => b.textContent)).toEqual(["취소", "폐기"]);
        await userEvent.click(first);
        const dialog = await secondStep();
        const confirm = within(dialog).getByRole("button", { name: "폐기" });
        expect(confirm).not.toBe(first);
        expect(confirm).toHaveAttribute("aria-disabled", "true");
        await waitFor(() => expect(within(dialog).getByRole("button", { name: "취소" })).toHaveFocus());
        await waitFor(() => expect(confirm).not.toHaveAttribute("aria-disabled"), { timeout: 2000 });
        expect(server.count("DELETE", url)).toBe(0);
      });

      it("「폐기」 더블클릭은 DELETE 를 보내지 않는다", async () => {
        const { server, first } = await openFirst();
        await userEvent.dblClick(first);
        await secondStep();
        expect(server.count("DELETE", url)).toBe(0);
      });

      it("잠긴 동안 「폐기」를 눌러도 보내지 않는다", async () => {
        const { server, first } = await openFirst();
        await userEvent.click(first);
        const dialog = await secondStep();
        await userEvent.click(await within(dialog).findByRole("button", { name: "폐기" }));
        expect(server.count("DELETE", url)).toBe(0);
      });

      it.each([
        ["Enter 두 번", "{Enter}{Enter}"],
        ["Enter 키 반복", "{Enter>6}"],
        ["스페이스 두 번", "[Space][Space]"],
      ])("%s은 DELETE 를 보내지 않는다", async (_name, keys) => {
        const { server, first } = await openFirst();
        first.focus();
        await userEvent.keyboard(keys);
        await new Promise((r) => setTimeout(r, 50));
        expect(server.count("DELETE", url)).toBe(0);
      });
    });

    it("폐기한 뒤 초점은 아래 줄의 「폐기」로, 아래에 활성 줄이 없으면 「새 토큰 발급」으로", async () => {
      stubSetupServer({
        status: statusOf({ plugin: { tokenId: tokenId(1) } }),
        tokens: [
          tokenOf(1, { connected: true }),
          tokenOf(2),
          tokenOf(3, { revokedAt: "2026-09-24T00:00:00.000Z" }),
          tokenOf(4),
        ],
      });
      renderConnection();
      const br = await region("브리지 토큰");
      const revokeOf = (n: number) => within(br).getByRole("button", { name: `토큰-${n} 폐기` });
      await within(br).findByRole("listitem", { name: "토큰-2" });

      // 바로 아래(3)는 폐기된 줄이라 건너뛴다
      await userEvent.click(revokeOf(2));
      await userEvent.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", { name: "폐기" }),
      );
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
      await waitFor(() => expect(revokeOf(4)).toHaveFocus());

      await userEvent.click(revokeOf(4));
      await userEvent.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", { name: "폐기" }),
      );
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
      await waitFor(() => expect(within(br).getByRole("button", { name: "새 토큰 발급" })).toHaveFocus());
    });
  });
});
