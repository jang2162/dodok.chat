# 아이콘

로고의 원본은 `assets/logo/` 의 SVG 다. 만든 그림은 손으로 고치지 않는다. 만드는 길이 둘이다.

| 만드는 것 | 원본 | 만드는 길 |
| --- | --- | --- |
| 브라우저 탭 `favicon-96x96.png` | `favicon.svg`(32px 이하 전용 마크) | mintage |
| 홈 화면(iOS) `apple-touch-icon-180x180.png` | `app-icon-square.svg`(모서리는 OS 가 깎는다) | mintage |
| 설치한 앱(PWA) `pwa-192x192.png`, `pwa-512x512.png` | `app-icon.svg` | mintage |
| 원형으로도 깎이는 `maskable-icon-512x512.png` | `app-icon-maskable.svg`(마크가 안전 원 안에 든다) | mintage |
| 웹의 `favicon.svg` 와 알림 배지, 데스크톱 앱, README | 위와 `mark-white`, `app-icon-macos`, `tray-template` | `pnpm icons`(`scripts/build-icons.ts`) |

데스크톱 앱의 아이콘은 mintage 로 만들지 않는다. `.icns` 와 앱용 `.ico` 를 만들지 못한다.

## 원본을 고쳤을 때

둘 다 돌리고 원본, 그림, `mintage-lock.json` 을 함께 커밋한다. 토큰은 셸의 `MINTAGE_TOKEN` 으로 준다.

```bash
pnpm icons
pnpm exec mintage sync     # 바뀐 원본을 올리고 다시 받는다
pnpm exec mintage status   # 0 이면 최신이다
```

- **빌드, 훅, CI 는 mintage 서버(`mintage.json` 의 `server`)를 부르지 않는다.** 커밋된 그림만 쓴다. `sync` 를 `build`, `prepare`, `Dockerfile` 에 넣지 않는다.
- **`apps/web/brand/favicon/` 에서는 `favicon-96x96.png` 만 낸다**(`apps/web/build/favicon.ts`). 묶음은 원본을 하나만 받아 그 안의 큰 아이콘도 작은 크기 전용 마크이고, `site.webmanifest` 의 이름은 `MyWebSite` 다.
- **`/favicon.ico` 는 내지 않는다.** 아이콘을 적지 않은 화면에서도 브라우저가 그 주소를 찾으므로, 링크로 공개한 문서(`/p/`)의 탭에 앱의 아이콘이 붙을 수 있다.
- 틀의 정본은 `apps/web/brand/icon-template.json` 이다. 고쳤으면 `pnpm exec mintage template put icon apps/web/brand/icon-template.json` 으로 올린다. 크기와 원본을 잇는 프로필은 서버에 있다(`pnpm exec mintage config get`).
