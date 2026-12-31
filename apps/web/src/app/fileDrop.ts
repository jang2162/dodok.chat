import { createContext, useContext, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { toast } from "@/ui/toast";

export const DROP_FOLDER = "폴더는 보낼 수 없습니다";
const DROP_FOLDER_TOAST_ID = "drop-folder";

/** 끝 신호를 주지 않고 끝난 끌기를 치운다. `dragover` 는 멈춰 있어도 가장 뜸한 Firefox 가 350ms 마다 준다 */
const STALE_MS = 1000;

type Receive = (files: File[]) => void;
/** 파일을 받는 칸 하나. `receive` 는 그 칸의 작성기가 떠 있는 동안만 있다 */
export type DropZone = { receive: Receive | undefined; blocked: boolean };

const zones = new Map<Element, DropZone>();
let current: Element | null = null;
const listeners = new Set<() => void>();

function setCurrent(el: Element | null): void {
  if (current === el) return;
  current = el;
  for (const notify of listeners) notify();
}

const subscribe = (notify: () => void) => {
  listeners.add(notify);
  return () => void listeners.delete(notify);
};

export const DropZoneContext = createContext<DropZone | null>(null);

/** 칸을 등록하고, 지금 그 위로 파일을 끌고 있는지 알려 준다 */
export function useDropZone(blocked: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const zone = useRef<DropZone>({ receive: undefined, blocked }).current;
  useLayoutEffect(() => {
    zone.blocked = blocked;
  }, [zone, blocked]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    zones.set(el, zone);
    return () => {
      zones.delete(el);
      if (current === el) setCurrent(null);
    };
  }, [zone]);
  const over = useSyncExternalStore(subscribe, () => current !== null && current === ref.current);
  return { ref, zone, over };
}

/** 작성기가 자기 칸에 놓인 파일을 받는다 */
export function useFileDropTarget(receive: Receive): void {
  const zone = useContext(DropZoneContext);
  const latest = useRef(receive);
  useLayoutEffect(() => {
    latest.current = receive;
  });
  useLayoutEffect(() => {
    if (!zone) return;
    zone.receive = (files) => latest.current(files);
    return () => {
      zone.receive = undefined;
    };
  }, [zone]);
}

export const draggingFiles = (e: { dataTransfer: DataTransfer | null }) =>
  e.dataTransfer?.types.includes("Files") ?? false;

/**
 * 놓은 것 가운데 파일만 — 폴더도 `files` 에 `type` 빈 항목으로 들어와 올리면 오류 칩이 된다. 폴더인지는 `items` 의
 * `webkitGetAsEntry()` 만 안다(drop 처리 안에서만 읽힌다). `items` 가 없는 환경이면 `files` 그대로
 */
function droppedFiles(dt: DataTransfer | null): { files: File[]; folders: number } {
  if (!dt) return { files: [], folders: 0 };
  const items = Array.from(dt.items ?? []).filter((item) => item.kind === "file");
  if (items.length === 0) return { files: Array.from(dt.files), folders: 0 };
  let folders = 0;
  const files: File[] = [];
  for (const item of items) {
    if (item.webkitGetAsEntry?.()?.isDirectory) folders++;
    else {
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  return { files, folders };
}

/**
 * 앱의 파일 끌어 놓기를 창 한 곳에서 다룬다. 칸(`useDropZone`) 위면 그 칸의 작성기가 받고, 나머지 자리는 브라우저가 파일을 열어
 * 앱을 떠나지 않게 막기만 한다. 글 끌기는 건드리지 않는다.
 * 켜진 칸은 `dragover` 의 대상으로만 정한다 — `dragenter`·`dragleave` 의 짝을 세면 요소가 사라질 때 어긋나 표시가 남는다.
 * 칸은 DOM 으로 찾는다. 칸 안에서 연 대화상자는 포털이라 React 이벤트로는 칸에 놓은 것처럼 올라온다
 */
export function useFileDrop(): void {
  useEffect(() => {
    let stale: ReturnType<typeof setTimeout> | undefined;
    // 앱 안의 사진을 끌어도 `Files` 가 든다. 메시지를 읽다 잘못 끈 사진이 첨부되지 않게 작성기 위에서만 받는다
    let fromPage = false;
    let entered: EventTarget | null = null;
    const root = document.documentElement;

    const end = () => {
      clearTimeout(stale);
      entered = null;
      delete root.dataset.fileDrag;
      setCurrent(null);
    };
    const zoneAt = (target: EventTarget | null): [Element, DropZone] | undefined => {
      if (!(target instanceof Element)) return undefined;
      if (fromPage && !target.closest('[data-slot="composer"]')) return undefined;
      const el = target.closest("[data-file-drop]");
      const zone = el ? zones.get(el) : undefined;
      return el && zone && (zone.blocked || zone.receive) ? [el, zone] : undefined;
    };

    const onDragStart = () => {
      fromPage = true;
    };
    const onDragEnd = () => {
      fromPage = false;
      end();
    };
    const onDragOver = (e: DragEvent) => {
      if (!draggingFiles(e)) return;
      e.preventDefault();
      clearTimeout(stale);
      stale = setTimeout(end, STALE_MS);
      root.dataset.fileDrag = "";
      const hit = zoneAt(e.target);
      if (e.dataTransfer) e.dataTransfer.dropEffect = hit && !hit[1].blocked ? "copy" : "none";
      setCurrent(hit?.[0] ?? null);
    };
    const onDrop = (e: DragEvent) => {
      const hit = draggingFiles(e) ? zoneAt(e.target) : undefined;
      if (draggingFiles(e)) e.preventDefault();
      onDragEnd();
      // macOS 의 WKWebView(데스크톱 앱)는 `dropEffect` 가 none 이어도 `drop` 을 준다
      if (!hit || hit[1].blocked) return;
      const { files, folders } = droppedFiles(e.dataTransfer);
      if (folders > 0) toast.info(DROP_FOLDER, { id: DROP_FOLDER_TOAST_ID });
      if (files.length > 0) hit[1].receive?.(files);
    };
    const onDragEnter = (e: DragEvent) => {
      entered = e.target;
    };
    // 창을 나간 것만 가린다. WebKit 은 안에서 옮길 때도 `relatedTarget` 이 null 이라, 새 요소의 `dragenter` 가 옛 요소의 `dragleave`
    // 보다 먼저 오는 것으로 가른다
    const onDragLeave = (e: DragEvent) => {
      if (!e.relatedTarget && (entered === null || e.target === entered)) end();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") end();
    };
    // 끌던 요소가 사라지면 `dragend` 가 오지 않는다. 끄는 동안에는 포인터 이벤트가 없으니 움직임이 오면 끝난 것이다
    const onPointerMove = () => {
      fromPage = false;
    };

    window.addEventListener("dragstart", onDragStart);
    window.addEventListener("dragend", onDragEnd);
    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("drop", onDrop);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointermove", onPointerMove);
    return () => {
      window.removeEventListener("dragstart", onDragStart);
      window.removeEventListener("dragend", onDragEnd);
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointermove", onPointerMove);
      end();
    };
  }, []);
}
