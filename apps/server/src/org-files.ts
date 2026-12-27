import { join } from "node:path";
import type { ServerConfig } from "./config";

/**
 * 조직의 파일이 놓이는 자리 — `orgs/<조직 id>/` 아래. 파일과 객체의 자리는 여기서만 만든다. 조직끼리 같은 파일을 나누지 않으므로 정리도
 * 조직 안에서만 한다. `vapid.json`·`apns/`·`fcm/`·`backups/` 는 서버의 것이라 데이터 폴더에 그대로 있다
 */
export const orgDir = (base: string, orgId: string): string => join(base, "orgs", orgId);

type Dirs = Pick<ServerConfig, "DODOK_DATA_DIR" | "DODOK_ATTACHMENTS_DIR">;

export const attachmentsDirOf = (config: Dirs, orgId: string): string =>
  join(orgDir(config.DODOK_ATTACHMENTS_DIR ?? config.DODOK_DATA_DIR, orgId), "attachments");

/**
 * 문서의 원문과 정리한 결과 — 첨부와 같은 저장소의 **다른 폴더**다. 0.3.0 의 첨부 정리는 문서 표를 모르고, 자기 폴더에서 `attachments` 행이
 * 없는 파일을 지운다. 같은 폴더에 두면 0.3.0 으로 되돌린 순간 문서가 모두 사라진다
 */
export const documentsDirOf = (config: Dirs, orgId: string): string =>
  join(orgDir(config.DODOK_ATTACHMENTS_DIR ?? config.DODOK_DATA_DIR, orgId), "documents");

export const avatarsDirOf = (config: Dirs, orgId: string): string =>
  join(orgDir(config.DODOK_DATA_DIR, orgId), "avatars");

/** Gateway 마다 디바이스 아이덴티티와 토큰 — 이 아래 `<Gateway id>/` */
export const gatewaysDirOf = (config: Dirs, orgId: string): string =>
  join(orgDir(config.DODOK_DATA_DIR, orgId), "gateways");

/** S3 의 앞부분 — `/` 로 끝난다 */
export const attachmentsPrefixOf = (prefix: string, orgId: string): string =>
  `${prefix}orgs/${orgId}/attachments/`;

export const documentsPrefixOf = (prefix: string, orgId: string): string =>
  `${prefix}orgs/${orgId}/documents/`;
