import {
  type DataModel,
  type InputComponentName,
  isInputName,
  type SurfaceComponent,
  type SurfaceComponentName,
  type SurfaceComponentOf,
  type SurfaceInput,
} from "@dodok/shared";
import { type ComponentType, Fragment, type ReactNode } from "react";
import { SurfaceButton } from "./components/Button";
import { SurfaceChart } from "./components/Chart";
import { SurfaceChecklist } from "./components/Checklist";
import { SurfaceKeyValue } from "./components/KeyValue";
import { SurfaceCard, SurfaceColumn, SurfaceDivider, SurfaceRow } from "./components/Layout";
import { SurfaceProgress } from "./components/Progress";
import { SurfaceFile, SurfaceImage } from "./components/Media";
import { SurfaceTable } from "./components/Table";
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

type DisplayName = Exclude<SurfaceComponentName, InputComponentName>;
/** 부품 이름 → 화면. 입력 칸은 폼의 상태를 쥔 `Surface` 가 그린다. 여기 없는 이름은 「표시할 수 없는 항목입니다」 다 */
const REGISTRY: { [K in DisplayName]: ComponentType<ViewProps<SurfaceComponentOf<K>>> } = {
  Text: SurfaceText,
  Column: SurfaceColumn,
  Row: SurfaceRow,
  Card: SurfaceCard,
  Divider: SurfaceDivider,
  Button: SurfaceButton,
  Progress: SurfaceProgress,
  Checklist: SurfaceChecklist,
  KeyValue: SurfaceKeyValue,
  Table: SurfaceTable,
  Image: SurfaceImage,
  File: SurfaceFile,
  Chart: SurfaceChart,
};

export const UNSUPPORTED_TEXT = "표시할 수 없는 항목입니다";

export function renderNode(
  node: SurfaceNode,
  data: DataModel,
  buttons: ReadonlyMap<string, ButtonView>,
  input: (c: SurfaceInput) => ReactNode,
): ReactNode {
  const { c, id } = node;
  if (!c)
    return (
      <p key={id} className="text-sm text-ui-muted">
        {UNSUPPORTED_TEXT}
      </p>
    );
  if (isInputName(c.component)) {
    const field = input(c as SurfaceInput);
    return field && <Fragment key={id}>{field}</Fragment>;
  }
  if (c.component === "Button" && !buttons.has(id)) return null;
  const View = REGISTRY[c.component as DisplayName] as ComponentType<ViewProps<SurfaceComponent>>;
  // 버튼의 글은 버튼이 이름으로 쓴다
  const children =
    c.component === "Button" ? [] : node.children.map((child) => renderNode(child, data, buttons, input));
  // 보낸 폼에서는 칸과 버튼이 빠진다 — 비어 버린 묶음이 간격을 차지하지 않게
  if (children.length > 0 && children.every((child) => child === null)) return null;
  return (
    <View key={id} c={c} node={node} data={data} button={buttons.get(id)}>
      {children}
    </View>
  );
}
