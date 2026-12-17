// The screen bundled in the app: the server address, and 「서버에 연결할 수 없어요」 when the saved
// server does not load. The window (src-tauri/src/window.rs) opens it with `?failed=1`, or with
// `?server=<origin>` for a `dodok://connect` link. Saving is the app command `set_server`; on
// success the window leaves this page for the server.

const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);

const $ = (id) => document.getElementById(id);

const errorText = (err) => (err && typeof err === "object" && "message" in err ? err.message : String(err));

function showAddress(prefill, saved) {
  $("failed").hidden = true;
  $("address").hidden = false;
  $("server-url").value = prefill ?? saved ?? "";
  $("address-restart").hidden = !saved;
  $("address-cancel").hidden = !saved;
  $("server-url").focus();
}

function showFailed(saved) {
  $("address").hidden = true;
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

async function start() {
  const params = new URLSearchParams(location.search);
  const saved = await invoke("get_server").catch(() => null);
  if (params.get("failed") === "1" && saved) showFailed(saved);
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
}

void start();
