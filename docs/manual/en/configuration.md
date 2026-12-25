# Configuration

Look up the server settings. For the person who installs and runs the dodok server.

Settings live in `.env` at the root of the repository. `docker compose` reads this file. Run `docker compose up -d` after a change.

Connections to OpenClaw Gateways and runners are not set here. Add them in the app: [Connect an OpenClaw Gateway](how-to/connect-openclaw.md), [Connect a runner](how-to/connect-a-runner.md).

> [!WARNING]
> `.env` holds secrets. Do not commit it, and limit who can read it (`chmod 600 .env`).

## Required

`docker compose` stops before it builds if one of these is empty.

| Key | Type | Description |
| --- | --- | --- |
| `PUBLIC_URL` | URL | The exact address people open in the browser, for example `https://chat.example.com`. No slash at the end |
| `LOCAL_AUTH_TOKEN` | Text, 16 characters or more | The owner's sign-in token. Changing it signs the owner out |
| `AUTH_SECRET` | Text, 32 characters or more | The secret that signs sessions |
| `POSTGRES_PASSWORD` | Text | The database password. It is stored in the database on the first start, so changing it here alone locks the server out. Put it in single quotes if it contains `$` or `#` |
| `SECRET_ENCRYPTION_KEYS` | `name:base64` of 32 bytes | The key that encrypts Gateway tokens and MCP secrets. Keep a copy outside the server. Without it you have to enter those values again |

## Network

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `TRUST_PROXY` | IP addresses or CIDR ranges, separated by commas | Empty (trust nobody) | The address of your reverse proxy, for example `172.20.0.2/32`. Set it when the server is behind a proxy. `true` is not accepted |
| `DODOK_HTTP_PORT` | Number | `3000` | The port on the host. It listens on `127.0.0.1` only |
| `DODOK_PROXY_NETWORK` | Text | Empty | The Docker network you share with a proxy that runs in a container |
| `DODOK_BRIDGE_URL` | URL | `PUBLIC_URL` with `wss://` and `/bridge` | The address that OpenClaw plugins connect to |

## Workspace

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `DODOK_WORKSPACE_NAME` | Text | `dodok` | The workspace name, used when the database is first created |
| `OWNER_HANDLE` | Text, 2 to 32 characters | `owner` | The owner's handle |
| `TZ` | IANA time zone | `UTC` | Decides when a day starts for daily run limits, for example `Asia/Seoul` |
| `LOG_LEVEL` | `fatal`, `error`, `warn`, `info`, `debug`, `trace` | `info` | How much the server logs |

## Push notifications

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `DODOK_VAPID_SUBJECT` | `mailto:` or `https:` URL | `mailto:dodok@localhost` | A real contact address. Apple devices do not receive notifications with the default |
| `DODOK_VAPID_PUBLIC_KEY`, `DODOK_VAPID_PRIVATE_KEY` | Text | Created on first start | The key pair. Changing it cancels every device's subscription |

## File storage

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `STORAGE_DRIVER` | `fs` or `s3` | `fs` | Where attachments are stored. Existing files are not moved when you change it |
| `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Text | Empty | Required with `s3` |
| `S3_ENDPOINT` | URL | AWS | The address of another S3-compatible service |
| `DODOK_S3_PREFIX` | Text | Empty | A folder name in front of every object |
| `S3_FORCE_PATH_STYLE` | `true` or `false` | `false` | MinIO usually needs `true` |

Leave `HOST`, `PORT`, `DODOK_DATA_DIR`, `DODOK_DB_PATH`, and `DODOK_ATTACHMENTS_DIR` empty. The container sets its own values for the first three, and the defaults of the other two keep your data in the Docker volume.

## Next

- [Getting started](getting-started.md)
- [Troubleshooting](troubleshooting.md)
