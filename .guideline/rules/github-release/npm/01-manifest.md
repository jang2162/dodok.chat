---
load: reference
when: "게시할 package.json(name·files·publishConfig·exports·prepack)을 쓰거나 고칠 때"
---

# 매니페스트

## 스코프 패키지는 `publishConfig.access: "public"` 을 두고, `publishConfig.registry` 는 두지 않는다

```json
"publishConfig": { "access": "public" }
```

- **Why:** 스코프 패키지의 기본 공개 범위는 restricted 라 무료 조직에서는 거절된다. CI 의 `--access public` 과 겹치지만, 이 필드는 **손 게시까지** 막는다. `publishConfig.registry` 는 `.npmrc` 를 이기고 pnpm 에서는 `--registry` 까지 이겨서(npm 은 CLI 플래그가 이긴다), 한번 박히면 다른 곳으로 게시하려는 설정이 조용히 무시된다.
- **How to apply:** 테스트로 매니페스트를 지킨다 — `access`, `repository.url`, `files` 가 기대값인지.

## 게시하지 않을 워크스페이스 패키지에는 `"private": true` 를 둔다

- **Why:** 게시 대상을 「private 가 아닌 패키지 전부」 로 고르는 스크립트에서, 표시 없는 내부 패키지를 게시하려다 trusted publisher 가 없어 릴리스가 죽는다. 손 게시에서는 거꾸로 내부 패키지가 공개로 나간다.
- **How to apply:** 테스트 지원·예제·앱 패키지에 단다.

## `files` 는 화이트리스트로 쓰고, 패키지 밖 파일은 사본으로 넣는다

```json
"files": ["dist"]
```

- **Why:** npm 은 패키지 디렉터리 밖을 팩하지 않는다. `"../../LICENSE"` 를 적어도 들어가지 않는다. `files` 없이 두면 테스트·소스·설정이 실리거나, `.npmignore` 와 겹쳐 무엇이 실리는지 알기 어렵다.
- **How to apply:** 루트 LICENSE 는 `pnpm pack` 이 패키지에 없을 때 넣어 준다. `npm pack` 을 쓰거나 다른 문서를 실으면 패키지 안에 사본을 커밋하고 CI 에서 `cmp LICENSE packages/<패키지>/LICENSE` 로 어긋남을 잡는다. 실리는 문서(README, CHANGELOG)에서 저장소 안 경로를 상대 링크로 쓰지 않는다 — 소비처의 `node_modules` 에서 죽은 링크가 된다. 저장소 절대 URL 로 쓴다.

## 저장소 안에서만 쓰는 `exports` 조건은 `publishConfig.exports` 로 덮는다

```json
"exports": { ".": { "development": "./src/index.ts", "types": "./dist/index.d.ts", "import": "./dist/index.js" } },
"publishConfig": { "access": "public", "exports": { ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" } } }
```

- **Why:** tarball 에는 `src` 가 없다. 소비처가 `development` 조건을 켜면 없는 파일로 가서 설치한 쪽에서만 깨진다. pnpm 의 pack 은 `publishConfig.exports` 로 덮어써 준다.
- **How to apply:** 팩한 tarball 의 `package/package.json` 을 열어 `exports` 가 `dist` 만 가리키는지 본다. 조건 이름이 저장소 고유의 것이라 소비처가 켤 일이 없으면 남겨도 된다.

## 어느 경로로 게시하든 도는 검사를 `prepack` 에 둔다

```json
"scripts": { "prepack": "pnpm build && node scripts/check-pack.mjs" }
```

검사할 것: `files` 의 산출물이 실제로 있다, 실행 파일이면 shebang 이 있다, 번들 안 버전 문자열이 `version` 과 같다, `dependencies` 에 `workspace:` 가 없다.

- **Why:** CI 가드는 CI 안에서만 돈다. 손으로 팩했더니 빌드 산출물 디렉터리가 통째로 빠진 tarball 이 **조용히 성공**한 일이 있다(파일 26개, 그 디렉터리 0개). 빌드를 먼저 하지 않으면 빈 `dist` 나 낡은 `dist` 가 나간다.
- **How to apply:** `prepublishOnly` 에만 두지 않는다 — `pnpm pack` 도 `npm publish <tgz>` 도 그것을 부르지 않아, 팩과 게시를 나눈 경로에서 검사가 통째로 빠진다. 앞 잡의 빌드 산출물을 받아 팩하면 `prepack` 에서 다시 빌드하지 말고 산출물이 있는지만 검사한다. CI 의 팩·게시 명령에 `--ignore-scripts` 를 붙이지 않는다 — 그 잡에서만 이 그물이 사라진다. CI 가드와 겹쳐도 겹치는 편이 낫다.

## 공개 `.d.ts` 가 import 하는 패키지의 타입은 `dependencies` 에 둔다

- **Why:** `@types/*` 가 `devDependencies` 에 있으면 소비처에 깔리지 않아 `skipLibCheck: false` 에서 TS7016 이 난다. 저장소 안에서는 보이지 않아, 그대로 나갔다가 다음 버전으로 고친 일이 있다.
- **How to apply:** 저장소 밖 빈 폴더에 **그 패키지 하나만** 설치하고 `skipLibCheck: false` 로 타입 검사를 한다. 다른 패키지와 함께 깔면 끌어올려진 타입 때문에 우연히 통과한다.
