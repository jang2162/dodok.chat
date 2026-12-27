---
load: reference
when: "아이콘·파비콘·Open Graph 이미지·README 그림·스토어 스크린샷을 만들거나 바꿀 때, 또는 mintage 로 받은 파일을 고치려 할 때"
---

# mintage 로 그림 만들기

명령과 설정 필드는 `<서버 주소>/llms.txt` 를 먼저 읽는다. 서버 주소는 `mintage.json` 의 `server` 다.

## 받은 그림은 고치지 않고 원본이나 서버 설정을 고쳐 다시 받는다

| 바꿀 것 | 고치는 곳 |
| --- | --- |
| 로고, 화면 캡처 | 저장소의 원본(`mintage.json` 의 `sources`) |
| 문구, 색, 언어, 프로필 | 서버의 설정. `mintage config get --out <파일>` 로 받아 고치고 `mintage config set <파일>` |
| 받을 자리 | `mintage.json` 의 `outputs` |

고친 뒤 `pnpm exec mintage sync` 로 받고, 받은 파일을 `mintage.json`, `mintage-lock.json` 과 함께 커밋한다.

- **Why:** 받은 파일을 손으로 고치면 서버에 새 버전이 생길 때까지 그대로 남아 있다가, 다음 `pull` 이나 `sync` 가 덮는다.
- **How to apply:**
  - 끝나면 `pnpm exec mintage status` 가 `0` 인지 본다. 원본을 올리기 전에 설정을 저장하면 `failed` 가 나오는데 정상이다. `sync` 뒤에도 남으면 고친다.
  - `config get` 으로 받은 파일은 커밋하지 않는다. 정본은 서버다. 안의 `version` 은 고치지 않는다. 그사이 남이 바꾼 설정을 덮지 않게 막는 값이다.
  - 바뀐 그림은 열어서 눈으로 본다.
  - `config get --out` 과 `config set` 의 파일은 저장소 안에 있어야 한다. 커밋되지 않게 `.gitignore` 에 있는 자리를 쓴다.
  - 받은 파일의 폴더와 `mintage-lock.json` 을 포매터에서 뺀다. 포매터가 고치면 `mintage status` 가 손댄 파일로 본다.

## 템플릿은 저장소의 파일과 웹 편집기 가운데 한 곳에서만 고친다

- **Why:** `mintage template put` 은 서버의 현재 버전을 묻지 않고 덮는다. 사람이 웹 편집기에서 고친 것이 경고 없이 밀려난다.
- **How to apply:** 템플릿 JSON 이 저장소에 있으면 저장소가 정본이다. 없으면 웹이 정본이니 `template put` 을 쓰지 않는다. 꼭 올려야 하면 `--if-version <버전>` 을 준다. 밀려난 버전은 서버의 이력에 남아 있어 되돌릴 수 있다.

## `custom/<이름>` 프리셋은 고치지 않는다

- **Why:** 그 서버의 모든 프로젝트가 함께 쓴다. 고치면 다른 프로젝트의 그림까지 다시 만들어진다.
- **How to apply:** 이 프로젝트에만 필요한 크기는 내장 프리셋 `custom` 에 `size` 와 `template` 을 주어 만든다.

## 앱 번들 아이콘은 1024px PNG 까지만 만들고, 나머지는 앱의 도구에 맡긴다

만드는 것은 PNG, JPEG 와 파비콘 묶음뿐이다. 아래는 만들지 못한다.

| 필요한 것 | 어떻게 |
| --- | --- |
| macOS `.icns`, Windows 앱용 `.ico` | `logo` 프리셋의 `logo-1024.png` 를 앱의 아이콘 도구에 넘긴다. Tauri 는 `tauri icon <파일>` |
| 안드로이드 아이콘(mipmap, adaptive), iOS AppIcon 묶음 | 위와 같다 |
| WebP, SVG 출력 | 다른 도구로 바꾼다 |

- **Why:** 파비콘 묶음의 `favicon.ico` 는 16, 32, 48px 뿐이다. 앱 아이콘으로 쓰면 크게 보이는 자리에서 흐려진다. 오류는 없다.
- **How to apply:** 앱의 도구가 만든 파일도 커밋한다. 원본 로고가 바뀌면 `sync` 뒤에 그 도구를 다시 돌린다.

## 작은 크기 전용 로고가 있으면 앱 아이콘은 파비콘 묶음에서 쓰지 않고 따로 만든다

- **Why:** `favicon` 프리셋은 원본을 하나만 받는다. 작은 마크를 주면 묶음 안의 `apple-touch-icon.png` 와 `web-app-manifest-*.png` 도 그 마크로 그려져, 홈 화면 아이콘에서 세부가 빠진다. 오류는 없다.
- **How to apply:** 묶음에서는 `favicon.ico` 와 `favicon-96x96.png` 만 앱에 잇는다. 180, 192, 512px 은 `custom` 프리셋에 앱 아이콘 원본을 주어 만든다. iOS 용 180px 은 모서리를 깎지 않은 원본을 쓴다.

## 파비콘 묶음의 `site.webmanifest` 는 쓰지 않고 앱의 것을 따로 둔다

- **Why:** 0.2.0 까지는 이름을 `MyWebSite`, 짧은 이름을 `MySite` 로 박아 내고 바꾸는 설정이 없다. 그대로 이으면 홈 화면에 더한 앱의 이름이 `MySite` 가 된다. 손으로 고친 것은 다음에 덮인다.
- **How to apply:** 앱의 매니페스트를 다른 파일 이름으로 두고 `<link rel="manifest">` 를 그쪽으로 잇는다. `favicon.html` 의 태그는 경로가 모두 `/` 에서 시작하므로, 하위 경로에서 내는 앱이면 고쳐서 넣는다.
