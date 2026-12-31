// The screen bundled in the app: the server address, 「서버에 연결할 수 없어요」 when the saved
// server does not load, and the app settings. The main window (src-tauri/src/window.rs) opens it
// with `?failed=1`, with `?server=<origin>` for a `dodok://connect` link; the tray's 「앱 설정…」
// opens it in its own window with `?settings=1`. Saving is the app command `set_server`; on
// success the main window leaves this page for the server (and the settings window closes).

const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);

const $ = (id) => document.getElementById(id);

const params = new URLSearchParams(location.search);

// The settings window: the main window stays on the server meanwhile.
const inSettingsWindow = params.get("settings") === "1";

// The failed screen tries the saved server again by itself — the window may be hidden (started by
// the login item before the network was up) and nobody is there to press 「다시 시도」.
const RETRY_MS = 30_000;
let retryTimer = null;

function stopRetry() {
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = null;
}

function scheduleRetry(saved) {
  stopRetry();
  retryTimer = setTimeout(async () => {
    retryTimer = null;
    // The person is changing the address (or left this screen): leave it to them.
    if ($("failed").hidden) return;
    await save(saved, $("failed-retry"), $("failed-error"));
    // Still here (the check failed, or the page has not left yet): try again later. When the
    // server does not load, the window comes back with `?failed=1` and a fresh timer.
    if (!$("failed").hidden) scheduleRetry(saved);
  }, RETRY_MS);
}

const errorText = (err) => (err && typeof err === "object" && "message" in err ? err.message : String(err));

function showAddress(prefill, saved) {
  stopRetry();
  $("failed").hidden = true;
  $("settings").hidden = true;
  document.body.classList.remove("settings");
  $("address").hidden = false;
  $("server-url").value = prefill ?? saved ?? "";
  $("address-restart").hidden = !saved;
  $("address-cancel").hidden = !saved && !inSettingsWindow;
  $("server-url").focus();
}

function showFailed(saved) {
  $("address").hidden = true;
  $("settings").hidden = true;
  $("failed").hidden = false;
  $("failed-origin").textContent = saved;
  scheduleRetry(saved);
}

async function save(url, button, errorBox) {
  button.disabled = true;
  errorBox.textContent = "";
  const label = button.textContent;
  button.textContent = "확인 중…";
  try {
    await invoke("set_server", { url });
    // The window is on its way to the server (or the app restarts).
  } catch (err) {
    errorBox.textContent = errorText(err);
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

function fillSettings(view) {
  $("shortcut-on").checked = view.shortcut !== null;
  $("shortcut-keys").value = view.shortcut ?? view.defaultShortcut;
  $("shortcut-keys").disabled = view.shortcut === null;
  $("shortcut-keys").dataset.default = view.defaultShortcut;
  $("autostart-on").checked = view.autostart;
}

// ── The update part (src-tauri/src/update.rs `UpdateInfo`). The app tells every change; the
// buttons only ask it.

const DAY = 24 * 60 * 60 * 1000;

function when(ms) {
  if (ms === null) return "없음";
  const at = new Date(ms);
  const time = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  const today = new Date();
  if (at.toDateString() === today.toDateString()) return `오늘 ${time}`;
  if (at.toDateString() === new Date(today.getTime() - DAY).toDateString()) return `어제 ${time}`;
  const year = at.getFullYear() === today.getFullYear() ? "" : `${at.getFullYear()}년 `;
  return `${year}${at.getMonth() + 1}월 ${at.getDate()}일 ${time}`;
}

const mb = (bytes) => `${(bytes / 1_000_000).toFixed(1)} MB`;

/** What the part says: the title, a line under it and what failed. */
function updateTexts(info) {
  const { phase, failure } = info;
  const off = info.byItself ? "" : "자동 확인이 꺼져 있어 새 버전이 나와도 알리지 않습니다.";
  switch (phase.kind) {
    case "ready":
      return {
        head: "업데이트를 설치할 수 있습니다",
        line: "앱이 다시 시작됩니다. 작성 중인 글처럼 저장하지 않은 것은 사라집니다.",
      };
    case "downloading":
      return {
        head: "새 버전을 다운로드하는 중…",
        line: phase.total ? `${mb(phase.total)} 중 ${mb(phase.received)}` : "",
      };
    case "found":
      return {
        head: "새 버전이 있습니다",
        line: failure ? "" : off,
        hint: failure ? `${failure.what}. ${failure.hint}` : "",
      };
    case "latest":
      return info.previewOnStable
        ? {
            head: "새 정식 버전이 없습니다",
            line: "현재 버전은 시험 버전입니다. 새 시험 버전을 받으려면 업데이트 채널을 ‘시험’으로 바꾸세요.",
          }
        : { head: "최신 버전입니다", line: off };
    default:
      if (info.checking) return { head: "업데이트를 확인하는 중…" };
      if (failure) return { head: failure.what, hint: failure.hint };
      return info.byItself
        ? { head: "아직 확인하지 않았습니다" }
        : { head: "자동 확인이 꺼져 있습니다", line: "새 버전이 나와도 알리지 않습니다." };
  }
}

function showUpdate(info) {
  const { phase } = info;
  const kind = phase.kind;
  const texts = updateTexts(info);
  // Only what changed: the status is read out by a screen reader.
  const put = (id, text = "") => {
    if ($(id).textContent !== text) $(id).textContent = text;
  };
  put("update-head", texts.head);
  // The bytes are for the eye: `progress` tells a screen reader.
  $("update-line").setAttribute("aria-hidden", String(kind === "downloading"));
  put("update-line", texts.line);
  put("update-hint", texts.hint);
  const bar = $("update-progress");
  bar.hidden = kind !== "downloading";
  if (phase.total) bar.value = (phase.received / phase.total) * 100;
  else bar.removeAttribute("value");

  put("update-current", info.current);
  const latest = info.latest ?? "알 수 없음";
  put("update-latest", info.previewOnStable ? `${latest}(정식)` : latest);
  put("update-checked", when(info.checkedAt));

  $("update-install").hidden = kind !== "ready";
  $("update-download").hidden = kind !== "found";
  $("update-download").disabled = info.checking;
  $("update-to-preview").hidden = !info.previewOnStable;
  const check = $("update-check");
  check.hidden = kind === "downloading" || kind === "ready";
  check.disabled = info.checking;
  const again = info.failure !== null && kind === "unknown";
  put("update-check", info.checking ? "확인 중…" : again ? "다시 시도" : "지금 확인");
  // The one thing to do here, when there is no other.
  check.classList.toggle("primary", kind === "unknown");
  const newer = ["found", "downloading", "ready"].includes(kind);
  $("update-notes").hidden = !newer && (kind !== "latest" || info.previewOnStable);
  put("update-notes", newer ? "새 버전에서 바뀐 점" : "현재 버전에서 바뀐 점");

  $("update-channel").value = info.channel;
  $("update-check-on").checked = info.byItself;
  put(
    "update-check-label",
    info.downloadsAhead ? "자동으로 업데이트 확인 및 다운로드" : "자동으로 업데이트 확인",
  );
}

/** Asks the app; a setting answers with the new info. */
async function askUpdate(cmd, args) {
  $("update-error").textContent = "";
  try {
    const info = await invoke(cmd, args);
    if (info) showUpdate(info);
  } catch (err) {
    $("update-error").textContent = errorText(err);
    // The picked value was not saved: show the one that holds.
    invoke("update_info").then(showUpdate, () => undefined);
  }
}

async function followUpdate() {
  const { transformCallback } = window.__TAURI_INTERNALS__;
  let heard = false;
  const handler = transformCallback((event) => {
    heard = true;
    showUpdate(event.payload);
  });
  await invoke("plugin:event|listen", {
    event: "desktop://update-info",
    target: { kind: "Any" },
    handler,
  }).catch(() => undefined);
  const info = await invoke("update_info");
  // What came meanwhile is newer.
  if (!heard) showUpdate(info);
}

async function showSettings() {
  stopRetry();
  $("address").hidden = true;
  $("failed").hidden = true;
  $("settings").hidden = false;
  document.body.classList.add("settings");
  try {
    fillSettings(await invoke("get_settings"));
  } catch (err) {
    $("settings-error").textContent = errorText(err);
  }
}

async function saveSettings() {
  const button = $("settings-save");
  button.disabled = true;
  $("settings-error").textContent = "";
  $("settings-ok").textContent = "";
  try {
    const view = await invoke("set_settings", {
      shortcut: $("shortcut-on").checked ? $("shortcut-keys").value : null,
      autostart: $("autostart-on").checked,
    });
    fillSettings(view);
    $("settings-ok").textContent = "저장했습니다";
  } catch (err) {
    $("settings-error").textContent = errorText(err);
  } finally {
    button.disabled = false;
  }
}

async function start() {
  const saved = await invoke("get_server").catch(() => null);
  if (inSettingsWindow) {
    void showSettings();
    followUpdate().catch((err) => ($("update-error").textContent = errorText(err)));
  } else if (params.get("failed") === "1" && saved) showFailed(saved);
  else showAddress(params.get("server"), saved);

  $("address-form").addEventListener("submit", (event) => {
    event.preventDefault();
    void save($("server-url").value, $("address-save"), $("address-error"));
  });
  // In the settings window: back to the settings. In the main window: back to the saved server
  // (opened from the failed screen or a `dodok://connect` link). If it still does not load, the
  // window comes back here with `?failed=1`.
  $("address-cancel").addEventListener("click", () => {
    if (inSettingsWindow) void showSettings();
    else if (saved) void save(saved, $("address-cancel"), $("address-error"));
  });
  $("failed-retry").addEventListener("click", () => {
    if (saved) void save(saved, $("failed-retry"), $("failed-error"));
  });
  $("failed-change").addEventListener("click", () => showAddress(null, saved));

  $("settings-form").addEventListener("submit", (event) => {
    event.preventDefault();
    void saveSettings();
  });
  $("shortcut-on").addEventListener("change", () => {
    $("shortcut-keys").disabled = !$("shortcut-on").checked;
  });
  $("shortcut-default").addEventListener("click", () => {
    $("shortcut-on").checked = true;
    $("shortcut-keys").disabled = false;
    $("shortcut-keys").value = $("shortcut-keys").dataset.default ?? "";
  });
  $("update-check").addEventListener("click", () => void askUpdate("update_check_now"));
  $("update-download").addEventListener("click", () => void askUpdate("update_download"));
  $("update-install").addEventListener("click", () => void askUpdate("update_install"));
  $("update-notes").addEventListener("click", () => void askUpdate("update_notes"));
  $("update-to-preview").addEventListener(
    "click",
    () => void askUpdate("set_update_channel", { channel: "preview" }),
  );
  $("update-channel").addEventListener(
    "change",
    (event) => void askUpdate("set_update_channel", { channel: event.target.value }),
  );
  $("update-check-on").addEventListener(
    "change",
    (event) => void askUpdate("set_update_check", { on: event.target.checked }),
  );
  $("settings-address").addEventListener("click", () => showAddress(null, saved));
}

void start();
