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

The owner's password is the server's `LOCAL_AUTH_TOKEN`. Change it in `.env` on the server.

## Change a role

The owner can switch a person between **관리자** (Admin) and **멤버** (Member) on their row. When an admin becomes a member, their unused invite and reset links stop working.

See [Roles](../reference.md#roles) for what each role can do.

## Deactivate an account

Select **비활성화** (Deactivate) on the person's row and confirm.

- The person is signed out and cannot sign in.
- Their messages, role, and channels stay.
- Links and MCP tokens they created stop working.

To bring the account back, expand **비활성 멤버** (Inactive members) and select **다시 활성화** (Reactivate).

## Next

- [Manage channels](manage-channels.md)
- [Reference](../reference.md)
