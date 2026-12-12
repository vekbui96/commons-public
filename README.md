# commons-public

The public gateway for Commons NFC tags. A friend taps a tag, Safari opens
`https://vekbui96.github.io/commons/#/t/<id>?k=<key>`, and the Commons runner calls
this gateway to read the tag and, after the **Run** tap, to record the run. That's all
it does. Editing happens in private Commons (tailnet only) through the private
`commons-api`; this process shares nothing live with it.

Node 24 + Express + TypeScript, storage in the built-in `node:sqlite`. No secrets, no
outbound calls. Contract: [`docs/nfc-controls-contract.md`](docs/nfc-controls-contract.md),
identical in `commons-api`, `commons-public`, `commons` and `nfc-controls`.

## Routes (an allowlist; anything else is `404 not_found`)

Base: `https://server-pc.tail0e4194.ts.net:10000/public/v1` (Funnel :10000 →
`127.0.0.1:8792`).

| Request                                                                                                                | Answer                                                                                                                             |
| ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health` (also `/public/v1/health`)                                                                               | `{ ok, app, version, service: "commons-public", snapshot, checks: { db, snapshot } }` (standard shape; 503 only when the db fails) |
| `GET /public/v1/nfc/t/:id` + `X-Tag-Key`                                                                               | `{ ok, tag: { id, name, action } }` (public projection only)                                                                       |
| `POST /public/v1/nfc/t/:id/run` + `X-Tag-Key`, `Content-Type: application/json`, optional `Idempotency-Key`, body `{}` | `{ ok, run: { at, ok, message }, replayed? }`                                                                                      |

Every failure on a tag route is `404 { ok: false, error: "tag_unavailable" }`. Rate
limits answer `429 rate_limited` / `503 busy` with `retryAfter`.

## Layout

```
src/
  index.ts      entry: one process, 127.0.0.1:8792
  config.ts     GATEWAY_* env (refuses a non-loopback host outside a container)
  server.ts     routes, CORS, client IP, limits wiring, audit
  snapshot.ts   public-tags.json loader (re-stat ≤1/s), constant-time key check
  validate.ts   ids, keys, URLs, the public projection of each action
  store.ts      public.db: meta, public_runs, public_audit; pruning
  limits.ts     fixed-window counters, lockout, log dedupe and daily cap
  proxy.ts      trusted-proxy check for X-Forwarded-For (GATEWAY_TRUSTED_PROXIES)
  handoff.ts    consistent public.db copy (VACUUM INTO) for commons-api across the VM boundary
  export.ts     CLI for it: node dist/export.js <target> (docker exec; never run by the gateway)
scripts/        build.mjs (dist/index.js, dist/export.js), deploy.ps1 (NSSM)
deploy/         compose.yaml, compose.vm.yaml, .env.example, RUNBOOK.md, ci-smoke.sh (container),
                vm-sync.ps1 (host-side hand-off sync for the docker-host VM)
test/           gateway tests through a real listener
```

## Config

| Variable                  | Default                 | Notes                                                                                                               |
| ------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `GATEWAY_PORT`            | `8792`                  |                                                                                                                     |
| `GATEWAY_HOST`            | `127.0.0.1`             | must be loopback; start fails otherwise                                                                             |
| `GATEWAY_SNAPSHOT_PATH`   | `data/public-tags.json` | production: `D:\services\commons-public\snapshot\public-tags.json`                                                  |
| `GATEWAY_DB_PATH`         | `data/public.db`        | production: `D:\services\commons-public\data\public.db`                                                             |
| `NODE_ENV`                | unset                   | `production` on the service                                                                                         |
| `GATEWAY_TRUSTED_PROXIES` | `loopback`              | peers whose `X-Forwarded-For` is believed: `loopback`, IPs, CIDRs, comma-separated                                  |
| `GATEWAY_CONTAINER`       | unset                   | `1` only in the container image: allows a non-loopback `GATEWAY_HOST` and makes `GATEWAY_TRUSTED_PROXIES` required  |
| `GATEWAY_ALLOWED_ORIGINS` | unset (= Pages only)    | extra exact `https://` origins for CORS, comma-separated (e.g. `https://commons.<DOMAIN>`); Pages is always allowed |

## Hand-off files

1. `snapshot\public-tags.json`, **written by the private commons-api**, read here. Only
   enabled public tags, their public projection and the SHA-256 of each key. Reloaded
   when its mtime or size changes; every entry is re-validated (an `open_url` must be
   `https://` or `shortcuts://run-shortcut?name=…`), invalid entries are skipped.
2. `data\public.db`, **written here**, read read-only by commons-api as untrusted input:
   `meta` (`instance`), `public_runs` (kept 200 days). `public_audit` (kept 30 days) is
   this gateway's own request log: time, method, route, tag id (only if well-formed),
   status, result code and a salted daily IP hash. The salt lives in memory only, so
   hashes can't be mapped back to IPs later. Never the key, never the raw IP.

## Hardening

- Allowlisted routes only; `x-powered-by` off; `Cache-Control: no-store`, `nosniff`,
  `Referrer-Policy: no-referrer`, `CSP: default-src 'none'` on every answer.
- CORS only for `https://vekbui96.github.io` plus `GATEWAY_ALLOWED_ORIGINS` (exact
  origins, no credentials; the matching origin is echoed); any other `Origin` is
  `403 origin_not_allowed`; preflight allows `Content-Type, X-Tag-Key, Idempotency-Key`.
- Format checks before any lookup (id, 24-char key, idempotency key), 1 KB JSON body
  limit, JSON content type required, body ignored.
- Key: SHA-256 compared with `timingSafeEqual`, against a dummy hash when the id is
  unknown. The key is never logged or stored; `?k=` in a query is ignored.
- Client IP: the last `X-Forwarded-For` entry only when the TCP peer is a trusted proxy
  (default loopback: tailscaled's Funnel proxy appends it; `GATEWAY_TRUSTED_PROXIES` names
  Caddy in the container); otherwise the peer address.
- Node limits: `--max-old-space-size=48`; server header/request timeouts.

### Limits

| Limit                             | Value                                       | Over it                  |
| --------------------------------- | ------------------------------------------- | ------------------------ |
| per IP, all routes but health     | 30 / minute                                 | `429`                    |
| per IP, `tag_unavailable` answers | 10 / minute                                 | `429` for 10 minutes     |
| per tag, runs                     | 30 / hour                                   | `429`                    |
| per tag + IP, `log` counts        | 1 / 60 s                                    | "Logged", code `deduped` |
| per tag, `log` counts per UTC day | 500                                         | "Logged", code `capped`  |
| whole gateway                     | 300 / minute (or more than 10k IPs tracked) | `503 busy`, not audited  |

## Shared kit, logs and request IDs

`vendor/node-kit/` is a pinned copy of `@homelab/node-kit` (private `vekbui96/homelab`,
standards in its `docs/standards.md`); the pin is `nodeKit` in `package.json`. Never edit
it: `node scripts/sync-node-kit.mjs` re-copies the pinned version from `D:\projects\homelab`
(`--pin <version>` moves it), and `test/node-kit-vendor.test.ts` fails on any drift.

- Logs: one JSON line per answer on stdout,
  `{ ts, level, app: "commons-public", msg: "request", requestId, method, route, status, code }`:
  the route template, never the tag id, key or IP.
- `X-Request-Id`: a well-formed one (8-128 chars of `A-Z a-z 0-9 . _ : -`) is kept,
  otherwise generated; echoed on every answer.
- `/health` reports `version` (`<package version>+<commit>`, baked in by `npm run build`).

## Local development

```powershell
npm install
$env:GATEWAY_PORT='8793'; npm start   # data in data/ (gitignored); delete it afterwards
npm run verify                         # format check, typecheck, lint, tests (CI runs the same)
```

## Deploy

**Only when Ve asks.** Pushing `main` deploys nothing.

|             |                                                                                                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Service     | NSSM `commons-public`, automatic start, **virtual account `NT SERVICE\commons-public`, restricted SID**                                                                        |
| Runs        | `node.exe --enable-source-maps --max-semi-space-size=1 --max-old-space-size=48 --v8-pool-size=1 D:\services\commons-public\dist\index.js`                                      |
| Listens     | `127.0.0.1:8792` only                                                                                                                                                          |
| Public face | Tailscale Funnel `https://server-pc.tail0e4194.ts.net:10000` (the last free Funnel port; 443 is the portfolio API, 8443 CardLens)                                              |
| Data        | `D:\services\commons-public\data\public.db`; snapshot in `...\snapshot\`                                                                                                       |
| Logs        | `D:\services\commons-public\logs\commons-public.out.log` / `.err.log`, rotated at 10 MB (here, not `D:\services\logs`, because the service may only write where it is granted) |

```powershell
# elevated PowerShell, from a clean, pushed main
cd D:\projects\commons-public
npm run deploy                 # verify, build, swap dist (old -> dist.prev), npm ci if the lockfile changed, (re)apply service settings + ACLs, start, health check, auto-rollback
npm run deploy -- -Rollback    # put dist.prev back
npm run deploy -- -Remove      # stop + remove the service; keeps data\, snapshot\, logs\
curl.exe -s http://127.0.0.1:8792/health
```

### Container and the docker-host VM (cutover ready, run by Ve)

`Dockerfile` (Node 24 alpine, UID 10001, read-only root), `deploy/compose.yaml` (public BFF on
`edge` as `commons-public:8792` + `internal`, no host ports; volumes `commons-public-data` and
`commons-public-snapshot`), `deploy/.env.example` and `deploy/RUNBOOK.md` (cutover, rollback,
how the hand-off files work while commons-api stays on Windows). CI builds the image, smoke-tests
it through compose (`deploy/ci-smoke.sh`) and on `main` pushes
`ghcr.io/vekbui96/commons-public:<sha>` and `:latest`.

Ve approved moving the gateway into the docker-host VM (2026-12-02) while commons-api stays on
Windows. One elevated script does it, dry run by default:
`D:\projects\plans\2026-12-02-server-architecture\phase3\cutover-commons-public.ps1 [-Apply | -Rollback]`.
After it: the container publishes `192.168.250.10:8792` (VM-internal switch only), Funnel :10000
still targets `127.0.0.1:8792`, where a `netsh interface portproxy` now forwards to the VM (Funnel
can't dial the internal switch itself; RUNBOOK decision 3), the NSSM service is stopped and
**Disabled** (kept 2 weeks for `-Rollback`), and the task `\Commons\commons-public-vm-sync`
(`deploy/vm-sync.ps1`) carries the snapshot into the VM
on change (~1-3 s) and a consistent `public.db` copy back every minute. Design, status file,
failure modes: `deploy/RUNBOOK.md`, "docker-host VM". Until Ve runs `-Apply`, the NSSM service
above is production.

### Low privilege (trade-off)

`D:\` grants _Authenticated Users_ **Modify** on everything below it, CardLens's data
and the private commons-api database included. A plain low-privilege account would
still be able to change those files. So the service runs as:

- the **virtual account** `NT SERVICE\commons-public`: no password exists, none is
  ever asked for or stored, and it is not an administrator;
- with a **restricted service SID** (`sc.exe sidtype commons-public restricted`): the
  token is write-restricted, so a write succeeds only where the service SID itself is
  granted. The deploy grants it Modify on `data\` and `logs\` and read/execute on the
  install folder, nothing else. `snapshot\` stays read-only to it;
- **denied read** on `D:\services\commons-api\data` (the private database, which holds
  the tag keys).

Residual risk: an attacker with code execution in the gateway could still **read**
files that _Users_ / _Authenticated Users_ can read elsewhere on the box (e.g. CardLens's
`collection.json`, the repos under `D:\projects`), but could not change them, and
it holds no secret to steal. LocalSystem (what the other services use) would give
full control of the machine instead, which is why it is not used here.

**Private service settings.** NSSM keeps the service's settings and
`AppEnvironmentExtra` in `HKLM\SYSTEM\CurrentControlSet\Services\commons-public\Parameters`,
which by default inherits Read for `BUILTIN\Users`. This gateway keeps no secrets
there, but every deploy path (deploy, `-Rollback`, `-SecureKey`) still gives the key a
protected DACL, SYSTEM and Administrators Full plus `NT SERVICE\commons-public` Read
(NSSM runs as that account and must read its own Parameters key to start the app),
and fails loudly if it is still broadly readable (the shared ServiceOps module from `vekbui96/homelab`,
vendored in `vendor/ps-service-ops/`, pinned in `scripts/ps-service-ops.pin.json`, loaded by
`scripts/service-acl.ps1`; tested in `test/service-acl.test.ts` and `test/ps-service-ops.test.ts`). The old ACL is saved as SDDL in `D:\backups\commons-public\`
the first time. `npm.cmd run deploy -- -SecureKey` does only that step (restart, health
check, auto-restore on failure); `-RestoreKeyAcl <file>` undoes it;
`powershell -NoProfile -ExecutionPolicy Bypass -File scripts\check-key-acl.ps1` is the
unelevated after-check.

If the restricted SID ever stops the service from starting (`.err.log`, or NSSM in the
event log), `sc.exe sidtype commons-public unrestricted` and redeploy; that keeps the
virtual account but loses the write restriction.

### Funnel (applied by the main session, not by this repo)

The target stays `http://127.0.0.1:8792` after the VM cutover too: there a portproxy, not the NSSM
service, listens on it and forwards to `192.168.250.10:8792`.

```powershell
& 'C:\Program Files\Tailscale\tailscale.exe' funnel --bg --https=10000 http://127.0.0.1:8792
& 'C:\Program Files\Tailscale\tailscale.exe' funnel status   # 443, 8443 and 10000 on Funnel; 8445 still tailnet only
```

Verify from outside the tailnet (a phone on mobile data):

- `https://server-pc.tail0e4194.ts.net:10000/health` → `{"ok":true,"service":"commons-public",...}`
- `https://server-pc.tail0e4194.ts.net:10000/public/v1/nfc/t/abc` → `404 tag_unavailable`
- `https://server-pc.tail0e4194.ts.net:10000/api/health` → `404 not_found` (the private API is not reachable here)

On server-pc itself the name resolves to the Funnel relays, so `curl.exe` there goes
out and back in through Funnel. Turn it off with
`& 'C:\Program Files\Tailscale\tailscale.exe' funnel --https=10000 off` (that port only).
**Never** `tailscale funnel reset` or `serve reset`.
