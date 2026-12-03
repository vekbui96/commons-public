# commons-public: container runbook

Plan of record: `D:\projects\plans\2026-12-02-server-architecture\README.md` (Phase 3).
Status: **container-ready, not cut over.** Production is still the NSSM service
`commons-public` on server-pc (`127.0.0.1:8792`, virtual account `NT SERVICE\commons-public`,
restricted SID) behind Tailscale Funnel :10000. Cutover is blocked on decision D1 (a Docker host
that starts at boot) and on how commons-api shares the two hand-off files (below; D8 is
undecided). Nothing in this file has been run against production.

## Trust zone and networks

- **Public BFF.** Anonymous internet callers (anyone who taps a public NFC tag). Auth per route:
  `GET /health` none; the tag routes take a per-tag key in `X-Tag-Key` (SHA-256, constant-time
  compare). CORS allowlist `https://vekbui96.github.io` (not auth). Per-IP and per-tag rate limits.
- Compose joins **`edge`** (external, shared with Caddy/cloudflared) with the alias
  **`commons-public`**, and **`internal`** (`internal: true`, nothing else on it today).
- **No host ports.** Caddy reaches it at `http://commons-public:8792`.
- **No outbound calls** at all. It needs nothing from `edge` but Caddy's inbound requests.
- Only three routes exist, ever (CLAUDE.md). Caddy may forward the whole hostname; the gateway
  answers anything else with `404 not_found`.

## Rate limits behind Caddy: `GATEWAY_TRUSTED_PROXIES`

The gateway keys its per-IP limits on the **last** `X-Forwarded-For` entry, but only when the TCP
peer is a trusted proxy; otherwise on the peer address.

| Run                     | Peer the gateway sees               | `GATEWAY_TRUSTED_PROXIES`                                                              |
| ----------------------- | ----------------------------------- | -------------------------------------------------------------------------------------- |
| NSSM on Windows (today) | tailscaled's Funnel proxy, loopback | unset = `loopback` (unchanged)                                                         |
| Container behind Caddy  | Caddy's address on `edge`           | `loopback,<Caddy's edge IP>` (**required**: the container refuses to start without it) |

Value for the edge network: pin Caddy's address in the homelab edge stack and name exactly that
address. Suggested (the CI smoke uses the same subnet):

```yaml
# homelab stacks/edge/compose.yaml (not this repo)
networks:
  edge:
    name: edge
    ipam: { config: [{ subnet: 172.30.0.0/24 }] }
services:
  caddy:
    networks: { edge: { ipv4_address: 172.30.0.10 } }
```

then `GATEWAY_TRUSTED_PROXIES=loopback,172.30.0.10`. Trusting the whole subnet
(`172.30.0.0/24`) also works but lets any other container on `edge` (contact-api,
cardlens-public, cloudflared) choose its own rate-limit bucket. Accepted forms: `loopback`, IPv4
or IPv6 addresses, CIDR ranges, comma-separated; anything else stops the start.

Caddy itself must put the **real visitor's IP last** in `X-Forwarded-For`. Behind cloudflared
that means Caddy trusts cloudflared (`trusted_proxies`) and takes the client from
`Cf-Connecting-IP` (`client_ip_headers`), then sends `header_up X-Forwarded-For {client_ip}`.
Otherwise every tap looks like it comes from cloudflared and shares one bucket (open question 2).

## Data and hand-off files

| Volume (name)             | Container path                             | Mode                       | Current Windows path                   | Written by                                | Irreplaceable?                                                                                                       |
| ------------------------- | ------------------------------------------ | -------------------------- | -------------------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `commons-public-data`     | `/data` (`public.db`, `public.db-journal`) | read-write, owned by 10001 | `D:\services\commons-public\data\`     | this gateway                              | **yes**: run history not yet imported by commons-api (kept 200 days), plus the `meta.instance` id commons-api tracks |
| `commons-public-snapshot` | `/snapshot` (`public-tags.json`)           | **read-only**              | `D:\services\commons-public\snapshot\` | commons-api (`COMMONS_NFC_SNAPSHOT_PATH`) | no: commons-api rewrites it on start and on every tag change                                                         |
| (tmpfs)                   | `/tmp`                                     | read-write                 | —                                      | nothing today                             | no                                                                                                                   |

- Both volumes have fixed names so a containerized commons-api can mount them `external: true`.
  Either can be swapped for a host directory with `COMMONS_PUBLIC_DATA` /
  `COMMONS_PUBLIC_SNAPSHOT` (compose interpolation; see `deploy/.env.example`).
- `/snapshot` is a **directory** mount on purpose: commons-api writes `public-tags.json` to a temp
  file and renames it over the old one, and a single-file bind mount would keep showing the old
  inode. The file must be readable by UID 10001 (mode 644 is enough).
- `public.db` runs in rollback-journal mode (`journal_mode = DELETE`) so a read-only reader in
  another process needs no `-shm` file. commons-api opens it `readOnly` (`COMMONS_NFC_PUBLIC_DB`)
  and treats it as untrusted input.
- Isolation: today the Windows service is denied read on `D:\services\commons-api\data`. In the
  container the gateway sees only `/data` and `/snapshot`, which is stricter.

Logs: JSON lines on stdout through the json-file driver (10 MB x 3). Today: NSSM writes
`D:\services\commons-public\logs\commons-public.out.log` / `.err.log`.

Rate limits and idempotency replays are in memory, per process: run **one** replica.

### How the hand-off works while commons-api is still on Windows

Today both processes run on the same Windows disk. If commons-public moves into a Linux Docker
host (the Hyper-V VM of D1) **alone**, commons-api must still (a) write the snapshot where the
container can read it, quickly, because disabling a tag or rotating its key only takes effect when
the gateway sees the new snapshot, and (b) read `public.db` back. Options, not decided here:

1. **Move both together.** Cut commons-public over only when commons-api moves (D8 = container).
   Both stacks mount the two named volumes on the VM's own disk (commons-api: snapshot read-write,
   data read-only). Simplest and the plan's target; it keeps commons-public on NSSM until then.
   If D8 instead keeps commons-api on Windows, this option disappears.
2. **Copy jobs across the boundary.** commons-api keeps writing on Windows; a host task pushes
   `public-tags.json` into the VM (scp/ssh to a temp name, then `mv` into the snapshot volume or
   bind directory) after each change or every few seconds, and pulls back a **consistent copy** of
   `public.db` (made inside the VM with `sqlite3 .backup` or `VACUUM INTO` by a one-shot
   container, never a raw file copy of a database mid-write) to the path commons-api reads.
   Plain local files on both sides; costs a sync task to run and monitor, and adds delay both
   ways (snapshot changes reach the public side late: a disabled tag keeps working until the
   next push, so push on change, not only on a timer).
3. **Windows share mounted in the VM for the snapshot only.** An SMB share of
   `D:\services\commons-public\snapshot` mounted read-only in the VM (CIFS) and used as
   `COMMONS_PUBLIC_SNAPSHOT`. A small JSON file replaced by rename works over SMB, with mtime
   granularity and cache caveats (the gateway re-stats at most once a second). `public.db`
   must **not** live on a network share (SQLite locking is unreliable there), so this still
   needs option 2's copy, or a share from the VM, for the run history. It also puts a
   credential for the share on the VM.
4. **Docker on Windows itself** (Docker Desktop/WSL2, the D1 alternative): bind-mount the
   Windows folders via `/mnt/d/...`. drvfs/9p is slow, SQLite locking across it is unreliable,
   and the NTFS ACLs that confine the service today (restricted SID, deny-read on commons-api's
   data) don't carry over. Docker Desktop also only runs at Ve's logon (fails D1's "starts at
   boot").
5. **Stay on NSSM.** Keep commons-public as the Windows service (it already runs low-privilege)
   until the commons-api question is settled.

Not an option without changing the gateway's rules: commons-api fetching runs over HTTP, or the
gateway calling commons-api. CLAUDE.md forbids new routes and all outbound calls.

## Config and secrets (names only)

**No secrets.** Full list with comments: `deploy/.env.example`. Per-host values go in
`/srv/secrets/commons-public.env` (mode 600), never in the repo or image.

| Name                      | Secret | Today on server-pc (NSSM)                              | In the container                                                                             |
| ------------------------- | ------ | ------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `GATEWAY_TRUSTED_PROXIES` | no     | unset (= `loopback`)                                   | **required** from env_file: `loopback,<Caddy's edge IP>`                                     |
| `NODE_ENV`                | no     | `production`                                           | pinned `production` by compose                                                               |
| `GATEWAY_CONTAINER`       | no     | unset                                                  | pinned `1` by compose (and the image): allows the non-loopback bind, requires the line above |
| `GATEWAY_HOST`            | no     | `127.0.0.1`                                            | pinned `0.0.0.0` by compose (overrides env_file)                                             |
| `GATEWAY_PORT`            | no     | `8792`                                                 | pinned `8792`                                                                                |
| `GATEWAY_SNAPSHOT_PATH`   | no     | `D:\services\commons-public\snapshot\public-tags.json` | pinned `/snapshot/public-tags.json`                                                          |
| `GATEWAY_DB_PATH`         | no     | `D:\services\commons-public\data\public.db`            | pinned `/data/public.db`                                                                     |

Node flags are baked into the image's entrypoint, the same as the service's `AppParameters`:
`--enable-source-maps --max-semi-space-size=1 --max-old-space-size=48 --v8-pool-size=1`.

## Cutover (only once the Docker host exists, the hand-off option is chosen, and Ve says go)

1. **Network:** `docker network inspect edge` (created by the homelab edge stack). Note Caddy's
   address on it.
2. **Config:** write `/srv/secrets/commons-public.env` (mode 600) with
   `GATEWAY_TRUSTED_PROXIES=loopback,<Caddy's edge IP>`. Nothing else is needed.
3. **Hand-off files:** set up the chosen option above so that the snapshot directory holds a
   current `public-tags.json` before the container starts.
4. **Data:** stop writes first so nothing is lost: `Stop-Service commons-public` (elevated;
   public taps fail from here until step 7, so do it at a quiet time). Copy
   `D:\services\commons-public\data\public.db` into the data volume (or bind directory) and
   `chown 10001:10001` it. There is no `-wal`; a leftover `public.db-journal` means the copy is
   not clean: start the service again, let it settle, and repeat. Keep the Windows copy.
5. **Start:**
   ```sh
   TAG=<git sha from CI> docker compose -f deploy/compose.yaml pull
   TAG=<git sha> docker compose -f deploy/compose.yaml up -d --wait
   ```
   Record the tag as the last good one.
6. **Verify** from the edge network:
   `docker run --rm --network edge curlimages/curl -fsS http://commons-public:8792/health` gives
   `"ok":true`, `"snapshot":"ok"`, `checks.db.ok` true. `docker compose logs` is JSON.
7. **Switch the route.** With Caddy (Phase 2): point the public hostname (or path) at
   `commons-public:8792`. While Funnel :10000 is still the front door (D2 not done), Funnel must
   target an address on the Windows host, so this needs a VM port reachable from the host or
   Phase 2 first (open question 1). If the public base URL changes, the Commons runner and
   nfc-controls need the new base (hand that to `commons-frontend`; contract file in every repo).
8. **Verify through the public URL** from outside the tailnet: `/health` ok; an unknown tag gives
   `404 tag_unavailable`; one real tap on a public tag shows its run in private Commons after
   the next import.
9. **NSSM:** `Set-Service commons-public -StartupType Disabled` (elevated; it was stopped in
   step 4). **Disable, do not delete**, for 2 weeks. Keep `D:\services\commons-public` (dist,
   data, snapshot, logs).
10. Update the hub's `health.yaml` to the new check, and this repo's CLAUDE.md and README.

## Rollback

- **Bad image:** `TAG=<last good sha> docker compose -f deploy/compose.yaml up -d --wait`.
- **Container path broken:** `docker compose -f deploy/compose.yaml stop`, copy `public.db` back
  to `D:\services\commons-public\data\` if runs were recorded in the container (keep the
  service's ACLs: copy the file's contents over the existing file rather than replacing the
  folder), then `Set-Service commons-public -StartupType Automatic; Start-Service commons-public`
  (elevated), switch the route back to `127.0.0.1:8792` (Funnel :10000, applied by the main
  session), and check `curl.exe -s http://127.0.0.1:8792/health`.
- commons-api tracks `meta.instance` and the last run id: copying `public.db` both ways keeps
  them, so nothing is imported twice. A fresh, empty `public.db` gets a new instance id and
  commons-api starts again from id 0 for it (by design, no duplicates either).

## Known differences from the NSSM run

- Listens on `0.0.0.0` inside the container (isolation: no published ports), not `127.0.0.1`.
  Outside a container (`GATEWAY_CONTAINER` unset) a non-loopback `GATEWAY_HOST` still stops the
  start, as before.
- Trusts `X-Forwarded-For` from the configured proxy address, not only loopback.
- Runs as UID 10001 with no capabilities, a read-only root and only `/data` writable, instead of
  the virtual account with a restricted SID and NTFS grants. Sees no other files on the box.
- Linux (musl) Node 24 with a 128 MB memory limit (heap still capped at 48 MB); the service had
  no limit (working set ~61 MB on 2026-12-02).
- Logs are JSON on stdout (the same lines), kept by the json-file driver instead of NSSM's
  rotated files.
- `/health` `version` carries the commit from the image build (`BUILD_COMMIT`), not from the
  checkout `npm run deploy` built in.
- SIGTERM closes the server and the database (exit 0 within 3 s); NSSM sends Ctrl-C then kills.

## Open questions for cutover

1. Route while Funnel :10000 is the front door: a VM port the Windows host can reach, or wait for
   Phase 2 (Caddy + Cloudflare)? Same question as the contact API.
2. Caddy's client-IP setup behind cloudflared (`trusted_proxies`, `Cf-Connecting-IP`), and a
   pinned Caddy address on `edge` (homelab edge stack), so `GATEWAY_TRUSTED_PROXIES` names one IP.
3. The hand-off option (1–5 above), which depends on D8.
4. Backups: today the hub's offsite backup (`D:\hub\scripts\offsite-backup.ps1`) snapshots
   `D:\services\commons-public\data\public.db`. At cutover the `commons-public-data` volume
   must move into the platform backup (restic + `VACUUM INTO`) in the same change, and the hub
   script's path updated or dropped.
