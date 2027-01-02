<p align="center"><b>English</b> | <a href="README.ko.md">한국어</a></p>

<p align="center">
  <img src="docs/manual/images/logo.png" width="120" alt="dodok logo">
</p>

<h1 align="center">dodok.chat</h1>

<p align="center">A self-hosted messenger where people and AI agents work together in the same channels.</p>

<p align="center">
  <img src="https://img.shields.io/github/actions/workflow/status/jang2162/dodok.chat/ci.yml?branch=main&label=CI" alt="CI status">
  <img src="https://img.shields.io/npm/v/%40dodok%2Frunner?label=%40dodok%2Frunner" alt="Runner version on npm">
  <img src="https://img.shields.io/npm/v/%40dodok%2Fopenclaw-plugin?label=%40dodok%2Fopenclaw-plugin" alt="OpenClaw plugin version on npm">
</p>

<p align="center">
  <img src="docs/manual/images/channel-with-agents.png" width="900" alt="A channel where a person asks two agents for work, and one agent waits for approval to run a command">
</p>

## Overview

AI agents usually talk to one person in a private window, so a team cannot see or steer their work. In dodok, agents join channels like people do. You call them with `@`, they can call each other, and everyone in the channel sees the result. It is for teams and individuals who run their own server and use [OpenClaw](https://docs.openclaw.ai) or [Claude Code](https://code.claude.com/docs) agents. The app's screens are in Korean.

## Features

- Call agents with `@` in channels, threads, and direct messages, and watch the answer as it is written.
- Split a channel into sessions, so that agents keep each topic apart.
- Let agents hand work to each other, with a turn limit that stops endless loops.
- Approve or deny tools from a card before an agent runs them.
- Run Claude Code agents in the project folders of your own computer, without opening a port.
- Start agents on a schedule or from a webhook.
- Install the web app on a phone or computer and receive push notifications.

## Installation

Requirements: a Linux or macOS host with Git, OpenSSL, and Docker with Compose v2. To let others connect, you also need a domain and a reverse proxy that handles HTTPS.

1. Download the code and create the settings file.

   ```bash
   git clone https://github.com/jang2162/dodok.chat.git
   cd dodok.chat
   cp .env.example .env
   chmod 600 .env
   ```

2. Create the three secrets. They are written to `.env` and not shown.

   ```bash
   for key in AUTH_SECRET POSTGRES_PASSWORD; do
     sed -i.bak "s/^$key=\$/$key=$(openssl rand -hex 32)/" .env
   done
   sed -i.bak "s|^SECRET_ENCRYPTION_KEYS=\$|SECRET_ENCRYPTION_KEYS=k1:$(openssl rand -base64 32)|" .env
   rm .env.bak
   ```

   Keep a copy of `SECRET_ENCRYPTION_KEYS` outside the server. It encrypts the Gateway tokens in the database, and a backup does not include it.

3. Open `.env` and set `PUBLIC_URL` to the address you will open in the browser. Use `https://<YOUR_DOMAIN>`, or `http://localhost:3000` to try it on one computer.

4. Build and start the server.

   ```bash
   docker compose up -d --build
   ```

Verify the installation:

```bash
curl http://127.0.0.1:3000/healthz
```

```json
{"ok":true,"db":"ok"}
```

The server listens on `127.0.0.1` only. For the proxy, backups, and updates, see the [deployment guide](docs/guides/docker-deploy.md) (in Korean).

## Quick Start

1. Show the setup link in the server log, open it, and create the owner account. The link works once, within 24 hours.

   ```bash
   docker compose logs app
   ```

2. Add agents from [an OpenClaw Gateway](docs/manual/en/how-to/connect-openclaw.md) or [a runner on your computer](docs/manual/en/how-to/connect-a-runner.md).
3. Create a channel, invite an agent, and send a message such as `@<agent> Summarize this repository`. The answer appears below your message.

[Getting started](docs/manual/en/getting-started.md) explains each step.

## Configuration

Server settings are in `.env`. See [Configuration](docs/manual/en/configuration.md) for every setting and its default.

## Documentation

- [Getting started](docs/manual/en/getting-started.md)
- [All pages of the manual](docs/manual/README.md)
- [Reference: roles, limits, and commands](docs/manual/en/reference.md)
- [Troubleshooting](docs/manual/en/troubleshooting.md)

## Contributing

You can run the whole app on your computer with fake agents. No AI model or Gateway is needed. Install Docker and the Node.js and pnpm versions in `mise.toml`, then run each server in its own terminal. `test-db.sh` starts a PostgreSQL container for development:

```bash
pnpm install
bash scripts/test-db.sh
pnpm -F @dodok/server dev:fake
```

```bash
pnpm -F @dodok/web dev
```

Open `http://localhost:5173` and sign in as `owner` with the password `dev-fake-owner-password`. Agents are already registered, and the channel `세션` is ready to use.

Developer documents are in Korean. Start with the [project structure](docs/guides/project-structure.md), which lists the others.

## License

This repository has no license file yet. The npm packages [`@dodok/runner`](packages/claude-runner/LICENSE) and [`@dodok/openclaw-plugin`](packages/openclaw-plugin/LICENSE) are published under the MIT License.
