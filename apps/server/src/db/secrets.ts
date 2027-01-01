import { createSecretBox, parseKeyring, type SecretBox } from "@sillplate/config";

/**
 * 원문이 있어야 쓸 수 있어 해시로 둘 수 없는 비밀값을 암호문으로 저장한다 — Gateway 공유 토큰, 봇의 MCP 헤더·환경 변수, 문서의 공개 주소. 열의 형
 * (schema.ts 의 `secret`·`botDefinition`)이 저장할 때 잠그고 읽을 때 푼다. 그래서 쓰는 쪽이 잠그는 것을 빠뜨릴 수 없다.
 * 푼 값을 싣는 자리(API 응답·로그·사건·wire)는 지금까지처럼 따로 막는다
 */
export type SecretField = "gateways.token" | "agents.runner_bot" | "document_links.token" | KeyFileField;
/** 키 파일(key-files.ts)의 자리. 잠글 때 함께 묶여, 다른 자리로 옮긴 것은 풀리지 않는다 */
export type KeyFileField = "vapid.json" | `gateways/${string}/${string}`;

let box: SecretBox | undefined;

/** `SECRET_ENCRYPTION_KEYS`. 한 프로세스는 키 묶음 하나만 쓴다 — 자료를 열기 전에 부른다 */
export function useSecretKeys(keys: string): void {
  box = createSecretBox(parseKeyring(keys));
}

function current(): SecretBox {
  if (!box) throw new Error("비밀값의 키가 없습니다. useSecretKeys를 먼저 호출하세요");
  return box;
}

export const seal = (plain: string, field: SecretField): string => current().encrypt(plain, field);

/**
 * 풀지 못하면(키를 잃었거나 바꿨다) 빈 글자다. 던지면 목록 하나를 못 읽어 서버가 뜨지 않고, 그러면 값을 다시 넣을 화면도 열 수 없다. 몇 개를
 * 못 푸는지는 부팅 때 알린다(renewSecrets)
 */
export function unseal(stored: string, field: SecretField): string {
  return open(stored, field) ?? "";
}

/** 풀지 못하면 undefined — 없는 것과 못 푼 것을 가려야 하는 자리가 쓴다 */
export function open(stored: string, field: SecretField): string | undefined {
  try {
    return current().decrypt(stored, field);
  } catch {
    return undefined;
  }
}

export type SealState = "current" | "old-key" | "lost";
export function sealState(stored: string, field: SecretField): SealState {
  try {
    current().decrypt(stored, field);
    return current().needsRotation(stored) ? "old-key" : "current";
  } catch {
    return "lost";
  }
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** 봇 정의에서 비밀값(MCP 서버의 헤더와 환경 변수)만 바꾼다. 나머지는 그대로다 */
export function mapBotSecrets<T>(bot: T, change: (value: string) => string): T {
  if (!isObject(bot) || !isObject(bot.mcpServers)) return bot;
  const map = (values: Json): Json =>
    Object.fromEntries(Object.entries(values).map(([k, v]) => [k, typeof v === "string" ? change(v) : v]));
  const servers = Object.entries(bot.mcpServers).map(([name, server]) => [
    name,
    isObject(server)
      ? {
          ...server,
          ...(isObject(server.env) ? { env: map(server.env) } : {}),
          ...(isObject(server.headers) ? { headers: map(server.headers) } : {}),
        }
      : server,
  ]);
  return { ...bot, mcpServers: Object.fromEntries(servers) } as T;
}
