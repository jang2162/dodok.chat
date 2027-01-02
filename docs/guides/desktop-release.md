# 데스크톱 앱 릴리스 — `desktop-v*`

데스크톱 앱(`apps/desktop`)을 macOS 는 Developer ID 로 서명하고 Apple 공증을 받아, Windows·Linux 설치본과 함께 이 저장소의 GitHub 릴리스로 내보내는 절차다. **태그 하나를 밀면 나머지는 GitHub Actions(`.github/workflows/desktop-release.yml`)가 한다.** 처음 한 번의 준비는 사람이 한다. 정식은 낼 때마다 주인에게 묻고, 시험 버전은 묻지 않고 낸다(「시험 버전 내기」). 단계마다 멈추는 조건은 워크플로 파일 맨 위 주석에 있다.

| 한 번만 | 릴리스마다 |
| --- | --- |
| Apple 자격(Developer ID 인증서 `.p12`, 공증용 App Store Connect API 키) | 판 올리기 → 커밋 → `main` 병합 → CI 초록 확인 → 태그 밀기 |
| dodok 데스크톱 전용 업데이트 서명 키 → 공개 키를 커밋 | 결과 확인 |
| GitHub 비밀 7개 등록 | |

> [!WARNING]
> 비밀 파일(`.p12`, `.p8`, 업데이트 키)과 비밀번호를 저장소 폴더 안에 두지 않는다. 아래 명령은 모두 저장소 밖 `~/macos-app-release/` 에서 한다. 같은 Apple 계정의 다른 앱과 함께 쓰는 보관 폴더라면 Apple 자격 파일이 이미 들어 있다.
>
> ```bash
> mkdir -p ~/macos-app-release && chmod 700 ~/macos-app-release && cd ~/macos-app-release
> ```

## Apple 자격

같은 Apple 개발자 계정으로 이미 Developer ID 서명·공증을 하는 앱이 있으면 **그 인증서와 API 키를 그대로 쓴다.** GitHub 비밀은 다시 읽을 수 없으니 다른 저장소의 비밀을 옮길 수는 없다 — **원본 파일에서 다시 만든다.**

1. **Developer ID 인증서(`.p12`)**
   - `.p12` 보관본이 있으면 그것을 쓴다. 내보내기 비밀번호가 `DESKTOP_APPLE_CERTIFICATE_PASSWORD` 다.
   - 없으면 그 인증서가 든 맥에서 내보낸다: 키체인 접근 → 로그인 → 「내 인증서」 탭 → `Developer ID Application: …` 오른쪽 클릭 → 「내보내기」 → 형식 `.p12`, 이름 `DeveloperID.p12`, `~/macos-app-release/` 에 저장 → 내보내기 비밀번호를 정한다. 「내 인증서」 탭에서 내보내야 개인 키가 함께 들어간다.
   - 인증서가 없으면 Apple Developer Program 의 **Account Holder** 가 만든다: 키체인 접근 「인증서 지원 → 인증 기관에서 인증서 요청」 으로 CSR 을 디스크에 저장 → <https://developer.apple.com/account/resources/certificates/add> 에서 **Developer ID Application**(「Apple Development」·「Apple Distribution」 이 아니다) → CSR 올리기 → `.cer` 를 두 번 눌러 로그인 키체인에 넣는다.
   - 키체인에 있는지는 `security find-identity -v -p codesigning` 에 `"Developer ID Application: 이름 (TEAMID1234)"` 줄이 있는지로 본다. 서명 신원은 번들러가 이 인증서에서 찾으므로 비밀로 따로 넣지 않는다.
   - 한 줄 base64 로 바꾼다. 이 파일 내용이 `DESKTOP_APPLE_CERTIFICATE` 다.
     ```bash
     openssl base64 -A -in DeveloperID.p12 -out DeveloperID.p12.base64.txt
     ```
2. **공증용 App Store Connect API 키(`.p8`)**
   - `AuthKey_<키ID>.p8` 보관본이 있으면 그것을 쓴다. 키 ID 가 `DESKTOP_APPLE_API_KEY`, 키 목록 위의 Issuer ID 가 `DESKTOP_APPLE_API_ISSUER` 다.
   - 없으면 <https://appstoreconnect.apple.com/access/integrations/api> (사용자 및 액세스 → 통합 → App Store Connect API → 팀 키) → 「API 키 생성」 → 이름 `dodok-desktop-notary`, 액세스 **Developer**. 「API 키 다운로드」 는 **한 번만 받을 수 있다** — 바로 `~/macos-app-release/` 로 옮긴다.
   - 한 줄 base64 로 바꾼다. 이 파일 내용이 `DESKTOP_APPLE_API_PRIVATE_KEY_BASE64` 다.
     ```bash
     openssl base64 -A -in AuthKey_<키ID>.p8 -out AuthKey.p8.base64.txt
     ```
   - 자격이 맞는지 맥에서 먼저 본다 — 오류 없이 공증 기록 목록이 나오면 된다.
     ```bash
     xcrun notarytool history --key AuthKey_<키ID>.p8 --key-id <키ID> --issuer <Issuer ID>
     ```

## 업데이트 서명 키

설치된 앱은 새 판 파일이 이 키로 서명됐는지, 서명에 적힌 판이 `latest.json` 의 판과 같은지 확인하고 나서야 설치한다(Tauri 업데이터, `tauri.conf.json` 의 `requireSignedVersion`). **다른 앱의 업데이트 키를 쓰지 않는다** — 한 키가 새거나 사라지면 두 앱이 함께 업데이트를 잃는다.

> [!WARNING]
> **이 비밀 키(또는 그 비밀번호)를 잃으면, 이미 설치된 모든 dodok 데스크톱 앱이 다시는 업데이트를 받지 못한다.** 새 키로 서명한 업데이트는 옛 공개 키를 가진 앱이 거절한다. 그때는 사람들이 새 설치본을 직접 받아 다시 설치하는 수밖에 없다. 첫 릴리스 뒤에는 **키를 새로 만들지 않는다.**

1. 키를 만든다(비밀번호를 묻는다 — 반드시 정한다). 저장소 루트에서:
   ```bash
   pnpm -F @dodok/desktop tauri signer generate -w ~/macos-app-release/dodok-desktop-updater.key
   ```
   `dodok-desktop-updater.key`(비밀 키, 한 줄)와 `dodok-desktop-updater.key.pub`(공개 키)가 생긴다.
2. **보관** — 아래 둘을 **모두** 한다. GitHub 비밀은 다시 읽을 수 없으므로 보관처가 아니다.
   - 비밀번호 관리자에 「dodok 데스크톱 업데이트 서명 키」 항목을 만들고 `.key` 파일 내용과 비밀번호를 함께 넣는다.
   - 오프라인 사본: 암호화한 USB·외장 디스크(디스크 유틸리티 「APFS(암호화)」)에 `.key`·`.key.pub` 를 둔다. 비밀번호는 같은 곳에 적지 않는다.
3. **공개 키를 앱에 넣고 커밋** — `apps/desktop/src-tauri/tauri.conf.json` 의 `plugins.updater.pubkey` 를 `.pub` 파일 내용(한 줄)으로 바꾼다. 자리 표시 값은 `REPLACE_WITH_UPDATER_PUBLIC_KEY` 다. 공개 키는 비밀이 아니다.
   ```bash
   cat ~/macos-app-release/dodok-desktop-updater.key.pub   # 이 한 줄을 pubkey 값으로
   ```
   자리 표시 값이 남아 있으면 워크플로가 빌드 전에 멈추고, 비밀 키와 짝이 안 맞으면 올리기 전에 멈춘다(짝이 안 맞는 릴리스는 기존 사용자의 업데이트를 조용히 깬다).

## GitHub 비밀 등록

저장소 → Settings → Secrets and variables → Actions → **New repository secret**, 또는 `gh` 로 파일에서 바로 넣는다(값이 셸 기록에 남지 않는다). 값은 전부 **한 줄**이어야 한다 — 여러 줄 값은 로그 가림이 줄 단위로 어긋날 수 있다. 명령은 `~/macos-app-release/` 에서 돌린다.

| 이름 | 값 | `gh` 로 넣기 |
| --- | --- | --- |
| `DESKTOP_APPLE_CERTIFICATE` | `DeveloperID.p12.base64.txt` 내용 | `gh secret set DESKTOP_APPLE_CERTIFICATE -R jang2162/dodok.chat < DeveloperID.p12.base64.txt` |
| `DESKTOP_APPLE_CERTIFICATE_PASSWORD` | `.p12` 내보내기 비밀번호 | `gh secret set DESKTOP_APPLE_CERTIFICATE_PASSWORD -R jang2162/dodok.chat`(입력을 묻는다) |
| `DESKTOP_APPLE_API_ISSUER` | Issuer ID | `gh secret set DESKTOP_APPLE_API_ISSUER -R jang2162/dodok.chat` |
| `DESKTOP_APPLE_API_KEY` | 키 ID | `gh secret set DESKTOP_APPLE_API_KEY -R jang2162/dodok.chat` |
| `DESKTOP_APPLE_API_PRIVATE_KEY_BASE64` | `AuthKey.p8.base64.txt` 내용 | `gh secret set DESKTOP_APPLE_API_PRIVATE_KEY_BASE64 -R jang2162/dodok.chat < AuthKey.p8.base64.txt` |
| `DESKTOP_TAURI_SIGNING_PRIVATE_KEY` | `dodok-desktop-updater.key` 내용 | `gh secret set DESKTOP_TAURI_SIGNING_PRIVATE_KEY -R jang2162/dodok.chat < dodok-desktop-updater.key` |
| `DESKTOP_TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 업데이트 키의 비밀번호 | `gh secret set DESKTOP_TAURI_SIGNING_PRIVATE_KEY_PASSWORD -R jang2162/dodok.chat` |

등록이 끝나면 `~/macos-app-release/` 의 `*.base64.txt` 는 지워도 된다. 원본 `.p12`·`.p8` 와 업데이트 키는 보관처에 둔다.

## 판 올리고 릴리스하기

판은 네 곳이 같아야 한다 — `apps/desktop/package.json`(원천), `apps/desktop/src-tauri/tauri.conf.json`(앱이 보이는 판, 업데이트 비교), `apps/desktop/src-tauri/Cargo.toml`, `apps/desktop/src-tauri/Cargo.lock`. 워크플로의 첫 잡이 넷과 태그를 대조한다.

```bash
# 세 파일의 version 을 <판>(앞에 v 없이, 예: 0.2.0)으로 고친 뒤 Cargo.lock 을 맞춘다
cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml
git add apps/desktop/package.json apps/desktop/src-tauri/tauri.conf.json apps/desktop/src-tauri/Cargo.toml apps/desktop/src-tauri/Cargo.lock
git commit -m "build(desktop): release <판>"
```

커밋을 `main` 에 병합해 민 뒤, 그 커밋의 `ci` 워크플로가 성공했는지 본다 — 릴리스 워크플로는 시험을 돌리지 않는다.

```bash
gh run list --workflow ci.yml --branch main --commit "$(git rev-parse origin/main)"
```

초록이면 그 커밋에 태그를 단다(태그 커밋이 `main` 에 없으면 워크플로가 멈춘다). 태그를 먼저 밀어도 워크플로의 `ci` 잡이 CI 를 기다렸다가 초록이 아니면 공개하지 않는다.

```bash
git tag desktop-v<판>
git push origin desktop-v<판>
```

앱의 「이 컴퓨터를 러너로 연결」은 npm 의 최신 러너를 깔고 `setup --non-interactive`(러너 0.19.0 부터)를 부른다. 앱이 새 러너 기능에 기대게 되면 그 러너 판을 먼저 npm 에 낸다(`docs/guides/runner-release.md`).

태그가 올라가면 Actions 의 **desktop-release** 가 돈다(30~60분, 공증 대기 포함). 성공하면:

- 릴리스 `desktop-v<판>` 이 공개되고 파일 아홉이 붙는다 — `dodok_<판>_universal.dmg`, `dodok_<판>_universal.app.tar.gz`(+ `.sig`), `dodok_<판>_x64-setup.exe`(+ `.sig`), `dodok_<판>_amd64.AppImage`(+ `.sig`), `latest.json`, `SHA256SUMS`. 러너·플러그인 릴리스의 「Latest」 표시는 건드리지 않는다. 본문은 앞 `desktop-v*` 태그부터 `apps/desktop` 을 건드린 feat·fix 커밋이다(`scripts/release-notes.sh`).
- 고정 릴리스 **`desktop-latest`** 의 `latest.json` 이 이 판을 가리키게 바뀐다. 「정식」 채널의 앱은 이 자리만 본다. 첫 릴리스 때 워크플로가 이 릴리스(와 같은 이름의 태그)를 만든다. 시험 버전은 다르다(「시험 버전 내기」).

## 시험 버전 내기 — `desktop-v<판>-preview.N`

사람이 쓰던 앱 그대로 출시 전 버전을 확인하게 낸다. 앱 설정의 「업데이트 채널」이 「시험」인 앱만 받는다(시험 버전을 직접 깔고 채널을 고른 적이 없으면 「시험」이다). 식별자와 서명이 정식과 같아 macOS 권한과 로그인이 그대로다. 사람에게 확인받을 앱을 따로 만들어 건네지 않는다.

규칙은 `docs/guideline/github-release/macos/04-channels.md` 다. **맡은 변경을 확인받을 때이고 CI 가 초록이면 묻지 않고 낸다**(`docs/guideline/github-release/00-release-flow.md` 「릴리스는 사용자 확인을 받고」). 시험 버전을 확인받았어도 정식은 다시 묻는다. 아래는 이 앱에서 하는 일이다.

1. 판 네 곳을 **다음에 낼 정식 판**에 `-preview.N` 을 붙여 올린다(`0.2.0-preview.1`). 지금 정식(`0.1.0`)보다 높고 `0.2.0` 보다 낮아, 정식이 나오면 저절로 옮겨 간다. 그 밖의 꼴(`-beta.1`·`-rc.1`)은 워크플로가 거절한다.
2. 「판 올리고 릴리스하기」 와 똑같이 `main` 에 병합하고, CI 가 초록이면 `desktop-v0.2.0-preview.1` 태그를 민다. 서명·공증·업데이트 서명·파일 아홉이 정식과 같다.
3. 릴리스가 「Pre-release」 로 공개된다. `desktop-latest` 와 저장소의 「Latest」 는 그대로라 「정식」 채널의 앱에는 가지 않는다.
4. 「결과 확인」 대로 두 채널을 모두 본다.
5. 받을 사람에게 순서를 적어 부탁한다: 트레이(macOS 는 메뉴 막대)의 「업데이트 확인…」 으로 앱 설정 창을 열어 「업데이트 채널」 이 「시험」 인지 보고, 「설치하고 다시 시작」 을 누르고, 다시 그 창에서 「최신 버전입니다」 와 「현재 버전」 이 `-preview.N` 인지 본다. 0.3.0-preview.2 까지의 앱은 창에 버전이 없어, 채널을 바꾼 뒤 「저장」 을 누르고 「업데이트 확인…」 의 대화상자를 따라간다. 앱은 GitHub 릴리스 목록에서 `latest.json` 이 있는 가장 높은 `desktop-v*` 를 고른다(정식 포함, 러너·플러그인 릴리스는 보지 않는다).
6. 답을 받으면 그 컴퓨터에 설치된 판부터 본다. 다르면 확인받은 것이 아니다.
   ```bash
   defaults read /Applications/dodok.app/Contents/Info.plist CFBundleShortVersionString
   ```
7. 고칠 것이 있으면 `-preview.2` 로 다시 낸다. 정식은 확인한 preview 커밋 위에 판 커밋만 더해 낸다. 그 뒤에 들어간 변경이 있으면 무엇이 더 들어갔는지 적는다. 정식의 본문에는 앞 정식부터의 변경이 모두 실린다.

- **채널이 없던 판(0.1.0)은 시험 버전을 보지 못한다.** 채널이 든 첫 판을 preview 로 내면 그 릴리스의 DMG 를 「응용 프로그램」 에 한 번 덮어 설치한다. 정식으로 먼저 내면 이 단계는 없다.
- 「정식」 으로 되돌려도 앱의 판은 내려가지 않는다. 바로 돌아가야 하면 정식 DMG 를 덮어 설치한다.
- 앱이 가진 자료는 `settings.json` 과 `server.json` 이고, 옛 판이 모르는 칸은 무시한다. 형식을 바꾸는 단계를 넣게 되면 바꾸기 전에 복사본을 남기고, 릴리스 글 맨 앞에 적는다.
- **대화 화면은 서버가 보낸다.** 시험 버전에는 `apps/desktop` 의 변경만 들어 있고, 웹과 API 의 변경은 서버를 배포해야 보인다. 서버에는 채널이 없어 배포하면 모두에게 간다. 부탁하는 글에 둘을 나눠 적고, 내기 전에 새 앱과 옛 서버, 옛 앱과 새 서버가 함께 되는지 본다(`scripts/compat-loop.mts`).
- GitHub 는 로그인 없는 목록 요청을 IP 마다 시간당 60번 받는다. 넘으면 그 확인만 실패한다.

## 결과 확인

- 릴리스 페이지에 위 파일이 있는지, `desktop-latest` 의 `latest.json` 의 `version` 이 새 판인지. 시험 버전이면 「Pre-release」 표시가 있고 이 값이 **앞 정식 그대로**여야 한다.
  ```bash
  curl -fsSL https://github.com/jang2162/dodok.chat/releases/download/desktop-latest/latest.json | head -3
  ```
- 다른 맥(또는 다른 사용자 계정)에서 DMG 를 브라우저로 받아 열고 dodok 을 「응용 프로그램」 으로 끌어 실행 — **경고 없이** 열려야 한다.
  ```bash
  spctl --assess --type open --context context:primary-signature -v ~/Downloads/dodok_<판>_universal.dmg
  ```
  출력에 `accepted` 와 `source=Notarized Developer ID` 가 있어야 한다.
- 서명 요구 조건이 앞 정식의 앱과 같은지. 아무것도 나오지 않아야 한다. 다르면 받은 사람의 macOS 권한이 풀린다.
  ```bash
  diff <(codesign -d -r- "<새 앱>/dodok.app" 2>/dev/null) <(codesign -d -r- "<앞 정식>/dodok.app" 2>/dev/null)
  ```
- 옛 판이 설치된 컴퓨터에서 앱을 실행하면 10초쯤 뒤 새 판을 조용히 받고, 다 받으면 트레이의 「업데이트 확인…」 이 「업데이트 <판> 설치하고 다시 시작…」 으로 바뀌고 사이드바 맨 아래에 「새 버전 <판>」 이 뜬다(그 줄은 서버도 새 판이어야 한다). 사이드바는 「설치하고 다시 시작」 을 묻고, 트레이는 앱 설정 창을 열어 거기서 누르게 한다. 새 판으로 다시 뜬다(로그인 때 창 없이 뜬 앱이어도 창이 보인다). Linux 와 desktop-v0.2.0 이하는 미리 받지 않아 「업데이트 <판> 설치…」 로 바뀌고, 앱 설정 창에서 「다운로드」 를 먼저 누른다. 받는 중 60초 동안 아무것도 오지 않으면 「업데이트를 다운로드하지 못했습니다」 로 끝나고 다시 누를 수 있다.
- Windows 에서 설치본을 실행하면 SmartScreen 이 뜬다(코드 서명 없음 — 사용자 매뉴얼 「데스크톱 앱」 절). Linux 는 AppImage 를 실행해 본다.

## 비밀 없이 흐름만 시험하기

- **Actions 수동 실행** — Actions → desktop-release → **Run workflow**. 서명·공증·업데이트 묶음·릴리스 없이 세 플랫폼 설치본을 만들어 실행 결과의 Artifacts(`desktop-macos`·`desktop-windows`·`desktop-linux`)에 올린다. 판 대조와 macOS 「Find artifacts」(유니버설·판·식별자·실행 파일 이름)는 이때도 돈다. 워크플로가 기본 브랜치(`main`)에 있어야 수동 실행할 수 있다.
- **로컬 빌드(서명 없음)**:
  ```bash
  rustup target add --toolchain "$(mise current rust)" x86_64-apple-darwin   # 한 번만
  pnpm -F @dodok/desktop tauri build --target universal-apple-darwin --bundles app,dmg
  ```
  산출물은 `apps/desktop/src-tauri/target/universal-apple-darwin/release/bundle/dmg/dodok_<판>_universal.dmg` 다. 에이전트 샌드박스처럼 Finder 자동화가 막힌 셸에서는 DMG 창 꾸미기(AppleScript)가 실패한다 — `CI=true` 로 돌리면 건너뛴다.
- 디버그 빌드는 업데이트를 확인하지 않는다(`DODOK_DESKTOP_UPDATE_CHECK=1` 일 때만).

### GitHub 의 macOS 에서 업데이트를 끝까지 보기

`apps/desktop` 의 업데이트 코드를 고쳤으면 Actions → **desktop-update-check** → **Run workflow** 로 돌린다(약 14분). `apps/desktop` 이 바뀐 PR 에서는 저절로 돈다. 일회용 키로 시험 버전 둘을 빌드해, 채널의 처음 값, 조용히 받기, 확인 창과 「나중에」, 앱 설정 창의 상태마다 보이는 글과 버튼, 그 창으로 가는 길, 설치하고 다시 시작, 한 바이트를 바꾼 묶음과 판을 속인 묶음의 거절을 진짜 앱으로 본다. 창의 그림은 두 테마로 Artifacts 의 `update-check` 에 남는다. 비밀을 쓰지 않아 Developer ID 서명, 공증, 권한이 이어지는지는 보지 못한다 — 시험 버전으로 본다. 스크립트는 `scripts/desktop-update-check/` 이고 `/Applications` 를 고치므로 GitHub 밖에서는 돌지 않는다.

### GitHub 의 macOS 에서 패스키 로그인을 끝까지 보기

`src/sign_in.rs` 나 로그인 화면을 고쳤으면 Actions → **desktop-sign-in-check** → **Run workflow** 로 돌린다. `apps/desktop` 이나 `apps/web/src/features/auth` 가 바뀐 PR 에서는 저절로 돈다. 디버그 앱과 이 저장소의 서버로, 앱이 여는 주소, 크로미움에서 확인하고 macOS 가 `dodok://` 링크를 앱에 넘겨 로그인되는 것, 남의 링크를 버리는 것, 꺼져 있던 앱이 링크로 켜졌을 때, 앱과 macOS 와 서버의 기록에 숫자가 남지 않는 것을 본다. 이어서 공개된 옛 앱(워크플로의 `OLD_VERSIONS`)을 같은 서버에 붙여 업데이트 안내가 보이는지 본다. 지문은 크로미움의 가상 인증기다 — 진짜 지문은 시험 버전으로 본다. 그림은 Artifacts 의 `sign-in-check` 에 남는다.

### 공개된 앞 버전에서 새 버전이 보이는지 보기

새 버전을 공개한 뒤 Actions → **desktop-published-check** → **Run workflow** 에 앞 버전(예: `0.3.0-preview.2`)을 적어 돌린다(약 10분). 공개된 앞 버전을 「시험」 채널로 깔고, 이 저장소의 서버와 웹, 진짜 GitHub 릴리스 목록으로 사이드바에 새 버전이 저절로 보이는지, 눌러 설치되는지, 설치된 앱을 macOS 가 받아들이는지 본다. `desktop-update-check` 가 보지 못하는 채널의 진짜 주소, 공개된 서명, 웹의 줄을 본다. 사이드바의 줄이 없던 0.2.0 이하에서는 돌리지 않는다. GitHub 가 목록을 주지 않으면(로그인 없는 요청의 한도) 조금 뒤 다시 돌린다.

### 로컬에서 업데이트 돌려 보기

쓰는 앱의 자료와 섞이지 않게 **다른 식별자, 임시 HOME, 일회용 키**로 한다(`docs/guideline/github-release/macos/tauri/02-app-update.md` 「첫 공개 전에 로컬 서버로 업데이트를 끝까지 돌린다」). 「시험」 채널이 보는 릴리스 목록은 빌드할 때 `DODOK_DESKTOP_RELEASES_API=http://127.0.0.1:<포트>/releases` 로 바꾼다. 실행 중에는 바꿀 수 없다.

## 실패했을 때

먼저 Actions 의 실패한 실행 → 빨간 잡·단계를 연다.

| 잡 / 단계 / 메시지 | 원인과 할 일 |
| --- | --- |
| version / `tag commit is not on main` | 태그를 `main` 에 병합되지 않은 커밋에 달았다. 태그를 지우고(`git push origin :refs/tags/desktop-v<판> && git tag -d desktop-v<판>`) 병합한 커밋에 다시 단다 |
| version / `판이 네 곳에서 다르다` · `태그 … 이 desktop-v… 가 아니다` | 「판 올리고 릴리스하기」 대로 네 곳을 맞춰 커밋·병합하고 태그를 다시 단다 |
| version / `태그 꼴이 아니다` | 판이 `X.Y.Z` 나 `X.Y.Z-preview.N` 이 아니다. 판 네 곳을 고쳐 새 태그로 낸다 |
| ci / `CI 가 … 이다` · `… 에 CI 실행이 없다` | 태그 커밋의 `main` CI 가 초록이 아니거나 돌지 않았다. 할 일은 `docs/guides/runner-release.md` 「실패할 때 볼 것」 의 같은 줄 |
| version / `GitHub 비밀이 없다: …` | 적힌 이름의 비밀을 「GitHub 비밀 등록」 대로 넣고 실행 화면에서 「Re-run all jobs」 |
| version / `pubkey 가 자리 표시 값이다` | 「업데이트 서명 키」 3(공개 키 커밋)을 한다. 코드가 바뀌었으므로 태그를 다시 단다 |
| macos / Apple intermediate certificate / 내려받기·`shasum` 실패 | Apple 서버에서 받지 못했거나 Apple 이 인증서를 바꿨다. 다시 돌려 보고, 해시가 계속 다르면 <https://www.apple.com/certificateauthority/> 의 G2 인증서 SHA-256 을 확인해 워크플로의 값을 고친다 |
| macos / Build, sign and notarize / `failed to import keychain certificate` 류 | `.p12` base64 나 비밀번호가 틀렸다. `.p12` 를 다시 내보내 두 비밀을 다시 넣는다 |
| macos / Build, sign and notarize / `HTTP status code: 403. A required agreement is missing or has expired` | Apple 개발자 계약이 새로 나왔거나 만료됐다. Account Holder 가 <https://developer.apple.com/account> 에서 계약에 동의한 뒤 「Re-run all jobs」(태그는 그대로) |
| macos / Find artifacts / `유니버설이 아니다` | 두 타깃 중 하나로 빌드되지 않았다. 「Rust toolchain」 단계가 두 타깃을 깔았는지 본다 |
| macos / Find artifacts / `식별자 … 가 com.develma.dodok 가 아니다` | `tauri.conf.json` 의 `identifier` 가 바뀌었다 — 「바꾸면 안 되는 것」 |
| macos / Check signature and notarization / `공증되지 않았다` | 빌드 로그에서 `skipping app notarization` 을 찾는다 — 공증 자격(`DESKTOP_APPLE_API_*`)이 빠졌거나 틀렸다. `xcrun notarytool history …` 로 맥에서 자격을 확인한다 |
| macos / Notarize and staple DMG / `DMG 공증 결과: Invalid` | 바로 위에 Apple 의 공증 로그(JSON)가 찍힌다. `issues` 의 `message` 를 본다 |
| macos / Notarize and staple DMG / `DMG 공증 결과: unknown` | 제출 자체가 실패했다(자격·계약·네트워크). 바로 위 `notarytool` 의 오류를 본다 |
| windows·linux / Collect release files / `없다: …` | 번들 이름이 바뀌었다(`productName`·판). 이어진 `find` 출력으로 실제 이름을 보고 워크플로의 이름을 고친다 |
| publish / Verify update signatures / `키 ID 가 다르다` | `DESKTOP_TAURI_SIGNING_PRIVATE_KEY` 와 `tauri.conf.json` 의 `pubkey` 가 짝이 아니다. 보관해 둔 짝을 쓴다. **이미 릴리스한 적이 있으면 공개 키를 바꾸지 않는다** |
| publish / Verify update signatures / `서명에 적힌 판 … 이 … 이 아니다` | 빌드한 판과 태그 판이 다르다. 판 네 곳을 다시 본다 |
| publish / Publish release / `올라간 파일이 다르다` · 업로드 오류 | 릴리스는 **드래프트로 남는다**(공개되지 않고 `latest.json` 도 그대로). 「Re-run failed jobs」 — 남은 드래프트에 이어 올린다. 드래프트를 지우지 않아도 된다 |
| publish / Publish release / `이미 공개됐다` | 그 판은 이미 나갔다. 공개된 파일은 바꾸지 않는다 — 판을 올려 새로 낸다 |
| updater / Point the updater at this release | 판 릴리스는 공개됐는데 `latest.json` 을 못 갈았다. 그 실행의 「Re-run failed jobs」 — 이 잡만 다시 돈다(판 릴리스에서 `latest.json` 을 받아 올린다) |
| updater / `desktop-latest 가 이미 더 높은 판 … 을 가리킨다` | 오류가 아니다(알림). 낮은 판 태그가 높은 판보다 늦게 끝났다 — `desktop-latest` 는 높은 판에 그대로 둔다 |
| updater 가 「Canceled」 | 두 태그가 겹쳐 기다리던 이 잡이 더 늦은 실행에 밀렸다(같은 그룹 `desktop-release-updater` 는 하나씩 돌고, 기다리는 것은 하나만 남는다). 판 릴리스는 공개됐다 — `desktop-latest` 의 `latest.json` 의 `version` 이 가장 높은 판이 아니면 그 판 실행의 updater 를 「Re-run」 |
| 앱 / `업데이트를 설치하지 못했습니다. … Read-only file system` | 앱을 DMG 안이나 「다운로드」 폴더에서(격리된 채) 실행했다. 앱을 「응용 프로그램」 폴더로 옮겨 실행한다 |
| 앱 / `업데이트를 확인하지 못했습니다. …` | `desktop-latest` 릴리스나 그 `latest.json` 이 없다(첫 릴리스 전이거나 지웠다). 「바꾸면 안 되는 것」 |

공개되기 전에 실패한 실행은 사용자에게 아무 영향이 없다 — 「정식」 채널의 앱은 `desktop-latest` 의 `latest.json` 만 보고 그것은 판 릴리스가 공개된 뒤에만 바뀌며, 「시험」 채널의 앱은 드래프트를 건너뛴다.

## 바꾸면 안 되는 것

- **앱 식별자 `com.develma.dodok`**(`tauri.conf.json` 의 `identifier`). 바꾸면 업데이트가 다른 앱으로 보이고, 식별자에 묶인 것 — `~/Library/WebKit`·`~/Library/Caches` 의 로그인 쿠키·저장소, 알림 허용 — 이 새 앱으로 이어지지 않아 모두 다시 로그인한다.
- **업데이트 서명 키**(「업데이트 서명 키」).
- **업데이트 자리** — 「정식」 채널의 앱은 `https://github.com/jang2162/dodok.chat/releases/download/desktop-latest/latest.json` 을 본다(`tauri.conf.json` 의 `plugins.updater.endpoints`). **릴리스 `desktop-latest` 와 그 태그를 지우거나 옮기지 않는다.** 저장소 이름·소유자를 바꾸면 이 주소도 함께 바꿔야 하고, 옛 앱은 옛 주소를 계속 본다. `releases/latest` 로 두지 않는 까닭: 같은 저장소의 러너·플러그인 릴리스가 「Latest」 가 될 수 있다.
- **실행 파일 이름 `dodok`**(`tauri.conf.json` 의 `mainBinaryName`)과 **릴리스 파일 이름 꼴**(`dodok_<판>_<플랫폼>…`) — 워크플로의 「Find artifacts」·「Collect release files」·`latest.json` 이 이 이름을 쓴다. `productName` 을 바꾸면 번들 이름이 함께 바뀌므로 그 단계들의 이름도 고친다.
- **entitlements 를 두지 않는다**(`bundle.macOS.entitlements` 없음). hardened runtime 아래에서 앱은 entitlement 없이 뜬다 — 샌드박스 앱이 아니고, 페이지의 JavaScript 는 WebKit 의 별도 프로세스가 돌린다. 서명된 앱에서 막히는 동작이 생기면 그 거절(`log show --last 5m --predicate 'process == "dodok"'`)을 푸는 것 하나만 더한다.

## 참고

- Tauri: [macOS 코드 서명](https://v2.tauri.app/distribute/sign/macos/), [업데이터](https://v2.tauri.app/plugin/updater/), [Windows 설치본](https://v2.tauri.app/distribute/windows-installer/)
- Apple: [Developer ID](https://developer.apple.com/developer-id/), [공증](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)
- 설계: `docs/superpowers/specs/2026-12-17-desktop-app-design.md` 「빌드·배포」 절
