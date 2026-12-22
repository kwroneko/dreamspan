# Network access and LAN hosting

By default, Dreamspan listens only on `127.0.0.1:8080` so other devices on your network cannot reach it. You can change the listen address with the `HOST` environment variable (and the port with `PORT`).

## Why `HOST=0.0.0.0` alone refuses to start

If you set `HOST=0.0.0.0` without any access control, Dreamspan refuses to start with:

> `Refusing to listen on 0.0.0.0 without protection.`

This is deliberate so an unauthenticated instance with your API keys and chats is never accidentally exposed to a network. To listen on `0.0.0.0` (or any non-loopback IP), pair `HOST=0.0.0.0` with **one** of the options below.

## Option 1: Password-protected access (recommended)

Once at least one enabled account has a password, Dreamspan allows listening on `0.0.0.0` and requires sign-in from other devices.

- **If you already run Dreamspan locally:**
  1. Open `http://127.0.0.1:8080` and go to **Settings → Account** to set a password (at least 8 characters) on the local admin account (`local`).
  2. Stop Dreamspan and start it again with `HOST=0.0.0.0`:

     **Linux / macOS:**
     ```sh
     HOST=0.0.0.0 ./start.sh
     ```

     **Windows (PowerShell):**
     ```powershell
     $env:HOST="0.0.0.0"
     .\Start.bat
     ```

     **Windows (Command Prompt):**
     ```bat
     set HOST=0.0.0.0
     Start.bat
     ```

- **For a fresh or headless server** (where you cannot open `127.0.0.1` first), pass an initial admin password (at least 8 characters) in the environment:

  **Linux / macOS:**
  ```sh
  HOST=0.0.0.0 ADMIN_USER=admin ADMIN_PASSWORD='your-strong-password' ./start.sh
  ```

  **Windows (PowerShell):**
  ```powershell
  $env:HOST="0.0.0.0"
  $env:ADMIN_USER="admin"
  $env:ADMIN_PASSWORD="your-strong-password"
  .\Start.bat
  ```

  You can also pass `ADMIN_PASSWORD_FILE=/path/to/password-file` instead of `ADMIN_PASSWORD`. If `ADMIN_USER` is omitted, Dreamspan sets the password on the existing admin account (`local`) or creates `admin` on a fresh database. `ADMIN_PASSWORD` / `ADMIN_PASSWORD_FILE` only apply while no enabled admin has a password, so password changes made inside the app survive restarts.

> **Tip:** Double-clicking `Start.bat` or `Start.command` starts Dreamspan with default settings (`127.0.0.1`). To keep `HOST=0.0.0.0` across double-clicks, create a small wrapper script that sets the environment variables and calls `Start.bat` / `start.sh` (or `npm start`), or run it as a service.

Open `http://<your-computer-ip>:8080` (for example `http://192.168.1.10:8080`) on your phone or other device and sign in. Make sure your host firewall allows inbound TCP traffic on port `8080` (or whichever `PORT` you chose).

If you want to skip the login prompt on the host machine itself while keeping login required for other devices, add `LOOPBACK_REQUIRES_LOGIN=false`. **Do not** set `LOOPBACK_REQUIRES_LOGIN=false` behind a reverse proxy running on the same host, because every proxied visitor arrives from loopback.

## Option 2: Allow specific LAN IPs or subnets (`ALLOWED_IPS`)

Set `ALLOWED_IPS` to a comma-separated list of IP addresses, CIDR ranges, or local hostnames that may connect (loopback is always included):

```sh
# Linux / macOS
HOST=0.0.0.0 ALLOWED_IPS=192.168.1.0/24 ./start.sh
```

```powershell
# Windows (PowerShell)
$env:HOST="0.0.0.0"
$env:ALLOWED_IPS="192.168.1.0/24"
.\Start.bat
```

How `ALLOWED_IPS` interacts with passwords:

- **No password set:** Loopback and addresses in `ALLOWED_IPS` open directly as the local admin without a login screen. Every other address is refused with `403`.
- **Password set:** `ALLOWED_IPS` remains an IP allowlist on top of login — only loopback and allowed addresses can reach the login page.

## Option 3: Behind a reverse proxy (HTTPS and optional proxy auth)

Over plain HTTP outside loopback, passwords and session cookies travel unencrypted. For internet access (or untrusted Wi-Fi), put Dreamspan behind an HTTPS reverse proxy (such as Caddy, nginx, or Traefik) that forwards WebSockets (`/rpc`), or access it over a VPN such as Tailscale or WireGuard.

- **With built-in login:**
  - If the proxy runs on the **same machine**, keep Dreamspan on `HOST=127.0.0.1` and point the proxy at `http://127.0.0.1:8080`.
  - If the proxy runs on **another host or container**, set `HOST=0.0.0.0` with an admin password (and optionally `ALLOWED_IPS` set to the proxy's address).
  - Set `PUBLIC_ORIGINS` to the exact browser-facing URL, e.g. `PUBLIC_ORIGINS=https://rp.example.com`.

- **With proxy authentication (`AUTH_MODE=proxy`):**
  If your reverse proxy handles authentication (for example Authelia or Authentik) and sends the signed-in username in a header:

  ```sh
  HOST=0.0.0.0 \
  AUTH_MODE=proxy \
  TRUSTED_PROXIES=127.0.0.1 \
  AUTH_PROXY_HEADER=remote-user \
  PUBLIC_ORIGINS=https://rp.example.com \
  ./start.sh
  ```

  In proxy mode, **only** addresses listed in `TRUSTED_PROXIES` (default: loopback) may connect. `ALLOWED_IPS` is not used in proxy mode. `TRUSTED_PROXIES` accepts IPs, CIDR ranges, and container/host names resolved by your local DNS.

## Option 4: Unprotected access (`ALLOW_INSECURE_EXPOSURE`)

For an isolated private network where you intentionally want no authentication and no IP restrictions:

```sh
HOST=0.0.0.0 ALLOW_INSECURE_EXPOSURE=true ./start.sh
```

`ALLOW_INSECURE_EXPOSURE=true` serves every address without protection and cannot be combined with `ALLOWED_IPS` or `TRUSTED_PROXIES`.

## Accessing by hostname or domain (`PUBLIC_ORIGINS`)

To defend against DNS rebinding and cross-site WebSocket hijacking, Dreamspan only accepts requests whose `Host` header is `localhost`, a literal IP address (such as `192.168.1.10:8080`), or a host listed in `PUBLIC_ORIGINS`.

If you open Dreamspan using a hostname — such as `http://mybox.local:8080`, a Tailscale MagicDNS name, or a public domain like `https://rp.example.com` — set `PUBLIC_ORIGINS` to the exact origin(s), comma-separated:

```sh
HOST=0.0.0.0 PUBLIC_ORIGINS=http://mybox.local:8080 ./start.sh
```

Entries in `PUBLIC_ORIGINS` must be exact origins (`scheme://host[:port]`): omit default ports (`:80` for `http`, `:443` for `https`), and do not include paths, credentials, or wildcards.

## Docker on a LAN

The Docker image already sets `HOST=0.0.0.0` inside the container. In the default Compose example in [docker/README.md](../docker/README.md), the port mapping `"127.0.0.1:8080:8080"` restricts access to the Docker host itself. To reach the container from other devices on your LAN, change the `ports` entry to:

```yaml
ports:
  - "8080:8080"
```

Keep `ADMIN_PASSWORD_FILE` (or `ALLOWED_IPS` / proxy settings) configured, and add `PUBLIC_ORIGINS` if you connect via a hostname instead of an IP address.

## Environment variable reference

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Address to bind (`0.0.0.0` for all IPv4 interfaces, `::` for IPv6). |
| `PORT` | `8080` | TCP port to listen on (`0` picks a free port and logs it). |
| `DATA_DIR` | `./data` | Directory for the SQLite database, media, and generated `secret.key`. |
| `ADMIN_PASSWORD` | unset | Initial password (8+ characters) when no enabled admin has one yet. |
| `ADMIN_PASSWORD_FILE` | unset | Path to a file containing the initial admin password (preferred over `ADMIN_PASSWORD`). |
| `ADMIN_USER` | existing admin or `admin` | Handle for the bootstrapped admin account. |
| `ALLOWED_IPS` | unset | Comma-separated IPs, CIDR ranges, or hostnames allowed in `single` mode (in addition to loopback). |
| `PUBLIC_ORIGINS` | unset | Comma-separated exact origins (`scheme://host[:port]`) allowed for hostname/domain access. |
| `LOOPBACK_REQUIRES_LOGIN` | `true` | Set to `false` to skip login on `127.0.0.1` even after passwords are set (never use with a same-host reverse proxy). |
| `AUTH_MODE` | `single` | `single` for built-in accounts, or `proxy` to trust a reverse proxy's identity header. |
| `AUTH_PROXY_HEADER` | `remote-user` | Header containing the authenticated handle in `proxy` mode. |
| `TRUSTED_PROXIES` | loopback | Comma-separated IPs, CIDR ranges, or hostnames allowed to connect in `proxy` mode. |
| `ALLOW_INSECURE_EXPOSURE` | `false` | Set to `true` to accept connections from any address with no protection. |

### JavaScript tool calls

These control the scripts agents write to call their tools. See [JavaScript for tool calls](GUIDE.md#javascript-for-tool-calls) for what they do. Restart Dreamspan after a change.

| Variable | Default | Purpose |
| --- | --- | --- |
| `JAVASCRIPT_TOOLS` | unset | Leave unset, empty or set to `on` to allow scripts. Any other value, including `true`, turns them off for every account. Use `off` for that. |
| `JAVASCRIPT_ACTIVE_SECONDS` | `15` | How long one script may run (1 to 600 seconds), not counting waits for tools or for the user. |
| `JAVASCRIPT_MEMORY_MB` | `256` | Memory for one script's data (16 to 1024). |
| `JAVASCRIPT_TOTAL_MEMORY_MB` | a quarter of the server's memory, from `512` to `2048` | Memory for all scripts together. Each takes its own limit plus 192 MB while it runs or waits for a tool. Others wait up to a minute for room, except as described below. |

Both memory defaults are smaller on a server with less than 1 GB. A container's memory limit counts as the server's memory. Dreamspan doesn't start if the total has no room for one script.

Subagents inherit the JavaScript mode of the agent that starts them. When a script starts a subagent that runs a script of its own, both need room at once: 896 MB with the default 256 MB each. If the first script would have to end before the second had room, the second is refused immediately instead of waiting. Raise `JAVASCRIPT_TOTAL_MEMORY_MB` if this happens.

With `JAVASCRIPT_TOOLS=off`, agents that inherit a JavaScript mode call their tools directly. A workshop or workflow stage with a JavaScript mode of its own can't run until someone sets it to **Off** or **Inherit**. The settings stay visible and say that scripts are turned off. Saved functions are kept, but their code can't be saved or tested meanwhile.

## Troubleshooting

- **`Refusing to listen on 0.0.0.0 without protection.`** — Set an admin password first (in **Settings → Account** or via `ADMIN_PASSWORD` / `ADMIN_PASSWORD_FILE`), restrict peers with `ALLOWED_IPS`, configure `AUTH_MODE=proxy` + `TRUSTED_PROXIES`, or explicitly opt into `ALLOW_INSECURE_EXPOSURE=true`.
- **`Host <name> isn't one of this instance's addresses. Add its origin to PUBLIC_ORIGINS.`** — You connected via a hostname instead of an IP literal. Add the exact browser URL origin (e.g. `PUBLIC_ORIGINS=http://mybox.local:8080`) and restart.
- **`<ip> isn't allowed to connect to this instance.`** (`403`) — Your device's IP is not in `ALLOWED_IPS` (or `TRUSTED_PROXIES` in proxy mode). Add the device's IP or subnet (e.g. `192.168.1.0/24`).
- **`ALLOW_INSECURE_EXPOSURE can't be combined with ALLOWED_IPS or TRUSTED_PROXIES`** — Unset `ALLOW_INSECURE_EXPOSURE` when using an allowlist or trusted proxies.
- **Connection times out from another device** — Confirm Dreamspan is bound to `0.0.0.0` (not `127.0.0.1`) and check your OS firewall (Windows Defender Firewall, macOS Firewall, `ufw`, `firewalld`) for port `8080`.
