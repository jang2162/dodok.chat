// 앱 설정 창에 보이는 것을 읽거나 그 버튼을 누른다(JXA).
//   screen.js               위에서부터 한 줄에 하나: 글은 그대로, 버튼은 [이름], 잠긴 버튼은 [이름 -]. 창이 없으면 빈 글
//   screen.js press <버튼>  그 버튼을 누른다. 없으면 실패한다
//
// System Events 로 읽지 않는다. 그것은 요소를 이름(button "지금 확인" of …)으로 가리켜서, 목록을 받은 뒤 이름이 바뀌거나 버튼이 빠지면
// 찾지 못하고 멈춘다. 여기서는 요소 자체를 쥐고 묻는다. 그사이 사라진 것은 보이지 않는 것이라 지나간다
ObjC.import("AppKit");
ObjC.import("ApplicationServices");
ObjC.bindFunction("AXUIElementCreateApplication", ["id", ["int"]]);
ObjC.bindFunction("AXUIElementCopyAttributeValue", ["int", ["id", "id", "id *"]]);
ObjC.bindFunction("AXUIElementPerformAction", ["int", ["id", "id"]]);

const WINDOW = "dodok 설정";
const API_DISABLED = -25211; // kAXErrorAPIDisabled

/** 없거나 요소가 사라졌으면 undefined. 접근성을 쓸 수 없는 것은 빈 화면이 아니라 실패다 */
function raw(element, name) {
  const out = Ref();
  const code = $.AXUIElementCopyAttributeValue(element, $(name), out);
  if (code === API_DISABLED) throw new Error("접근성 권한이 없다");
  return code === 0 ? out[0] : undefined;
}
const value = (element, name) => {
  const found = raw(element, name);
  return found === undefined ? undefined : ObjC.unwrap(found);
};
function list(element, name) {
  const found = raw(element, name);
  return found === undefined ? [] : Array.from({ length: found.count }, (_, i) => found.objectAtIndex(i));
}

function settingsWindow() {
  const apps = $.NSWorkspace.sharedWorkspace.runningApplications;
  for (let i = 0; i < apps.count; i++) {
    const app = apps.objectAtIndex(i);
    if (ObjC.unwrap(app.localizedName) !== "dodok") continue;
    const windows = list($.AXUIElementCreateApplication(app.processIdentifier), "AXWindows");
    const found = windows.find((w) => value(w, "AXTitle") === WINDOW);
    if (found) return found;
  }
  return undefined;
}

/** 위에서부터 글과 버튼마다 `visit` 을 부른다. 참을 돌려주면 거기서 멈춘다 */
function walk(element, visit) {
  const role = value(element, "AXRole");
  if (role === "AXStaticText") return visit({ text: value(element, "AXValue") });
  if (role === "AXButton") {
    const name = value(element, "AXTitle") || value(element, "AXDescription");
    return visit({ button: element, name, enabled: value(element, "AXEnabled") });
  }
  return list(element, "AXChildren").some((child) => walk(child, visit));
}

// oxlint-disable-next-line no-unused-vars -- osascript 이 부른다
function run([verb, wanted]) {
  const window = settingsWindow();
  if (verb === "press") {
    const pressed =
      window !== undefined &&
      walk(
        window,
        ({ button, name }) => name === wanted && $.AXUIElementPerformAction(button, $("AXPress")) === 0,
      );
    if (!pressed) throw new Error(`버튼이 없다: ${wanted}`);
    return "";
  }
  const lines = [];
  if (window !== undefined)
    walk(window, ({ text, button, name, enabled }) => {
      if (button === undefined) lines.push(text);
      else if (name) lines.push(enabled ? `[${name}]` : `[${name} -]`);
      return false;
    });
  return lines.filter(Boolean).join("\n");
}
