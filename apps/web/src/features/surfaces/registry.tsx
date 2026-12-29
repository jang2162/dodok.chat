import type { DataModel, SurfaceComponent, SurfaceComponentName, SurfaceComponentOf } from "@dodok/shared";
import type { ComponentType, ReactNode } from "react";
import { SurfaceButton } from "./components/Button";
import { SurfaceChecklist } from "./components/Checklist";
import { SurfaceKeyValue } from "./components/KeyValue";
import { SurfaceCard, SurfaceColumn, SurfaceDivider, SurfaceRow } from "./components/Layout";
import { SurfaceProgress } from "./components/Progress";
import { SurfaceText } from "./components/Text";
import type { SurfaceNode } from "./tree";

/** 그릴 버튼 — 링크면 `href`, 아니면 `press` */
export type ButtonView = {
  id: string;
  label: string;
  href?: string;
  disabled: boolean;
  busy: boolean;
  hintId?: string | undefined;
  press?: () => void;
};

export type ViewProps<C> = {
  c: C;
  node: SurfaceNode;
  data: DataModel;
  /** 자식들을 그린 것 — `node.children` 과 순서가 같다 */
  children: ReactNode[];
  /** `Button` 에만 */
  button: ButtonView | undefined;
};

/** 부품 이름 → 화면. 여기 없는 이름은 「표시할 수 없는 항목입니다」 다 */
const REGISTRY: { [K in SurfaceComponentName]: ComponentType<ViewProps<SurfaceComponentOf<K>>> } = {
  Text: SurfaceText,
  Column: SurfaceColumn,
  Row: SurfaceRow,
  Card: SurfaceCard,
  Divider: SurfaceDivider,
  Button: SurfaceButton,
  Progress: SurfaceProgress,
  Checklist: SurfaceChecklist,
  KeyValue: SurfaceKeyValue,
};

export const UNSUPPORTED_TEXT = "표시할 수 없는 항목입니다";

export function renderNode(
  node: SurfaceNode,
  data: DataModel,
  buttons: ReadonlyMap<string, ButtonView>,
): ReactNode {
  const { c, id } = node;
  if (!c)
    return (
      <p key={id} className="text-sm text-ui-muted">
        {UNSUPPORTED_TEXT}
      </p>
    );
  const View = REGISTRY[c.component] as ComponentType<ViewProps<SurfaceComponent>>;
  return (
    <View key={id} c={c} node={node} data={data} button={buttons.get(id)}>
      {/* 버튼의 글은 버튼이 이름으로 쓴다 */}
      {c.component === "Button" ? [] : node.children.map((child) => renderNode(child, data, buttons))}
    </View>
  );
}
