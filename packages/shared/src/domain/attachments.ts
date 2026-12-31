import type { Attachment } from "./index";

// 첨부의 상한과 이름, 카드가 첨부를 가리키는 `artifact://`. `surfaces` 도 쓰므로 `domain` 의 값을 import 하지 않는다(순환)

/** 첨부 상한(스펙 3장 4). 웹·서버·플러그인이 같은 값을 읽는다 */
export const ATTACHMENT_LIMITS = {
  userImageMaxBytes: 5 * 1024 * 1024,
  /** 사람이 올리는 이미지가 아닌 파일 — 이미지는 모델에게 내용으로 가므로 userImageMaxBytes 로 따로 묶는다(파일함 스펙 4.2) */
  userFileMaxBytes: 20 * 1024 * 1024,
  agentFileMaxBytes: 20 * 1024 * 1024,
  perMessage: 10,
  imageMimes: ["image/png", "image/jpeg", "image/gif", "image/webp"],
} as const;

/** 그려도 되는 이미지 MIME 인가 — SVG 는 스크립트 면이라 아니다(스펙 결정 8). 대소문자를 맞춰 주지 않는다 */
export function isImageMime(mime: string): boolean {
  return (ATTACHMENT_LIMITS.imageMimes as readonly string[]).includes(mime);
}

/**
 * 양방향 제어(U+202A–202E 내장·덮어쓰기, U+2066–2069 격리, U+200E·200F·061C 방향 표시) — \p{Cc} 가 아니라 따로 적는다. 남기면
 * `invoice<U+202E>fdp.exe` 가 화면에 `invoiceexe.pdf` 로 보여 확장자를 속인다. ZWJ(U+200D) 같은 이음 문자는 이모지 열이 깨지므로 넣지 않는다
 */
const BIDI_CONTROLS_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/gu;

/**
 * 화면에 그릴 첨부 이름 — 양방향 제어 문자만 뺀다. 서버가 저장 때 다듬기 전에 들어온 옛 이름도 위장 없이 보이게 한다.
 * 비면 "file"(`sanitizeAttachmentName` 과 같은 값)
 */
export function displayAttachmentName(name: string): string {
  return name.replace(BIDI_CONTROLS_RE, "") || "file";
}

/**
 * 표시·`artifact://` 해석용 이름. 경로 구분자·제어 문자·양방향 제어 문자(`BIDI_CONTROLS_RE`)를 빼고 앞뒤 공백과 앞쪽 점을 걷는다.
 * 비면 "file", 최대 255자
 */
export function sanitizeAttachmentName(raw: string): string {
  const cleaned = Array.from(
    raw
      .replace(BIDI_CONTROLS_RE, "")
      .replace(/[\p{Cc}/\\]/gu, "")
      .trim()
      .replace(/^\.+/, "")
      .trim(),
  )
    .slice(0, 255)
    .join("");
  return cleaned || "file";
}

export type Resolved =
  | { kind: "attachment"; attachment: Attachment }
  | { kind: "https"; url: string }
  | { kind: "missing" }
  | { kind: "blocked" };

const PREFIX = "artifact://";

function decode(ref: string): string {
  try {
    return decodeURIComponent(ref);
  } catch {
    return ref;
  }
}

/** 뒤에 16진 두 자리가 없는 `%` 는 글자 그대로의 `%` 로 보고 디코드한다 — `50%%20할인.pdf` → `50% 할인.pdf` */
function lenientDecode(ref: string): string {
  return decode(ref.replace(/%(?![0-9a-f]{2})/gi, "%25"));
}

/** 저장 규칙으로 다듬으면 빈 이름(폴백 `file` 이 되는 것)인가 — 뒤에 글자 하나를 붙여 다듬어 그 글자만 남는지 본다 */
function sanitizesToBlank(name: string): boolean {
  return sanitizeAttachmentName(`${name}Z`) === "Z";
}

/**
 * 카드의 URL 한 개를 **그 메시지의** 첨부로 푼다(첨부 스펙 6.3). 웹이 그릴 때와 서버가 A2UI 카드를 받을 때 함께 쓴다: 이름으로 먼저, 없으면 id 가 같은 첨부.
 * 이름 후보는 우선순위대로 하나씩 첨부 전체에 맞춘다(첨부 순서가 아니다): ref 그대로 → 디코드 →
 * 관대한 디코드 → 각각을 저장 규칙(`sanitizeAttachmentName`)으로 다듬은 것. 후보와 첨부 이름은 NFC 로 맞춰 견준다. 플러그인이 공백류를 인코딩해 보내고
 * 서버는 제어 문자를 뺀 이름으로 저장하기 때문이다(a3-c1 리뷰 2절). 다듬어 빈 후보는 건너뛴다 — 폴백 `file` 로
 * 풀면 이름 정보가 없는 ref(`artifact://%09`)가 그 이름의 첨부를 짚는다(a3-c2 리뷰 3절).
 * 접두사로만 가른다 — 대문자·앞 공백·가운데 품은 값·`artifact:/` 는 blocked
 */
export function resolveRef(url: string, attachments: readonly Attachment[]): Resolved {
  if (url.startsWith("https://")) return { kind: "https", url };
  if (!url.startsWith(PREFIX)) return { kind: "blocked" };
  const ref = url.slice(PREFIX.length);
  if (!ref) return { kind: "missing" };
  // 서버는 이름을 NFC 로 맞춘 뒤 다듬어 저장한다(옛 행은 백필) — 같은 순서로 맞추고, 첨부 쪽도 NFC 로 견준다
  const decoded = [ref, decode(ref), lenientDecode(ref)].map((d) => d.normalize("NFC"));
  const sanitized = decoded.filter((d) => !sanitizesToBlank(d)).map(sanitizeAttachmentName);
  for (const name of new Set([...decoded, ...sanitized])) {
    const found = attachments.find((a) => a.name.normalize("NFC") === name);
    if (found) return { kind: "attachment", attachment: found };
  }
  const byId = attachments.find((a) => a.id === ref.toLowerCase());
  return byId ? { kind: "attachment", attachment: byId } : { kind: "missing" };
}
