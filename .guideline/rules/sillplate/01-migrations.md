---
load: reference
when: "DB 마이그레이션을 쓰거나 고치거나 적용·배포할 때, 또는 서비스의 마이그레이션 도구를 정하거나 설정할 때"
---

# 마이그레이션

core 의 마이그레이션이 먼저, 서비스의 것이 다음이다. 정본은 [ADR-0005](https://github.com/jang2162/sillplate/blob/main/docs/adr/0005-db-migrations.md) 다.

## 배포한 마이그레이션은 고치지 않고 새로 더한다

되돌리는(down) 마이그레이션도 만들지 않는다. 틀렸으면 고치는 마이그레이션을 새로 낸다.

- **Why:** core 는 체크섬으로 바뀐 파일을 거부하지만, 서비스 쪽은 그 도구가 보는 만큼만 본다. Kysely 의 `Migrator` 는 이름과 순서만 본다. 고친 내용이 새 DB 에만 들어가고 운영 DB 에는 안 들어가, 오류 없이 스키마가 갈라진다.
- **How to apply:** 이름 바꾸기, 삭제, `NOT NULL` 추가는 릴리스를 나눈다. 새 스키마에서 직전 릴리스의 코드도 돌아야 한다(ADR-0005 「무중단을 위한 두 단계 변경」).

## 서비스의 도구는 `public` 스키마만 관리하게 한다

- **Why:** 스키마를 비교하는 도구는 `core` 를 모르는 테이블로 보고 지우려 한다. drizzle-kit 은 필터가 없으면 `core.schema_migrations` 와 `core.db_mode` 를 지우는 SQL 을 만든다.
- **How to apply:** drizzle-kit 은 `schemaFilter: ['public']`, Kysely 는 `migrationTableSchema: 'public'` 을 준다. 뒤의 값은 한 번 정하면 바꾸지 않는다. 도구가 만든 SQL 에 `core` 를 고치는 문장이 있으면 적용하지 않는다.

## 서비스 마이그레이션은 `service` 훅으로 잇고 `pending` 이 맞는 수를 내는지 시험한다

- **Why:** `ServiceMigrator` 의 `pending` 은 `@sillplate/db` 0.2.0 부터 필수다. 틀린 수를 돌려주면 서비스 마이그레이션이 적용되지 않은 채 앱이 뜬다. `/ready` 의 `dbReadiness` 도 `service` 를 주지 않으면 core 만 본다.
- **How to apply:** 서비스 마이그레이션 하나를 남긴 DB 에서 앱이 시작을 거부하는지 본다. `/ready` 는 `dbReadiness(pool, sources, { service })` 로 서비스의 남은 마이그레이션까지 보게 한다(`@sillplate/db` 0.2.1 부터).

## 앞 버전으로 되돌릴 때는 `migrate` 를 건너뛰고 앱만 띄운다

- **Why:** 앱은 모르는 core 마이그레이션이 적용된 DB 에서도 뜨지만 `migrate` 는 거부한다. Kysely 의 `Migrator` 도 모르는 서비스 마이그레이션이 있으면 거부한다. `migrate` 를 먼저 돌리는 배포는 그 자리에서 멈춘다.
- **How to apply:** 바로 앞 릴리스까지만 되돌린다. 두 릴리스 이상이면 앱은 떠도 맞는다는 보장이 없다.

## 첫 `migrate` 는 DB 모드를 정하므로 로그인을 정한 뒤에 돌린다

슈퍼유저이거나, `app_owner`·`app_user`·`app_system` 이 이미 있고 셋으로 모두 `SET ROLE` 할 수 있으면 `roles`, 아니면 `single` 이 된다.

- **Why:** 모드는 첫 실행에서 `core.db_mode` 에 적히고 다시 정하지 않는다. 테이블의 정책도 그 모드로 만들어진다. 임시로 고른 로그인이 약한 쪽(`single`)을 굳힌다.
- **How to apply:** 새 DB 에 돌린 직후 `<서비스> migrate status` 로 모드를 본다. `single` 은 역할을 만들 수 없는 관리형 DB 에서만 받아들인다.
