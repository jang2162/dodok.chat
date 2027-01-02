import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { v7 as uuidv7 } from "uuid";
import type { App } from "../../src/app";
import { testEnv } from "./env";

const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest();
const b64 = (data: Uint8Array | string) => Buffer.from(data).toString("base64url");

export type Passkey = { id: string; sign(challenge: string): object };

/** 그 사람의 패스키 하나를 등록한 것으로 적고, 진짜로 서명하는 기기를 돌려준다. 등록하는 길은 로그인 패키지의 시험이 본다 */
export async function passkeyOf(app: App, userId: string): Promise<Passkey> {
  const { hostname, origin } = new URL(testEnv.PUBLIC_URL!);
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x, y } = publicKey.export({ format: "jwk" });
  // COSE 의 EC2·ES256·P-256 키 — 좌표 둘만 바뀐다
  const cose = Buffer.concat([
    Buffer.from("a5010203262001215820", "hex"),
    Buffer.from(x!, "base64url"),
    Buffer.from("225820", "hex"),
    Buffer.from(y!, "base64url"),
  ]);
  const id = b64(randomBytes(32));
  await app.auth.old.pool.query(
    `INSERT INTO core.passkey (id, user_id, credential_id, public_key, counter, rp_id, name) VALUES ($1, $2, $3, $4, 0, $5, 'Mac')`,
    [uuidv7(), userId, id, cose, hostname],
  );
  let used = 0;
  return {
    id,
    sign(challenge) {
      const counter = Buffer.alloc(4);
      counter.writeUInt32BE(++used);
      // 0x05: 사람이 있고, 지문이나 PIN 으로 확인했다
      const authenticatorData = Buffer.concat([sha256(hostname), Buffer.from([0x05]), counter]);
      const client = JSON.stringify({ type: "webauthn.get", challenge, origin, crossOrigin: false });
      const signature = createSign("sha256")
        .update(authenticatorData)
        .update(sha256(client))
        .sign(privateKey);
      return {
        id,
        rawId: id,
        type: "public-key",
        clientExtensionResults: {},
        response: {
          clientDataJSON: b64(client),
          authenticatorData: b64(authenticatorData),
          signature: b64(signature),
          userHandle: b64(userId),
        },
      };
    },
  };
}
