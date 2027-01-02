import { type Auth as Logins, createAuth as createLogins } from "@sillplate/auth";
import { saveAccount, saveOldPassword } from "../accounts/create";
import type { ServerConfig } from "../config";
import type { Db } from "../db/client";
import { parseTrustProxy } from "../http/client-address";
import type { Logger } from "../logger";
import { withoutValues } from "../safe-error";
import { createOldSessions, OLD_COOKIE, type OldSessions } from "./old-session";
import { membershipOf } from "./roles";

export type Auth = Logins & {
  readonly old: OldSessions;
  /** 로그인하는 이름 — 한글 핸들인 사람은 핸들과 다르다 */
  usernameOf(userId: string): Promise<string>;
  /** 그 가운데 2단계 인증을 켠 사람. 비밀번호만으로도 들어오는 패스키는 켠 것이 아니다 */
  withSecondFactor(userIds: readonly string[]): Promise<Set<string>>;
};

/** 비밀번호가 맞은 비활성 멤버 — 로그인 화면이 이 문구를 그대로 보인다 */
export const DEACTIVATED_LOGIN = "비활성화된 계정입니다. 관리자에게 문의하세요.";

/**
 * 사람의 로그인. 서버와 명령(`admin …`)이 같은 것을 쓴다. 계정과 세션은 core 의 표에 있고, 누가 멤버인지와 역할은 이 앱의
 * `memberships` 만 정한다 — core 에도 역할 칸이 있지만 읽지 않는다.
 *
 * `previous` 는 0.21 에서 올린 서버와, 그 버전으로 되돌릴 서버를 위한 것이다. 둘 다 그만두는 버전에서 지운다.
 */
export function createAuth(deps: {
  db: Db;
  config: Pick<
    ServerConfig,
    "PUBLIC_URL" | "DEPLOYMENT_MODE" | "AUTH_SECRET" | "TRUST_PROXY" | "SECRET_ENCRYPTION_KEYS"
  >;
  logger: Pick<Logger, "info" | "warn">;
  /** 그 세션으로 연 소켓을 닫는다. 이 프로세스가 끊은 것만 온다 — 나머지는 socket.ts 가 1분마다 묻는다 */
  onSessionsEnded?: (sessionIds: readonly string[]) => void;
}): Auth {
  const { db, config, logger } = deps;
  const { pool } = db.pg;
  const proxies = parseTrustProxy(config.TRUST_PROXY);
  const old = createOldSessions(pool, config.AUTH_SECRET);
  const ended = (ids: string[]) => deps.onSessionsEnded?.(ids);
  const logins: Logins = createLogins({
    pool,
    config: {
      PUBLIC_URL: config.PUBLIC_URL,
      DEPLOYMENT_MODE: config.DEPLOYMENT_MODE,
      AUTH_SECRET: config.AUTH_SECRET,
      // 「믿지 않음」(`false`)은 이 앱만 아는 값이다
      ...(proxies.kind === "list" ? { TRUST_PROXY: proxies.entries.join(",") } : {}),
    },
    service: { name: "dodok", command: "docker compose exec app dodok-server" },
    secondFactor: { encryptionKeys: config.SECRET_ENCRYPTION_KEYS },
    // 데스크톱 앱의 웹뷰는 패스키를 쓸 수 없다 — 브라우저에서 확인하고 앱으로 돌아온다
    appSignIn: true,
    previous: {
      savePassword: (client, { userId, hash }) => saveOldPassword(client, userId, hash),
      sessions: {
        find: async (request) => (await old.byCookie(request))?.userId ?? null,
        revoke: async (request) => {
          const session = await old.byCookie(request);
          if (session) ended(await old.end(session.id));
          return [`${OLD_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`];
        },
        revokeAll: async (client, userId) => ended(await old.endAll(client, userId)),
      },
    },
    blockSignIn: async ({ id }) => {
      const membership = await db.section(() => membershipOf(db, db.orgId, id));
      if (!membership) return { userMessage: "이 워크스페이스의 멤버가 아닙니다." };
      return membership.deactivatedAt === null ? null : { userMessage: DEACTIVATED_LOGIN };
    },
    saveAccount: (client, account) => saveAccount(client, account),
    onSessionsEnded: ended,
    onEvent: async ({ action, outcome, user, method, throughBrowser }) => {
      logger.info(
        {
          action,
          outcome,
          ...(user ? { userId: user.id } : {}),
          ...(method ? { method } : {}),
          ...(throughBrowser ? { throughBrowser } : {}),
        },
        "login event",
      );
      // 본인이 바꿨으면 관리자가 앞서 낸 재설정 링크로 다시 바꾸지 못하게 한다
      if (action === "auth.password_changed" && user)
        await logins.revokeRecoveryLink(user.id).catch((err: unknown) => {
          // 던진 것의 문구는 경고로 로그에 남는다
          throw err instanceof Error ? withoutValues(err) : err;
        });
    },
    onWarning: (message) => void logger.warn(message),
  });
  return {
    ...logins,
    old,
    async usernameOf(userId) {
      const { rows } = await pool.query<{ username: string }>(
        'SELECT username FROM core."user" WHERE id = $1',
        [userId],
      );
      if (!rows[0]) throw new Error("로그인할 계정이 없는 멤버입니다");
      return rows[0].username;
    },
    async withSecondFactor(userIds) {
      const { rows } = await pool.query<{ id: string }>(
        'SELECT id FROM core."user" WHERE id = ANY($1) AND second_factor',
        [userIds],
      );
      return new Set(rows.map((r) => r.id));
    },
  };
}
