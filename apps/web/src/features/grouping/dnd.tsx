import {
  type Active,
  type Announcements,
  closestCenter,
  type CollisionDetection,
  DndContext,
  type DragEndEvent,
  DragOverlay,
  type DragStartEvent,
  KeyboardSensor,
  MeasuringStrategy,
  type Modifier,
  MouseSensor,
  TouchSensor,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS, getEventCoordinates } from "@dnd-kit/utilities";
import {
  createContext,
  type ReactNode,
  type SyntheticEvent,
  useCallback,
  useContext,
  useRef,
  useState,
} from "react";

// 이름 붙인 묶음(사이드바 개인 섹션·세션 그룹)의 끌어다 놓기 — 마우스(조금 움직여야 시작 — 링크 누르기와 갈린다)·터치(길게 눌러)·
// 키보드(줄의 링크·묶음 머리에서 스페이스로 들고, 화살표로 옮기고, 스페이스·엔터로 놓고, Esc 로 취소). 놓은 자리를 배치로 옮기는 것은
// 화면마다 다르다(`onDrop`). 끌기 중에 온 다른 탭의 배치는 놓은 뒤 그리고, 놓은 자리는 그 배치 위에서 다시 계산한다(끌던 항목이 손에서
// 사라지지 않게)

/**
 * 끌 수 있는 것·놓을 자리. container·sectionId 가 null 이면 묶지 않은 줄들의 자리(사이드바의 기본 절, 세션의 「기타」). `rising` 은 끄는
 * 동안에만 생기는 자리
 */
export type DndData =
  | { kind: "item"; id: string; label: string; container: string | null }
  | { kind: "section"; id: string; label: string }
  | { kind: "zone"; sectionId: string | null; label: string; rising?: boolean };

const itemKey = (id: string) => `item:${id}`;
const sectionKey = (id: string) => `section:${id}`;
const zoneKey = (sectionId: string | null) => `zone:${sectionId ?? "base"}`;

/** 같은 정렬 목록 안에서 아래로 옮겼는가 — @dnd-kit/sortable 이 data 에 싣는 목록 id·자리로 본다 */
function movedDown(active: { data: { current?: unknown } }, over: { data: { current?: unknown } }): boolean {
  type Sortable = { sortable?: { containerId: unknown; index: number } };
  const a = (active.data.current as Sortable | undefined)?.sortable;
  const o = (over.data.current as Sortable | undefined)?.sortable;
  return !!a && !!o && a.containerId === o.containerId && a.index < o.index;
}

const ActiveKindContext = createContext<DndData["kind"] | null>(null);

const nameOf = (data: unknown) => (data as DndData | undefined)?.label ?? "";

/** 스크린 리더 안내(라이브 영역) */
const announcements: Announcements = {
  onDragStart: ({ active }) =>
    `${nameOf(active.data.current)} 선택함. 화살표로 이동하고 스페이스로 놓으세요. 취소하려면 Esc를 누르세요.`,
  // 들자마자 제자리 위에 있다는 알림은 하지 않는다 — 「들기」 안내를 덮지 않게
  onDragOver: ({ active, over }) =>
    over?.id === active.id
      ? undefined
      : over
        ? `${nameOf(active.data.current)} → ${nameOf(over.data.current)}`
        : `${nameOf(active.data.current)}, 놓을 수 없는 위치`,
  onDragEnd: ({ active, over }) =>
    over
      ? `${nameOf(active.data.current)} 이동함: ${nameOf(over.data.current)}`
      : `${nameOf(active.data.current)} 변경 없음`,
  onDragCancel: ({ active }) => `${nameOf(active.data.current)} 이동 취소`,
};
const screenReaderInstructions = {
  draggable: "스페이스로 선택하고 화살표로 이동한 뒤 스페이스로 놓으세요. 취소하려면 Esc를 누르세요.",
};

const REMEASURE = { droppable: { strategy: MeasuringStrategy.Always } };

/** 들 때의 손(세로) — `y` 는 화면에서, `inRow` 는 든 줄의 위 끝에서. 들기 전 자리에서 잰다. 키보드로 들었으면 없다 */
type Grip = { y: number; inRow: number };
function gripOf(event: Event): Grip | undefined {
  const hand = getEventCoordinates(event);
  const row = event.target instanceof Element ? event.target.closest("[data-dnd-node]") : null;
  return hand && row ? { y: hand.y, inRow: hand.y - row.getBoundingClientRect().top } : undefined;
}

/** 손이 이만큼 움직이면 들린다(px) — 마우스는 이만큼 가야, 터치는 누르고 있는 동안 이만큼까지 */
const LIFT_PX = 6;
/** 손이 세로로 이만큼 움직이기 전에는 들었다 바로 놓은 것으로 본다(px) — 크게 잡으면 손 밑에 생긴 자리로 조금 옮겨 놓는 첫 고정이 안 된다 */
const STILL_PX = 4;

/**
 * 든 줄이 손보다 얼마나 아래로 밀렸는가(위로는 음수). 들 때 `rising` 자리가 생겨 줄이 밀리면 dnd-kit 은 그만큼 스크롤해 줄을 손 밑에
 * 붙잡는데, 스크롤할 것이 없는 짧은 목록에서는 줄과 이름표가 손보다 아래에 남는다. `top` 은 끌기 전 손 자리로 되돌린 이름표의 위 끝.
 * 묶음을 들 때는 생기는 자리가 없고, 키보드로 들면 손이 없다
 */
function pushedBy(active: Active | null, grip: Grip | undefined, top: number): number {
  if (!grip || (active?.data.current as DndData | undefined)?.kind !== "item") return 0;
  const pushed = top - (grip.y - grip.inRow);
  return Math.abs(pushed) > 1 ? pushed : 0;
}

/**
 * 놓을 자리 — 든 줄의 가운데에서 가장 가까운 것. 줄이 밀렸으면 밀린 만큼 되돌려 손 밑에 있는 것으로 보고 고른다. 다만 손이 들리자마자의
 * 자리에 있으면 밀린 줄 그대로 고른다 — 손 밑에는 이미 다른 줄이 와 있어, 되돌리면 들었다 바로 놓아도 순서가 바뀐다. 그때도 `rising` 자리만은
 * 손이 그 위에 있으면 고른다(맨 윗줄의 첫 고정). 맨 윗줄을 들면 그 자리가 손 밑에 생기므로, 손이 움직인 뒤에만
 */
const closestToHand =
  (grip: () => Grip | undefined): CollisionDetection =>
  (args) => {
    const { active, pointerCoordinates: hand, collisionRect, droppableContainers, droppableRects } = args;
    const hits = closestCenter(args);
    const before = grip();
    if (!hand || !before) return hits;
    const moved = hand.y - before.y;
    const pushed = pushedBy(active, before, collisionRect.top - moved);
    if (pushed === 0 || Math.abs(moved) <= STILL_PX) return hits;
    const rising = droppableContainers.find(
      (c) => (c.data.current as { rising?: boolean } | undefined)?.rising,
    )?.id;
    const rect = rising === undefined ? undefined : droppableRects.get(rising);
    if (rect && hand.y >= rect.top && hand.y <= rect.bottom) return hits.filter((h) => h.id === rising);
    if (Math.abs(moved) <= LIFT_PX + STILL_PX) return hits;
    return closestCenter({
      ...args,
      collisionRect: {
        ...collisionRect,
        top: collisionRect.top - pushed,
        bottom: collisionRect.bottom - pushed,
      },
    });
  };

/** 이름표도 밀린 만큼 되돌린다 — 손 밑에 보이는 자리와 놓이는 자리가 같게 */
const overlayToHand =
  (grip: () => Grip | undefined): Modifier =>
  ({ active, overlayNodeRect, transform }) =>
    overlayNodeRect
      ? { ...transform, y: transform.y - pushedBy(active, grip(), overlayNodeRect.top) }
      : transform;

/** 끌기를 끝낸 바로 뒤의 클릭 하나를 먹는다 — 마우스를 놓은 자리가 링크면 그리로 가 버리지 않게 */
function swallowNextClick() {
  const stop = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };
  window.addEventListener("click", stop, { capture: true, once: true });
  setTimeout(() => window.removeEventListener("click", stop, { capture: true }), 0);
}

/** 한 판 위에서 묶음 사이로 옮긴다 — 묶음들과 묶지 않은 줄들을 함께 감싼다 */
export function GroupDndProvider({
  hold,
  onDrop,
  onActiveChange,
  remeasure = false,
  children,
}: {
  /** 끌기 중에 다른 탭의 배치를 미룬다 — 돌려준 함수로 푼다 */
  hold: () => () => void;
  /** 놓았다. after 는 같은 목록에서 아래로 옮겼는가(그 줄 뒤에 놓는다) */
  onDrop: (active: DndData, over: DndData, after: boolean) => void;
  onActiveChange?: (kind: DndData["kind"] | null) => void;
  /** 끌기 중에 놓을 자리가 새로 생겨 줄이 밀리는 화면 — 자리를 계속 다시 잰다 */
  remeasure?: boolean;
  children: ReactNode;
}) {
  const [activeData, setActiveData] = useState<DndData | null>(null);
  const release = useRef<(() => void) | undefined>(undefined);
  const grip = useRef<Grip | undefined>(undefined);
  const [toHand] = useState(() => ({
    collision: closestToHand(() => grip.current),
    overlay: [overlayToHand(() => grip.current)],
  }));
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: LIFT_PX } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 300, tolerance: LIFT_PX } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
      // 엔터는 링크 열기·접기로 남긴다 — 들기는 스페이스만
      keyboardCodes: { start: ["Space"], cancel: ["Escape"], end: ["Space", "Enter"] },
    }),
  );
  const finish = useCallback(() => {
    release.current?.();
    release.current = undefined;
    setActiveData(null);
    onActiveChange?.(null);
  }, [onActiveChange]);
  const onDragStart = useCallback(
    ({ active, activatorEvent }: DragStartEvent) => {
      grip.current = gripOf(activatorEvent);
      release.current?.();
      release.current = hold();
      const data = (active.data.current as DndData | undefined) ?? null;
      setActiveData(data);
      onActiveChange?.(data?.kind ?? null);
    },
    [hold, onActiveChange],
  );
  const onDragEnd = useCallback(
    ({ active, over, activatorEvent }: DragEndEvent) => {
      // 미뤄 둔 다른 탭의 배치를 먼저 그리고, 놓은 자리는 그 위에서 계산한다
      finish();
      if (!(activatorEvent instanceof KeyboardEvent)) swallowNextClick();
      const a = active.data.current as DndData | undefined;
      const o = over?.data.current as DndData | undefined;
      if (a && o && over) onDrop(a, o, movedDown(active, over));
    },
    [finish, onDrop],
  );
  return (
    <ActiveKindContext.Provider value={activeData?.kind ?? null}>
      <DndContext
        sensors={sensors}
        collisionDetection={remeasure ? toHand.collision : closestCenter}
        {...(remeasure ? { measuring: REMEASURE } : {})}
        accessibility={{ announcements, screenReaderInstructions }}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        onDragCancel={finish}
      >
        {children}
        {/* 손을 따라가는 이름표 — 끌던 줄은 제자리에 흐리게 남는다(목록 밖으로 나가도 손에서 사라지지 않게) */}
        <DragOverlay dropAnimation={null} {...(remeasure ? { modifiers: toHand.overlay } : {})}>
          {activeData ? (
            <div
              data-dnd-overlay
              className="truncate rounded-ui border bg-ui-sunken px-2 py-1.5 text-sm font-medium text-ui-fg shadow-md"
            >
              {activeData.label}
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>
    </ActiveKindContext.Provider>
  );
}

/** 묶지 않은 줄들은 순서를 사람이 정하지 않는다 — 다른 줄이 비켜서지 않는다 */
const noShift = () => null;

/** 한 목록의 줄들 — 묶음 안은 순서가 바뀌고, 묶지 않은 줄들(sectionId null)은 놓으면 묶음에서 빠질 뿐이다 */
export function ItemsContext({
  ids,
  sectionId,
  children,
}: {
  ids: string[];
  sectionId: string | null;
  children: ReactNode;
}) {
  return (
    <SortableContext
      items={ids.map(itemKey)}
      strategy={sectionId === null ? noShift : verticalListSortingStrategy}
    >
      {children}
    </SortableContext>
  );
}

export function SectionsContext({ ids, children }: { ids: string[]; children: ReactNode }) {
  return (
    <SortableContext items={ids.map(sectionKey)} strategy={verticalListSortingStrategy}>
      {children}
    </SortableContext>
  );
}

const transformStyle = (transform: Parameters<typeof CSS.Translate.toString>[0], transition?: string) => ({
  transform: CSS.Translate.toString(transform),
  transition,
});

/**
 * 손잡이 자신과 그 안에서 난 이벤트만 듣는다 — 포털(메뉴·이름 대화상자)의 이벤트도 React 트리를 따라 손잡이로 올라와, 대화상자에서 글자를
 * 긁거나 메뉴 항목을 누른 채 움직이면 줄·묶음이 끌린다
 */
const ownEventsOnly = (listeners: ReturnType<typeof useSortable>["listeners"]) =>
  Object.fromEntries(
    Object.entries(listeners ?? {}).map(([name, listen]) => [
      name,
      (e: SyntheticEvent) => {
        if (e.currentTarget.contains(e.target as Node)) listen(e);
      },
    ]),
  );

/**
 * 한 줄의 끌기 — 줄 전체를 마우스·터치로 끌고, 키보드는 줄의 링크에서 스페이스. `rowRef` 를 줄 틀에 단다(링크를 그 안에서
 * 찾아 키보드 손잡이로 삼는다)
 */
export function useItemDnd(itemId: string, label: string, container: string | null) {
  const activeKind = useContext(ActiveKindContext);
  const data: DndData = { kind: "item", id: itemId, label, container };
  const sortable = useSortable({
    id: itemKey(itemId),
    data,
    disabled: { draggable: false, droppable: activeKind !== null && activeKind !== "item" },
  });
  const { setNodeRef, setActivatorNodeRef } = sortable;
  const describedBy = sortable.attributes["aria-describedby"];
  const rowRef = useCallback(
    (el: HTMLElement | null) => {
      setNodeRef(el);
      const link = el?.querySelector<HTMLElement>("a") ?? null;
      setActivatorNodeRef(link);
      // 링크는 줄 컴포넌트 안이라 속성을 직접 단다 — 「끌 수 있음」 안내
      link?.setAttribute("aria-describedby", describedBy);
      link?.setAttribute("aria-roledescription", "끌 수 있는 항목");
    },
    [setNodeRef, setActivatorNodeRef, describedBy],
  );
  return {
    rowRef,
    rowProps: {
      ...ownEventsOnly(sortable.listeners),
      "data-dnd-node": "",
      "data-dragging": sortable.isDragging || undefined,
      "data-over": (sortable.isOver && !sortable.isDragging) || undefined,
      style: transformStyle(sortable.transform, sortable.transition),
    },
  };
}

/** 묶음 하나의 끌기 — 묶음 전체가 움직이고 머리가 손잡이다. 머리는 항목을 놓는 자리이기도 하다(맨 아래로 넣기). noun 은 안내의 이름 */
export function useSectionDnd(sectionId: string, name: string, noun = "섹션") {
  const activeKind = useContext(ActiveKindContext);
  const sortable = useSortable({
    id: sectionKey(sectionId),
    data: { kind: "section", id: sectionId, label: name } satisfies DndData,
    disabled: { draggable: false, droppable: activeKind !== "section" },
  });
  const zone = useDroppable({
    id: zoneKey(sectionId),
    data: { kind: "zone", sectionId, label: name } satisfies DndData,
    disabled: activeKind !== "item",
  });
  return {
    blockRef: sortable.setNodeRef,
    blockProps: {
      "data-dnd-node": "",
      "data-dragging": sortable.isDragging || undefined,
      style: transformStyle(sortable.transform, sortable.transition),
    },
    headerRef: zone.setNodeRef,
    headerProps: {
      ...ownEventsOnly(sortable.listeners),
      "data-dnd-node": "",
      "data-over": zone.isOver || undefined,
    },
    handleRef: sortable.setActivatorNodeRef,
    handleProps: {
      "aria-describedby": sortable.attributes["aria-describedby"],
      "aria-roledescription": `끌 수 있는 ${noun}`,
    },
  };
}

/** 묶음이 아닌 놓을 자리(사이드바의 기본 절 머리) — sectionId 를 주지 않으면 놓은 것을 묶음에서 뺀다 */
export function useBaseZone(label: string, sectionId: string | null = null, rising = false) {
  const activeKind = useContext(ActiveKindContext);
  const zone = useDroppable({
    id: `${zoneKey(sectionId)}:${label}`,
    data: { kind: "zone", sectionId, label, rising } satisfies DndData,
    disabled: activeKind !== "item",
  });
  return { ref: zone.setNodeRef, props: { "data-dnd-node": "", "data-over": zone.isOver || undefined } };
}
