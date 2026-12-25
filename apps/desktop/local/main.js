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
  button.textContent = "확인하는 중…";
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
  $("update-check-on").checked = view.updateCheck;
  $("update-channel").value = view.updateChannel;
}

async function showSettings() {
  stopRetry();
  $("address").hidden = true;
  $("failed").hidden = true;
  $("settings").hidden = false;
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
      updateCheck: $("update-check-on").checked,
      updateChannel: $("update-channel").value,
    });
    fillSettings(view);
    $("settings-ok").textContent = "저장했어요.";
  } catch (err) {
    $("settings-error").textContent = errorText(err);
  } finally {
    button.disabled = false;
  }
}

async function start() {
  const saved = await invoke("get_server").catch(() => null);
  if (inSettingsWindow) void showSettings();
  else if (params.get("failed") === "1" && saved) showFailed(saved);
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
  $("settings-address").addEventListener("click", () => showAddress(null, saved));
}

void start();
