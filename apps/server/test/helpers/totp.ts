import { createHmac } from "node:crypto";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/**
 * 인증 앱이 보이는 여섯 자리(RFC 6238, SHA-1, 30초). 서버는 앞뒤 한 칸까지 받고 같은 코드를 두 번 받지 않으므로, 한 시험에서 두 번
 * 쓰면 처음에는 지금 것(`0`), 다음에는 다음 것(`1`)을 낸다.
 * 앞 칸은 내지 않는다 — 보내는 사이 30초가 바뀌면 두 칸 앞 것이 되어 거절된다.
 */
export function totpCode(secret: string, step: 0 | 1): string {
  const bits = [...secret].map((c) => ALPHABET.indexOf(c).toString(2).padStart(5, "0")).join("");
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => Number.parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + step));
  const mac = createHmac("sha1", key).update(counter).digest();
  const at = mac[19]! & 15;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
