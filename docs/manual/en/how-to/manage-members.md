# Manage members

Invite people, change their roles, and deactivate accounts. For the owner and admins.

Open **설정** (Settings), then the **멤버** (Members) tab.

## Invite someone

1. Select **초대** (Invite) and choose a role.
2. Select **링크 만들기** (Create link) and copy the link.
3. Send the link to the person.

The link is shown once, works once, and expires after 7 days. If you lose it, select **폐기** (Revoke) under **대기 중인 초대** (Pending invites) and create a new one.

Only the owner can invite admins.

## Reset a password

1. On the person's row, select **재설정 링크** (Reset link), then **링크 만들기** (Create link).
2. Send the link to the person.

A new link cancels the previous one. Admins can do this for members. The owner can do it for everyone except the owner account.

The person chooses a new password and is signed out everywhere. If they use two-factor authentication, they still need their code or passkey to sign in.

If you are the owner and cannot sign in, create a link on the server:

```bash
docker compose exec app dodok-server admin reset-link <USERNAME>
```

## Reset two-factor authentication

The **2단계 인증** (Two-factor authentication) column shows who uses it. Only the owner can reset it. Do this only for a person who lost both their devices and their recovery codes.

1. On the person's row, select **재설정 링크** (Reset link).
2. Select **2단계 인증도 초기화** (Also reset two-factor authentication), then **링크 만들기** (Create link).
3. Send the link to the person.

When they use the link, their authenticator app, passkeys, and recovery codes are removed.

## Require two-factor authentication

Run this on the server:

```bash
docker compose exec app dodok-server admin sign-in-policy password-and-second-factor
```

Everyone who signed in without two-factor authentication is signed out. The command lists the people who have not registered yet. Ask them to sign in and register right away, because until then anyone who knows their password could register first. To go back, use `password`.

## Change a role

The owner can switch a person between **관리자** (Admin) and **멤버** (Member) on their row. When an admin becomes a member, their unused invite and reset links stop working.

See [Roles](../reference.md#roles) for what each role can do.

## Deactivate an account

Select **비활성화** (Deactivate) on the person's row and confirm.

- The person is signed out and cannot sign in.
- Their messages, role, and channels stay.
- Links and MCP tokens they created stop working.

To bring the account back, expand **비활성 멤버** (Inactive members) and select **활성화** (Reactivate).

## Next

- [Manage channels](manage-channels.md)
- [Reference](../reference.md)
