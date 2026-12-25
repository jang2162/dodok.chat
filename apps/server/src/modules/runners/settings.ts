/**
 * 앱의 러너 설정 저장소(러너 설정 앱 스펙) — 러너(토큰 행)마다 한 줄, 서버가 정본이다. 저장마다 version 이 1 씩 오르고, 러너는 받은
 * 설정을 머신 천장과 겹쳐 쓴다(천장 판정은 러너 — 서버 값은 믿지 않는다). 처음 붙는 러너는 hello 값으로 첫 설정을 만들고(seed), 첫
 * 보고의 천장 보기로 다듬는다(reconcile — 사람이 아직 고치지 않았을 때만). 그 러너에서 처음 보는 천장 루트만 따라 넣는다 — 이미 본
 * 것(사람이 지운 것 포함)은 다시 넣지 않고, 천장에서 빠진 것을 지우지도 않는다. 보고마다 그 천장 보기(경로 없음)를 함께 적어, 러너가
 * 꺼진 동안에도 화면과 저장이 천장 루트를 둔 러너인지 안다
 */
import { randomBytes } from "node:crypto";
import {
  RunnerCeilingView,
  type RunnerHello,
  RunnerSettings,
  type RunnerSettingsApply,
  type RunnerSettingsReport,
} from "@dodok/shared";
import { firstRunnerSettings, settingsWithCeiling, withCeilingRoots } from "@dodok/runner-adapter";
import { eq } from "drizzle-orm";
import { type Db, one } from "../../db/client";
import { runnerSettings } from "../../db/schema";
import { apiError } from "../../http/errors";

type Stored = RunnerSettingsApply & {
  updatedBy: string | null;
  seenCeilingRootIds: string[];
  /** 러너가 마지막으로 알린 머신 천장 보기 — 천장이 없거나 아직 모르면 null */
  ceiling: RunnerCeilingView | null;
};

async function readRow(db: Pick<Db, "select">, tokenId: string): Promise<Stored | undefined> {
  const row = await one(db.select().from(runnerSettings).where(eq(runnerSettings.runnerTokenId, tokenId)));
  if (!row) return undefined;
  return {
    version: row.version,
    settings: RunnerSettings.parse(JSON.parse(row.settingsJson)),
    updatedBy: row.updatedBy,
    seenCeilingRootIds: JSON.parse(row.seenCeilingRootIdsJson) as string[],
    ceiling: row.ceilingJson === null ? null : RunnerCeilingView.parse(JSON.parse(row.ceilingJson)),
  };
}

async function writeRow(
  db: Pick<Db, "insert">,
  tokenId: string,
  value: Stored,
  now: Date,
): Promise<RunnerSettingsApply> {
  const set = {
    version: value.version,
    settingsJson: JSON.stringify(value.settings),
    updatedAt: now,
    updatedBy: value.updatedBy,
    seenCeilingRootIdsJson: JSON.stringify(value.seenCeilingRootIds),
    ceilingJson: value.ceiling === null ? null : JSON.stringify(value.ceiling),
  };
  await db
    .insert(runnerSettings)
    .values({ runnerTokenId: tokenId, ...set })
    .onConflictDoUpdate({ target: [runnerSettings.workspaceId, runnerSettings.runnerTokenId], set });
  return { version: value.version, settings: value.settings };
}

/** 그 러너의 앱 설정 — 없으면(한 번도 저장·seed 하지 않았다) undefined */
export async function getRunnerSettings(db: Db, tokenId: string): Promise<RunnerSettingsApply | undefined> {
  const row = await readRow(db, tokenId);
  return row && { version: row.version, settings: row.settings };
}

/** 그 러너가 마지막으로 알린 머신 천장 보기 — 설정이 없거나 천장이 없으면 null(러너가 꺼져 있어도 남는다) */
export async function getRunnerCeilingView(db: Db, tokenId: string): Promise<RunnerCeilingView | null> {
  return (await readRow(db, tokenId))?.ceiling ?? null;
}

/** 새 루트 id — RunnerRootId 규칙([a-z0-9-]{1,32}). 이미 쓰는 id 와 겹치지 않는다 */
function newRootId(taken: ReadonlySet<string>): string {
  for (;;) {
    const id = `r-${randomBytes(4).toString("hex")}`;
    if (!taken.has(id)) return id;
  }
}

/**
 * 사람이 저장한다 — baseVersion(그 사람이 본 버전, 설정이 없으면 0)이 지금과 다르면 409 CONFLICT. 루트 id 는 서버가 짓는다: 지금
 * 설정에 있는 id 는 그대로(프로젝트 rootId 가 계속 가리킨다), 없는 id 는 새 루트로 보고 새 id 를 준다. 마지막으로 본 천장에 루트가
 * 있으면 새 경로 모양 루트는 400 VALIDATION(details.reason ceiling_roots) — 천장 루트를 둔 러너의 호스트 경로를 서버에 남기지 않는다
 * (러너가 꺼져 path.check 를 못 해도). 이미 저장된 경로 루트(같은 id·같은 경로)는 그대로 둔다
 */
export async function saveRunnerSettings(
  db: Db,
  tokenId: string,
  settings: RunnerSettings,
  userId: string,
  baseVersion: number,
  now = new Date(),
): Promise<RunnerSettingsApply> {
  return db.tx(async (tx) => {
    const current = await readRow(tx, tokenId);
    if ((current?.version ?? 0) !== baseVersion)
      throw apiError("CONFLICT", "runner settings changed — reload and try again", {
        version: current?.version ?? 0,
      });
    if (current?.ceiling?.roots !== undefined) {
      const kept = new Set(
        current.settings.roots.flatMap((r) =>
          r.source.kind === "path" ? [`${r.id}\0${r.source.path}`] : [],
        ),
      );
      const added = settings.roots.some(
        (r) => r.source.kind === "path" && !kept.has(`${r.id}\0${r.source.path}`),
      );
      if (added)
        throw apiError(
          "VALIDATION",
          "이 러너는 머신 천장에 루트가 있어 천장 루트 안에서만 고를 수 있습니다",
          {
            reason: "ceiling_roots",
          },
        );
    }
    const existing = new Set(current?.settings.roots.map((r) => r.id) ?? []);
    const taken = new Set(existing);
    const roots = settings.roots.map((root) => {
      if (existing.has(root.id)) return root;
      const id = newRootId(taken);
      taken.add(id);
      return { ...root, id };
    });
    return writeRow(
      tx,
      tokenId,
      {
        version: baseVersion + 1,
        settings: { ...settings, roots },
        updatedBy: userId,
        seenCeilingRootIds: current?.seenCeilingRootIds ?? [],
        ceiling: current?.ceiling ?? null,
      },
      now,
    );
  });
}

/**
 * 앱 설정이 없는 러너가 처음 붙었다 — 머신 천장이 있는 러너(능력 appSettingsCeiling)는 hello 값(천장)으로 첫 설정(version 1)을 만들고
 * 그때의 천장 루트를 모두 본 것으로 적는다. 천장이 없는 러너의 hello 값은 그 러너가 캐시한 앱 설정의 실효값이라(예: 이 기능 전 백업으로
 * DB 를 되돌렸다) 천장으로 오인하지 않고 안전한 기본값(루트 없음)으로 시작한다. 이미 있으면 그대로 돌려준다
 */
export async function seedRunnerSettings(
  db: Db,
  tokenId: string,
  hello: RunnerHello,
  now = new Date(),
): Promise<RunnerSettingsApply> {
  return db.tx(async (tx) => {
    const current = await readRow(tx, tokenId);
    if (current) return { version: current.version, settings: current.settings };
    const { settings, ceiling } = firstRunnerSettings(hello);
    return writeRow(
      tx,
      tokenId,
      {
        version: 1,
        settings,
        updatedBy: null,
        seenCeilingRootIds: ceiling?.roots?.map((r) => r.id) ?? [],
        ceiling,
      },
      now,
    );
  });
}

const same = (a: RunnerSettings, b: RunnerSettings) => JSON.stringify(a) === JSON.stringify(b);

/**
 * 러너의 보고(settings.apply ack)를 받았다 — 천장 보기로 앱 설정을 맞춘다. 사람이 저장한 적 없는 설정(처음 붙을 때 만든 것)은 천장에
 * 적은 칸을 그 값으로(hello 에 없는 금지 도구·동시 실행 수·켤 수 있는 프로그램까지 — 기존 설정 파일의 러너가 첫 연결 뒤에도 같은
 * 천장으로 돈다), 사람이 저장한 설정은 새 천장 루트만 더한다(지우지 않는다 — 천장에서 빠진 루트는 러너가 「천장 밖」으로 알린다).
 * 어느 쪽이든 더하는 것은 이 러너에서 처음 보는 천장 루트 id 뿐이다 — 이미 본 것은 사람이 지웠어도 되살리지 않는다(PUT 의 push 답
 * 보고도 이 길을 지난다). 누가 마지막으로 저장했는지(updatedBy)는 그대로 둔다. 설정이 바뀐 것이 없으면 null(본 id 만 늘었으면 버전을
 * 올리지 않고 그것만 적는다)
 */
export async function reconcileRunnerSettings(
  db: Db,
  tokenId: string,
  report: RunnerSettingsReport,
  now = new Date(),
): Promise<RunnerSettingsApply | null> {
  const view = report.ceiling;
  return db.tx(async (tx) => {
    const current = await readRow(tx, tokenId);
    if (!current) return null;
    const ceilingChanged = JSON.stringify(view) !== JSON.stringify(current.ceiling);
    if (view === null) {
      if (ceilingChanged) await writeRow(tx, tokenId, { ...current, ceiling: null }, now);
      return null;
    }
    const seen = new Set(current.seenCeilingRootIds);
    const fresh = (view.roots ?? []).filter((r) => !seen.has(r.id));
    const next =
      current.updatedBy === null
        ? settingsWithCeiling(current.settings, { ...view, roots: fresh })
        : withCeilingRoots(current.settings, fresh);
    const seenCeilingRootIds = [...current.seenCeilingRootIds, ...fresh.map((r) => r.id)];
    if (same(next, current.settings)) {
      if (fresh.length > 0 || ceilingChanged)
        await writeRow(tx, tokenId, { ...current, seenCeilingRootIds, ceiling: view }, now);
      return null;
    }
    return writeRow(
      tx,
      tokenId,
      { ...current, version: current.version + 1, settings: next, seenCeilingRootIds, ceiling: view },
      now,
    );
  });
}

/**
 * 러너 어댑터 옵션 settingsFor·onSettingsReport — hello 에서 없으면 만들고 최신을 hello 결과에 싣는다. 보고가 오면 천장 보기로 맞추고,
 * 바뀌었으면 붙은 러너에 다시 보낸다(그 답의 보고는 바뀐 것이 없어 멈춘다)
 */
export function runnerSettingsHooks(deps: {
  db: Db;
  logger: { warn(obj: object, msg: string): void };
  push: (tokenId: string, apply: RunnerSettingsApply) => Promise<unknown>;
}): {
  settingsFor: (tokenId: string, hello: RunnerHello) => Promise<RunnerSettingsApply | null>;
  onSettingsReport: (tokenId: string, report: RunnerSettingsReport) => Promise<void>;
} {
  return {
    settingsFor: (tokenId, hello) => deps.db.section(async () => seedRunnerSettings(deps.db, tokenId, hello)),
    onSettingsReport: async (tokenId, report) => {
      let next: RunnerSettingsApply | null;
      try {
        next = await deps.db.section(async () => reconcileRunnerSettings(deps.db, tokenId, report));
      } catch (err) {
        deps.logger.warn({ err, tokenId }, "runner settings reconcile failed");
        return;
      }
      if (next) {
        const apply = next;
        void deps.db.detached(() => deps.push(tokenId, apply));
      }
    },
  };
}
