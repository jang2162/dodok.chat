#!/usr/bin/env bash
# 일회용 키와 다른 식별자로 앱을 두 번 빌드한다 — 옛 버전(0.0.2-preview.1)과 새 버전(0.0.2-preview.2). 「시험」 채널이 보는 릴리스
# 목록도 시험용 서버의 것이다. 서명은 ad-hoc 이고 비밀 값을 쓰지 않는다.
# 결과: $OUT_DIR/{old,new}/dodok.app, $OUT_DIR/new/dodok.app.tar.gz(.sig)
set -euo pipefail
: "${OUT_DIR:?}" "${PORT:?}"
root=$(cd "$(dirname "$0")/../.." && pwd)
bundle=$root/apps/desktop/src-tauri/target/release/bundle/macos
mkdir -p "$OUT_DIR"
tauri() { (cd "$root" && pnpm -F @dodok/desktop exec tauri "$@"); }

password=$(openssl rand -hex 16)
tauri signer generate --ci -p "$password" -w "$OUT_DIR/key" > /dev/null
TAURI_SIGNING_PRIVATE_KEY=$(cat "$OUT_DIR/key")
export TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD=$password

export DODOK_DESKTOP_RELEASES_API="http://127.0.0.1:$PORT/releases"
for pair in old:0.0.2-preview.1 new:0.0.2-preview.2; do
  name=${pair%%:*}
  PUBKEY=$(cat "$OUT_DIR/key.pub") VERSION=${pair#*:} node -e '
    const { PUBKEY, VERSION, PORT } = process.env;
    console.log(JSON.stringify({
      identifier: "com.develma.dodok.updatecheck",
      version: VERSION,
      plugins: { updater: {
        pubkey: PUBKEY,
        endpoints: [`http://127.0.0.1:${PORT}/latest.json`],
        dangerousInsecureTransportProtocol: true,
      } },
      bundle: { createUpdaterArtifacts: true, macOS: { signingIdentity: "-" } },
    }));' > "$OUT_DIR/$name.json"
  rm -rf "$bundle"
  tauri build --bundles app --config "$OUT_DIR/$name.json"
  mkdir -p "$OUT_DIR/$name"
  # ditto 는 서명에 든 확장 속성까지 옮긴다
  ditto "$bundle/dodok.app" "$OUT_DIR/$name/dodok.app"
  cp "$bundle/dodok.app.tar.gz" "$bundle/dodok.app.tar.gz.sig" "$OUT_DIR/$name/"
done
rm -f "$OUT_DIR/key"
