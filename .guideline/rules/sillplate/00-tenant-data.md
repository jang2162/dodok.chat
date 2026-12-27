---
load: reference
when: "조직(테넌트) 데이터를 읽고 쓰는 쿼리·테이블·라우트를 만들거나 고칠 때, 또는 앱이 DB 에 접속하는 사용자를 정할 때"
---

# 조직 데이터 격리

정본은 [ADR-0002](https://github.com/jang2162/sillplate/blob/main/docs/adr/0002-tenant-and-permission-model.md) 「행 수준 보안(RLS)」 이다. 여기에는 어겨도 오류가 나지 않는 것만 적는다.

## 조직 데이터는 `withTenant` 의 콜백이 받은 `trx` 로만 읽고 쓴다

콜백 밖의 `db` 나 `pool` 로 조직 테이블을 부르지 않는다. **콜백 안에서도 바깥의 `db` 를 쓰지 않는다.**

- **Why:** 역할과 `app.org_id` 는 `withTenant` 가 연 트랜잭션에서만 바뀐다. 밖에서 부른 조회는 접속 사용자가 슈퍼유저면 **모든 조직의 행**을 오류 없이 낸다. `single` 모드에서는 0건이고 이것도 오류가 아니다. `core.grant_app_login` 으로 만든 앱 로그인으로 접속해야 권한 오류로 드러난다.
- **How to apply:**
  - `withTenant` 는 받은 `orgId` 를 그대로 믿는다. 요청이 보낸 값이 아니라 멤버십을 확인한 조직의 값을 넘긴다.
  - 모드 인자에는 `getDbMode(pool)` 로 읽은 값을 넘긴다. `'roles'` 나 `'single'` 을 코드에 박지 않는다.
  - `withSystem` 은 조직을 가로지르는 작업(삭제 작업, 집계)에만 쓴다. 조회가 비었다고 `withSystem` 으로 바꾸지 않는다. `withTenant` 를 빠뜨렸는지부터 본다.
  - 서비스 코드에서 `app.org_id`, `app.system`, `SET ROLE`, `RESET ROLE` 을 직접 쓰지 않는다.

## 격리 시험은 조직 둘의 행을 넣고 한다

- **Why:** `@sillplate/testing` 의 `startPostgres` 는 슈퍼유저로 접속한다. `withTenant` 를 빠뜨린 쿼리도 값을 내고, 조직이 하나뿐인 시험에서는 그 값이 맞아 보인다.
- **How to apply:**
  - 앱은 `@sillplate/testing` 의 `createTestAppLogin` 이 준 URL 로 띄운다. `withTenant` 를 빠뜨린 쿼리가 권한 오류로 드러난다. 이것은 `roles` 모드에서만 된다.
  - 조직 A 와 B 의 행을 넣고, A 의 요청으로 B 의 행을 읽기·수정·삭제할 수 없는지 라우트까지 불러 본다. 조직 테이블이나 라우트를 추가하는 커밋에 함께 넣는다.

## 운영의 앱은 슈퍼유저가 아닌 로그인으로 띄운다

sillplate 의 Compose 템플릿은 `migrate` 와 `grant` 만 `postgres` 슈퍼유저로 접속하고, `app` 은 `grant` 가 만든 권한이 적은 로그인(`service_app`)으로 접속한다. 비밀번호는 `POSTGRES_PASSWORD` 하나다. 이 구성을 바꾸지 않는다.

- **Why:** 슈퍼유저와 `BYPASSRLS` 역할은 `FORCE ROW LEVEL SECURITY` 도 무시한다. `withTenant` 를 빠뜨린 쿼리 하나가 모든 조직을 연다.
- **How to apply:** 로그인을 만들고 권한을 주는 일은 `@sillplate/db` 의 `grantAppLogin` 으로 한다. 순서는 sillplate 의 `templates/README.md` 「앱 전용 DB 로그인」 을 따른다.
  - 서비스 마이그레이션의 기록 테이블(`public.kysely_migration` 등)의 `SELECT` 와, 로그인·세션처럼 조직과 무관한 테이블의 권한은 `grants` 에 적는다. 앞의 것이 없으면 앱이 뜨지 않는다.
  - 앱의 `DATABASE_URL` 로 접속해 확인한다. `false` 여야 한다.

  ```sql
  SELECT rolsuper OR rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user;
  ```

## 조직 테이블은 만드는 마이그레이션에서 `core.enable_tenant_rls` 까지 부른다

`org_id uuid NOT NULL` 을 두고, 인덱스와 고유 제약은 `org_id` 로 시작한다.

```sql
SELECT core.enable_tenant_rls('public.<테이블>');
```

- **Why:** 빠뜨린 테이블에는 정책이 없다. `single` 모드에서는 `withTenant` 안에서 읽어도 모든 조직의 행이 나온다(`roles` 모드에서는 권한 오류로 드러난다).
- **How to apply:** 마이그레이션을 다 적용한 DB 에서 아래 결과가 0건인지 보는 시험을 둔다.

  ```sql
  SELECT c.table_name FROM information_schema.columns c
  WHERE c.table_schema = 'public' AND c.column_name = 'org_id'
    AND NOT EXISTS (
      SELECT 1 FROM pg_policies p
      WHERE p.schemaname = 'public' AND p.tablename = c.table_name AND p.policyname = 'tenant_isolation'
    );
  ```

## 이미 데이터가 있는 테이블은 두 릴리스로 나눠 바꾼다

| 릴리스 | 하는 일 |
| --- | --- |
| 첫째 | `org_id` 를 기본 조직을 기본값으로 추가하고, `org_id` 로 시작하는 고유 인덱스를 옛것 옆에 만들고, `core.grant_tenant_access` 를 부른다. 코드의 모든 쿼리를 `withTenant` 로 옮긴다 |
| 둘째 | 기본값과 옛 제약을 없애고 `NOT NULL`, `(org_id, 부모_id)` 외래 키, `core.enable_tenant_rls` 를 건다 |

- **Why:** 한 번에 하면 앞 릴리스의 코드가 새 스키마에서 돌지 않아 되돌릴 수 없다. 권한을 먼저 주지 않으면 옮긴 쿼리가 모두 권한 오류로 실패한다. 정본은 [ADR-0010](https://github.com/jang2162/sillplate/blob/main/docs/adr/0010-adopting-existing-services.md) 이다.
- **How to apply:**
  - 둘째 릴리스 전에는 `roles` 모드의 `withTenant` 안에서도 모든 조직의 행이 보인다. 그동안 두 번째 조직을 만들지 않는다. 위의 0건 시험은 둘째 릴리스부터 통과한다.
  - 부모 테이블의 `UNIQUE (org_id, id)` 는 첫째 릴리스에서 만든다. 없으면 둘째에서 외래 키를 걸 수 없다.
  - 첫째 릴리스의 `ON CONFLICT` 에는 대상을 적지 않는다. 옛 제약을 적으면 둘째가 그 제약을 없앤 뒤 되돌린 앱이 깨진다.
  - **행을 고치는 마이그레이션은 `core.enable_tenant_rls` 앞에 둔다.** `single` 모드에서는 그 뒤의 `UPDATE` 가 오류 없이 0행을 고친다.
  - 다른 DB 에서 옮겨 와 PostgreSQL 테이블이 모두 새것이면 나누지 않고 처음부터 `NOT NULL` 과 RLS 를 건다.

## 조직 라우트를 추가할 때마다 조직 확인이 걸렸는지 시험한다

조직 리소스는 `/api/v1/orgs/:orgSlug/<리소스>` 에 둔다. 확인을 거는 자리와 예약 경로를 검사하는 순서가 프레임워크마다 다르다.

| | 조직 확인 | 예약 경로 검사 |
| --- | --- | --- |
| Hono | **리소스마다** 서브앱을 만들어 그 안에 미들웨어를 건다. 조직 전체(`/api/v1/orgs/:orgSlug/*`)에 걸면 `checkRoutes` 가 거부한다 | `mountCore` 를 맨 먼저, `checkRoutes(app)` 를 라우트를 다 붙인 뒤에 부른다 |
| Fastify | prefix 플러그인 안의 `preHandler` 훅 하나 | `registerCore` 를 서비스 라우트보다 먼저 부른다 |

- **Why:** Hono 에서 미들웨어를 빠뜨린 리소스는 조직 확인 없이 열리고, 시작할 때도 아무 말이 없다. 순서를 틀리면 예약 경로 검사도 조용히 빠져, 나중에 core 가 쓸 경로를 서비스가 차지한다.
- **How to apply:** 라우트를 추가하는 커밋에 「멤버가 아닌 조직의 slug 로 부르면 404」 시험을 함께 넣는다. 이미 있는 로그인이 `/api/auth/*` 를 쓰면 `allowReserved` 에 적는다(Fastify 는 `registerCore`, Hono 는 `checkRoutes`).
