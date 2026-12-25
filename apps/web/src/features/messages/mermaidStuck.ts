/**
 * 멈춤 표시 — 짧은 원문도 탭을 멈출 수 있고(`space:300000` 하나로 분 단위), 같은 스레드라 도는 중에는 끊지 못한다.
 * 그래서 그리기 직전에 「살아 있던 시각」을 적고 1초마다 고쳐 적다가 끝나면 지운다. 화면이 멈추면 고쳐 적지 못해 낡는다:
 * 낡은 표시의 원문은 이 기기에서 저절로 그리지 않는다. 아직 낡지 않은 표시는 다른 탭이 그리는 중인 것이다.
 *
 * 원문은 대화 내용이라 적지 않는다(해시와 길이만). 열쇠를 원문마다 따로 두는 것은 탭끼리 읽고-고쳐-쓰기가 엇갈려
 * 남의 표시를 지우거나 되살리지 않게 하려는 것이다. 값은 `<시각>:<적은 쪽>` — 적은 쪽이 다르면 건드리지 않는다
 */
const ALL_VERSIONS = "dodok.mermaidStuck.";
const MERMAID_VERSION = "11.17.2"; // package.json 의 핀과 같아야 한다(시험이 본다). 판이 다르면 나아졌을 수 있어 버린다
const PREFIX = `${ALL_VERSIONS}${MERMAID_VERSION}.`;
const MAX_STUCK = 50;

export const BEAT_MS = 1_000;
/** 화면(이벤트 루프)이 이보다 오래 막히면 멈춘 것이다. 화면이 산 채 오래 걸린 것(느린 망)은 멈춤이 아니다 */
export const FROZEN_MS = 10_000;
/** 이보다 새 표시는 그리는 중이다. 멈춤 기준보다 길어야 잠깐 막힌 탭을 멈춘 것으로 보지 않는다 */
export const LIVE_MS = 15_000;

/** 해시(FNV-1a 32비트)와 길이. 겹치면 멀쩡한 그림 하나에 「다이어그램 표시」가 붙을 뿐이다 */
export function stuckKey(source: string): string {
  let hash = 2166136261;
  for (let i = 0; i < source.length; i++) hash = Math.imul(hash ^ source.charCodeAt(i), 16777619);
  return `${PREFIX}${(hash >>> 0).toString(36)}:${source.length}`;
}

/** 저장소를 못 쓰면 표시 없이 그린다 */
function attempt<T>(use: () => T): T | undefined {
  try {
    return use();
  } catch {
    return undefined;
  }
}
export const readStuck = (key: string) => attempt(() => localStorage.getItem(key)) ?? undefined;
/** 깨진 값은 NaN — 없는 것으로 본다 */
const timeOf = (value: string | undefined) => Number.parseInt(value ?? "", 10);
/** 낡기까지 남은 시간. 미래의 시각(시계를 되돌렸다)도 낡은 것이다 — 아니면 끝없이 기다린다 */
const liveFor = (value: string | undefined) => {
  const age = Date.now() - timeOf(value);
  return Math.abs(age) < LIVE_MS ? LIVE_MS - age : 0;
};

/** `pardoned` 는 사람이 「다이어그램 표시」로 넘긴 값 — 그 뒤에 새로 적힌 표시는 넘기지 않는다 */
export function stuckState(key: string, pardoned?: string): "clear" | "drawing" | "stuck" {
  const value = readStuck(key);
  if (Number.isNaN(timeOf(value))) return "clear";
  if (liveFor(value) > 0) return "drawing";
  return value === pardoned ? "clear" : "stuck";
}

/**
 * 다른 탭이 그 표시를 바꾸거나 표시가 낡을 때까지. 알림만 믿지 않고 1초마다 다시 보게 한다 —
 * Firefox 에서 탭 둘을 잇달아 열면 드물게(40번에 1번) 지운 것을 모르고 낡을 때까지 15초를 기다렸다
 */
export function stuckChange(key: string): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      window.removeEventListener("storage", onStorage);
      resolve();
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === key || e.key === null) done();
    };
    const timer = setTimeout(done, Math.min(BEAT_MS, liveFor(readStuck(key))));
    window.addEventListener("storage", onStorage);
  });
}

/** 판이 다른 열쇠와 50개를 넘은 오래된 열쇠를 치운다 */
function prune() {
  const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? "");
  const ours = keys.filter((k) => k.startsWith(PREFIX));
  ours.sort((a, b) => (timeOf(readStuck(b)) || 0) - (timeOf(readStuck(a)) || 0));
  for (const k of [
    ...keys.filter((k) => k.startsWith(ALL_VERSIONS) && !k.startsWith(PREFIX)),
    ...ours.slice(MAX_STUCK),
  ])
    localStorage.removeItem(k);
}

/** 떠난 화면은 적지 않는다 — 떠난 뒤에 시작된 다음 그림의 표시는 지울 기회가 없다 */
let away = false;
window.addEventListener("pagehide", () => (away = true));
window.addEventListener("pageshow", () => (away = false));

/** 그리는 동안 표시를 적는다. `frozen` 은 지금까지 화면이 멈췄던 적이 있는지 */
export function watchDrawing(key: string): { frozen: () => boolean; end: () => void } {
  const me = Math.random().toString(36).slice(2);
  let last = performance.now();
  // 문서의 값이 아니라 마지막으로 본 값을 쓴다 — 막힌 동안 탭을 옮기면 풀린 뒤에야 바뀌고, 얼었다 깨면 타이머가 먼저 돌 수 있다
  let visible = document.visibilityState === "visible";
  let frozen = false;

  const measure = () => {
    const now = performance.now();
    if (visible && now - last > FROZEN_MS) frozen = true;
    last = now;
    visible = document.visibilityState === "visible";
  };
  const mine = () => readStuck(key)?.endsWith(`:${me}`);
  const write = () => {
    if (!away) attempt(() => localStorage.setItem(key, `${Date.now()}:${me}`));
  };
  const beat = () => {
    measure();
    // 함께 시작한 탭이 먼저 끝나 지웠으면 다시 적는다. 멈췄던 표시는 막히기 전 시각 그대로 낡게 둔다
    if (!frozen && (mine() || readStuck(key) === undefined)) write();
  };
  const erase = () => {
    measure();
    if (!frozen && mine()) attempt(() => localStorage.removeItem(key));
  };
  const back = () => {
    last = performance.now();
    beat();
  };

  write();
  attempt(prune);
  const timer = setInterval(beat, BEAT_MS);
  document.addEventListener("visibilitychange", beat);
  window.addEventListener("pagehide", erase);
  window.addEventListener("pageshow", back);
  return {
    frozen: () => {
      measure();
      return frozen;
    },
    end: () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", beat);
      window.removeEventListener("pagehide", erase);
      window.removeEventListener("pageshow", back);
      erase();
    },
  };
}
