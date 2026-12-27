# sillplate 세팅

순서와 코드는 [서비스 시작 가이드](https://github.com/jang2162/sillplate/blob/main/docs/guides/service-setup.md)를 따른다. 여기에는 확인할 것과 가이드에 없는 것만 적는다.

## 확인

- Node.js 24 이상, PostgreSQL 16 이상이고 `package.json` 이 `"type": "module"` 이다.
- `pnpm why @sillplate/config` 의 버전이 하나다.
- `<서비스> config check`, `migrate`, `migrate status`, `serve` 가 있다. 배포 템플릿이 이 명령을 가정한다.
- 새 DB 에 `migrate` 를 돌리면 `migrate status` 의 DB 모드가 `roles` 다.
- 조직 둘로 하는 격리 시험이 있고, 앱을 `createTestAppLogin` 의 로그인으로 띄운다(→ `00-tenant-data.md`).
- `customConditions` 와 `node --conditions` 에 `@sillplate/source` 가 없다. 배포본에는 그 소스가 없다.

## 세팅

1. 웹 프레임워크(Fastify 5 나 Hono 4)와 서비스의 마이그레이션 도구를 정한다. 이미 쓰는 것이 있으면 그대로 둔다. core 는 이 선택과 상관없이 동작한다.
2. 새 저장소면 가이드를 위에서부터 따른다.
3. 이미 있는 서버면 가이드가 그대로 맞지 않는다. 설정, 텔레메트리, 마이그레이션, HTTP 로 나눠 무엇이 바뀌는지 적고 사용자에게 보인 뒤 시작한다. 기존 데이터의 조직은 `03-core-scope.md` 「조직 기능이 나오기 전에는 기본 조직 하나를 쓴다」 를, 테이블을 바꾸는 순서는 `00-tenant-data.md` 「이미 데이터가 있는 테이블은 두 릴리스로 나눠 바꾼다」 를 따른다. 로그인은 core 의 인증이 나올 때까지 지금 것을 그대로 둔다.
4. 배포 템플릿(`templates/service/`)을 복사했으면 운영에 올리기 전에 DB 로그인을 정한다(→ `00-tenant-data.md` 「운영의 앱은 슈퍼유저가 아닌 로그인으로 띄운다」).
