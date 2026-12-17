// The screen bundled in the app: the server address, 「서버에 연결할 수 없어요」 when the saved
// server does not load, and the app settings. The window (src-tauri/src/window.rs) opens it with
// `?failed=1`, with `?server=<origin>` for a `dodok://connect` link, and the tray's 「앱 설정…」
// with `?settings=1`. Saving is the app command `set_server`; on
// success the window leaves this page for the server.

const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);

const $ = (id) => document.getElementById(id);

const errorText = (err) => (err && typeof err === "object" && "message" in err ? err.message : String(err));

function showAddress(prefill, saved) {
  $("failed").hidden = true;
  $("settings").hidden = true;
  $("address").hidden = false;
  $("server-url").value = prefill ?? saved ?? "";
  $("address-restart").hidden = !saved;
  $("address-cancel").hidden = !saved;
  $("server-url").focus();
}

function showFailed(saved) {
  $("address").hidden = true;
  $("settings").hidden = true;
  $("failed").hidden = false;
  $("failed-origin").textContent = saved;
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
}

async function showSettings(saved) {
  $("address").hidden = true;
  $("failed").hidden = true;
  $("settings").hidden = false;
  $("settings-back").hidden = !saved;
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
    $("settings-ok").textContent = "저장했어요.";
  } catch (err) {
    $("settings-error").textContent = errorText(err);
  } finally {
    button.disabled = false;
  }
}

async function start() {
  const params = new URLSearchParams(location.search);
  const saved = await invoke("get_server").catch(() => null);
  if (params.get("settings") === "1") void showSettings(saved);
  else if (params.get("failed") === "1" && saved) showFailed(saved);
  else showAddress(params.get("server"), saved);

  $("address-form").addEventListener("submit", (event) => {
    event.preventDefault();
    void save($("server-url").value, $("address-save"), $("address-error"));
  });
  // Back to the saved server (opened from the failed screen or a `dodok://connect` link). If it
  // still does not load, the window comes back here with `?failed=1`.
  $("address-cancel").addEventListener("click", () => {
    if (saved) void save(saved, $("address-cancel"), $("address-error"));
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
  $("settings-back").addEventListener("click", () => {
    if (saved) void save(saved, $("settings-back"), $("settings-error"));
  });
  $("settings-address").addEventListener("click", () => showAddress(null, saved));
}

void start();
