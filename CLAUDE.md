# CLAUDE.md

commons-public: the **public, internet-facing** gateway for Commons NFC tags. Anyone
who taps a public tag reaches it through Tailscale Funnel :10000. It can read a public
tag and record a run, nothing else. Contract: `docs/nfc-controls-contract.md`
("Public gateway", "Hand-off files"), identical in commons-api, commons-public,
commons and nfc-controls. Details: `README.md`.

## Rules

- **Only these routes, ever:** `GET /health` (+ `/public/v1/health`),
  `GET /public/v1/nfc/t/:id`, `POST /public/v1/nfc/t/:id/run`. No editing, admin,
  listing, debug or private routes. Editing lives in private Commons only.
- **No secrets.** No tokens, no credentials, no env secrets, nothing in the repo. It
  never calls another backend (no outbound HTTP at all).
- Every failure on a tag route is the same `404 tag_unavailable`. Never reveal whether
  an id exists, never return a stack trace, path or key hash.
- The key arrives only in `X-Tag-Key`; it is hashed and compared in constant time and
  never logged or stored. Raw IPs are never stored (salted daily hash only).
- CORS only for `https://vekbui96.github.io` (always) plus the exact `https://` origins in
  `GATEWAY_ALLOWED_ORIGINS` (e.g. `https://commons.<DOMAIN>`). Listens on loopback only
  outside a container (config refuses anything else); X-Forwarded-For is trusted only from
  `GATEWAY_TRUSTED_PROXIES` (loopback by default). Never read `CF-Connecting-IP`: behind the
  Cloudflare edge, Caddy turns it into X-Forwarded-For (homelab `stacks/edge`).
- **Never import from commons-api** or share its database. The only links to it are
  the two hand-off files: it reads `snapshot\public-tags.json` (written by commons-api)
  and writes `data\public.db` (read read-only by commons-api).
- Storage is the built-in `node:sqlite`; **no native modules**. Migrations in
  `src/store.ts` are append-only, and `meta` / `public_runs` are part of the contract.
- **Contract changes go in every repo that has the file**, in the same change.
- `vendor/node-kit/` is the shared kit (private `vekbui96/homelab`): **never edit it**;
  sync with `node scripts/sync-node-kit.mjs` (a test fails on drift). Logs are JSON lines
  with the route template and code, never a tag id, key or IP.

## Commands

- `npm run verify` before every commit (format check, typecheck, lint, tests; CI runs
  the same plus a boot smoke test and a diff of the contract against commons-api).
- Local run on a spare port: `$env:GATEWAY_PORT='8793'; npm start` (data in `data/`,
  gitignored; delete it after).

## Deploy

- **Deploy only when Ve asks.** Pushing `main` deploys nothing. `npm run deploy`
  (elevated) installs or updates the NSSM service `commons-public` (virtual account
  `NT SERVICE\commons-public`, restricted SID) in `D:\services\commons-public` on
  `127.0.0.1:8792`. `npm run deploy -- -Rollback`, `npm run deploy -- -Remove`.
- **docker-host VM cutover (Ve approved 2026-12-02):** one elevated script,
  `D:\projects\plans\2026-12-02-server-architecture\phase3\cutover-commons-public.ps1`
  (dry run / `-Apply` / `-Rollback`), moves the gateway into the VM (`192.168.250.10:8792`,
  `GATEWAY_TRUSTED_PROXIES=192.168.250.1`), forwards `127.0.0.1:8792` there with a
  `netsh interface portproxy` (Funnel :10000 keeps its `127.0.0.1:8792` target: tailscaled can't
  dial the VM's internal switch directly), disables (not deletes)
  the NSSM service and installs the hand-off sync task `\Commons\commons-public-vm-sync`
  (`deploy/vm-sync.ps1`). Until Ve has run it, the NSSM service is production. Details:
  `deploy/RUNBOOK.md`, "docker-host VM".
- Port 8792 is this gateway's. 8790 is the private commons-api; 8080, 8787, 8788,
  8200 belong to other services.
- **Funnel :10000 → 127.0.0.1:8792 is applied by the main session**, not by this
  repo's agents or scripts. Never `tailscale funnel reset` / `serve reset`, never touch
  443, 8443, 8444, 8445 or any other port's handlers.
- Every GitHub comment an agent posts as vekbui96 starts with `<!-- claude-agent -->`
  on its own line.
