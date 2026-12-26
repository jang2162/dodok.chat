import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { ServerConfig } from "../config";
import { localBlobPath } from "../modules/attachments/blob-store";
import { attachmentsDirOf, attachmentsPrefixOf, avatarsDirOf, gatewaysDirOf } from "../org-files";
import { copyPrivateTree } from "../private-tree";
import { SqliteImportError } from "./error";
import { assertSpace, type FreeBytes } from "./space";

/** DB 가 가리키는 파일들. `avatars` 는 파일 이름(`<sha>.<확장자>`), `gateways` 는 Gateway 의 id */
export type FileRefs = { attachments: string[]; avatars: string[]; gateways: string[] };
export type RelocateFiles = (refs: FileRefs, log: (line: string) => void) => Promise<void>;

/** 하드 링크를 걸 수 없는 자리 — 다른 파일 시스템이거나, 링크를 모르거나, 권한이 없거나, 링크가 너무 많다 */
const NO_LINK = new Set(["EXDEV", "EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK", "EACCES"]);

type Move = { from: string; to: string; sha: string };

/**
 * 0.3.0 앞의 자리에서 조직의 폴더로 잇는다. **옛 파일은 지우지도 고치지도 않는다** — 되돌린 서버가 그대로 쓴다. 첨부와 사진은 내용이 바뀌지
 * 않아 하드 링크다(자리를 더 쓰지 않는다). Gateway 폴더는 서버가 토큰을 갱신해 고쳐 쓰므로 복사한다. 여러 번 불러도 된다.
 * DB 의 옮기기를 확정하기 전에 부른다 — 여기서 던지면 자료도 옮기지 않은 것이 된다
 */
export function createRelocator(config: ServerConfig, orgId: string, free?: FreeBytes): RelocateFiles {
  return async (refs, log) => {
    const avatars = avatarsDirOf(config, orgId);
    const moves: Move[] = refs.avatars.map((name) => ({
      from: join(config.DODOK_DATA_DIR, "avatars", name),
      to: join(avatars, name),
      sha: name.slice(0, 64),
    }));
    const s3 = config.attachmentsStorage === "s3" ? config.s3 : undefined;
    if (!s3) {
      const dir = attachmentsDirOf(config, orgId);
      for (const sha of refs.attachments)
        moves.push({ from: localBlobPath(config.attachmentsDir, sha), to: localBlobPath(dir, sha), sha });
    }
    const missing = moveAll(moves, free);
    if (s3) {
      const { copyS3Blobs } = await import("../modules/attachments/s3-store");
      const { copied, missing: gone } = await copyS3Blobs(
        s3,
        attachmentsPrefixOf(s3.prefix, orgId),
        refs.attachments,
      );
      log(`S3: 첨부 ${copied}개를 새 키로 복사했습니다. 이전 객체는 그대로 있습니다.`);
      missing.push(...gone);
    }
    for (const id of refs.gateways) {
      const from = join(config.DODOK_DATA_DIR, "gateways", id);
      if (existsSync(from)) copyPrivateTree(from, join(gatewaysDirOf(config, orgId), id));
    }
    log(
      `파일: 첨부 ${refs.attachments.length}개, 사진 ${refs.avatars.length}개, Gateway ${refs.gateways.length}개를 조직 폴더에 연결했습니다.`,
    );
    // 이전 서버에서도 열리지 않던 것이다. 멈추면 고칠 방법이 없어 올릴 수 없게 된다
    if (missing.length > 0)
      log(
        `주의: DB에 기록된 파일 ${missing.length}개가 없습니다. 이전 버전에서도 열 수 없던 파일입니다: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? " …" : ""}`,
      );
  };
}

/** 이은 뒤 모두 제자리에 있는지 본다. 원본에도 없던 것의 이름을 돌려준다 */
function moveAll(moves: Move[], free: FreeBytes | undefined): string[] {
  const missing: string[] = [];
  const toCopy: (Move & { size: number })[] = [];
  for (const move of moves) {
    if (existsSync(move.to)) continue;
    if (!existsSync(move.from)) {
      missing.push(move.sha);
      continue;
    }
    mkdirSync(dirname(move.to), { recursive: true });
    try {
      linkSync(move.from, move.to);
    } catch (err) {
      if (!NO_LINK.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
      toCopy.push({ ...move, size: statSync(move.from).size });
    }
  }
  if (toCopy[0]) {
    const needed = toCopy.reduce((sum, m) => sum + m.size, 0);
    assertSpace(dirname(toCopy[0].to), needed, "첨부를 복사할 디스크 공간이 부족합니다.", free);
    for (const move of toCopy) copyWhole(move);
  }
  return missing;
}

/** 이름이 곧 내용의 해시다 — 다르게 복사됐으면 제자리에 두지 않는다 */
function copyWhole({ from, to, sha }: Move): void {
  const tmp = `${to}.${randomUUID()}.tmp`;
  try {
    copyFileSync(from, tmp);
    if (createHash("sha256").update(readFileSync(tmp)).digest("hex") !== sha)
      throw new SqliteImportError(`복사한 파일의 내용이 원본과 다릅니다: ${from}`);
    renameSync(tmp, to);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}
