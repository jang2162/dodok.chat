---
load: reference
when: "npm 패키지의 새 버전을 내거나, 게시가 실패·지연돼 복구할 때"
---

# npm 릴리스

`github-release` 의 「릴리스 절차」 를 따르고, npm 에서는 아래를 더한다.

## 버전을 올릴 때 CHANGELOG 와 역의존 패키지를 같은 커밋에 올린다

1. `Unreleased` 절을 `X.Y.Z` 절로 옮긴다(Keep a Changelog).
2. 모노레포면 올린 패키지에 기대는 패키지도 버전을 올린다(「게시 잡」 의 순서 절).
3. 버전을 글자로 품은 파일(테스트 단언, `VERSION` 상수, 번들에 박히는 문자열)을 함께 올린다.

- **Why:** CHANGELOG 를 안 옮기면 게시본의 기록이 `Unreleased` 에 섞여 어느 항목이 어느 버전인지 가를 수 없다. 테스트의 버전 단언 하나를 빠뜨려 릴리스가 두 번 연달아 죽은 일이 있다.
- **How to apply:** 가능하면 테스트가 상수 대신 `package.json` 을 읽게 바꿔 이 종류의 실패를 없앤다.

## 게시 잡에도 PR CI 와 같은 의존성 설치를 둔다

- **Why:** 게시 잡이 devDependency 를 깔지 않아, 실제 도구를 부르는 테스트가 태그 실행에서만 죽은 일이 있다. PR CI 는 초록이었다.
- **How to apply:** `pnpm install --frozen-lockfile` 을 둔다. 검증을 재사용 CI 워크플로(`workflow_call`)로 부르면 저절로 같아진다.

## 게시 직후 「안 보인다」 를 실패로 읽고 다시 게시하지 않는다

- **Why:** 레지스트리 반영에는 보통 2~6분 걸리고, 그동안 옛 `latest` 가 정상 응답으로 나온다. 다시 게시하면 「이미 있는 버전」 으로 죽기만 하고, 그 빨간 실행이 성공한 게시를 실패로 보이게 한다.
- **How to apply:** 설치 확인은 버전을 고정한다(`pnpm add <패키지>@<버전>`). 버전 없이 볼 때는 `npm view <패키지> dist-tags.latest` 가 바뀔 때까지 기다린다.

## 게시된 버전은 되돌리지 않고 다음 버전으로 고친다

```bash
npm deprecate <패키지>@<버전> "<사유>. <다음 버전>을 쓴다"
```

- **Why:** 게시 72시간 뒤에는 unpublish 조건이 까다롭고, 내려도 **같은 버전 번호는 다시 쓸 수 없다**(「You cannot publish over the previously published versions」).
- **How to apply:** 고친 버전을 내고 문제 버전을 deprecate 한다. 게시 **전에** 죽었으면 `github-release` 의 실패 복구 표대로 같은 태그를 다시 단다.

## 같은 버전을 CI 와 손으로 함께 올리지 않는다

- **Why:** 사람이 손으로 올리고 16초 뒤 같은 태그의 CI 가 「cannot publish over the previously published versions」 로 죽은 일이 있다.
- **How to apply:** 손 게시는 첫 버전에만 한다(`SETUP.md` 5). 손으로 올린 버전의 태그 실행은 다시 돌리지 않는다. 그 밖의 손 게시는 `--dry-run` 만 한다.
