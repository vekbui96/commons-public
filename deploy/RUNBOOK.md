# commons-public: container runbook

Plan of record: `D:\projects\plans\2026-12-02-server-architecture\README.md` (Phase 3).
Status: **cutover approved by Ve (2026-12-02), script ready, not run yet.** Production is still the
NSSM service `commons-public` on server-pc (`127.0.0.1:8792`, virtual account
`NT SERVICE\commons-public`, restricted SID) behind Tailscale Funnel :10000 until Ve runs
`D:\projects\plans\2026-12-02-server-architecture\phase3\cutover-commons-public.ps1 -Apply`.
D1 is done (the docker-host VM starts at boot); commons-api stays on Windows (D8 undecided), so the
hand-off files cross the VM boundary with a host-side sync: section **"docker-host VM"** below has
the design and the decisions. The Caddy sections describe the later Phase 2 shape.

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
| `GATEWAY_ALLOWED_ORIGINS` | no     | unset (= `https://vekbui96.github.io` only)            | env_file; `https://commons.<DOMAIN>` once the front end has a custom domain                  |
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

## docker-host VM: the cutover Ve approved (VM port behind a loopback portproxy, commons-api on Windows)

One elevated script, dry run by default, `-Apply`, `-Rollback` (`-Rollback -DryRun` to preview):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\plans\2026-12-02-server-architecture\phase3\cutover-commons-public.ps1          # dry run
powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\plans\2026-12-02-server-architecture\phase3\cutover-commons-public.ps1 -Apply   # elevated
powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\plans\2026-12-02-server-architecture\phase3\cutover-commons-public.ps1 -Rollback
```

The script's header lists every step, the verification and the automatic rollback. Public taps
fail for about a minute during `-Apply` (the Windows service stops before `public.db` is copied,
so no run is lost); do it at a quiet time.

### Layout after the cutover

| Thing           | Value                                                                                                                                                                                                                                                                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Container       | `commons-public-app-1`, project `commons-public`, image `ghcr.io/vekbui96/commons-public:<sha>` (in the VM: already there, an anonymous pull, or `docker build` in the VM from `git archive <sha>`; no GitHub token is stored anywhere)                                                                                                          |
| Stack           | `/srv/stacks/commons-public/`: `compose.yaml` + `compose.vm.yaml` (this repo, at that sha) + `stack.env` (TAG and the bind paths). `sudo docker compose -p commons-public --env-file /srv/stacks/commons-public/stack.env -f /srv/stacks/commons-public/compose.yaml -f /srv/stacks/commons-public/compose.vm.yaml ps`                           |
| Config          | `/srv/secrets/commons-public.env` (root, 600): `GATEWAY_TRUSTED_PROXIES=192.168.250.1`                                                                                                                                                                                                                                                           |
| Port            | `192.168.250.10:8792` only (the VM's internal-switch address). 8792 is in `/etc/homelab/ports`: ufw and DOCKER-USER admit it from `192.168.250.1` alone                                                                                                                                                                                          |
| Route           | Funnel :10000 → `http://127.0.0.1:8792` (unchanged) → `netsh interface portproxy` v4tov4 `127.0.0.1:8792` → `192.168.250.10:8792` (IP Helper service `iphlpsvc`, kept in the registry, survives reboots). `netsh interface portproxy show v4tov4` lists it                                                                                       |
| Data            | bind dirs instead of the named volumes: `/srv/data/commons-public/data` (10001, 700: `public.db`), `snapshot` (ve, 755: `public-tags.json`, mounted read-only), `export` (10001, 755: the hand-off copy)                                                                                                                                         |
| Sync            | task `\Commons\commons-public-vm-sync` (VeBui, S4U, at startup + every minute as a watchdog, restart on failure; a mutex keeps one copy) running `D:\services\commons-public\vm-sync\vm-sync.ps1` (this repo's `deploy/vm-sync.ps1`). Status `D:\services\commons-public\vm-sync\status.json`, log `D:\services\commons-public\logs\vm-sync.log` |
| Windows service | `commons-public` stopped, start type **Disabled**, not deleted, files kept (2-week rollback)                                                                                                                                                                                                                                                     |
| State           | `D:\vms\docker-host\state.json`: `commonsPublic = vm` (the hub's checks follow it)                                                                                                                                                                                                                                                               |

### Decisions (2026-12-02)

1. **Snapshot, Windows → VM: a host-side sync, push on change.** Option 2 above, as a long-running
   task rather than a hook in commons-api: commons-api runs as LocalSystem and would need the VM's
   ssh key and an outbound path, and its writer would block on the VM. The task polls the file's
   mtime/size every second; on a change with a new SHA-256 it copies the bytes with scp to
   `.public-tags.json.sync` in the snapshot bind dir and renames it over `public-tags.json` (atomic,
   so the gateway, which re-stats by mtime/size at most once a second, never reads half a file). The
   SHA-256 printed after the rename must match. **Measured: a change reaches the container in
   ~1.2 s** (rehearsal against a throwaway container in the VM, 2026-12-02). Every minute it also
   compares the VM's SHA-256 with the Windows file and pushes again on a mismatch. Through a reboot:
   the task starts at boot, the VM 90 s later; until ssh answers it backs off (5 s doubling to 60 s)
   and pushes on the first success. The container keeps the last pushed snapshot across VM reboots,
   so it serves the pre-reboot tag set for those seconds at most.
   Not ssh stdin: .NET's redirected stdin can put a UTF-8 BOM in front of the bytes (it depends on
   the console's input encoding), which changed the hash in the rehearsal.
2. **public.db, VM → Windows: a consistent copy every minute.** `docker exec commons-public-app-1
node dist/export.js /export/public.db` (`src/handoff.ts`): `VACUUM INTO` from a read-only
   connection is one read transaction, so the copy is a single point in time while the gateway keeps
   writing, and the live file is never touched; `integrity_check` on the copy, mode 644. The task
   scp's it next to `D:\services\commons-public\data\public.db` (inherits the folder's ACL), checks
   size, SHA-256 and the SQLite header, and swaps it in with ReplaceFile (retried while commons-api
   holds the file open; commons-api opens it read-only for milliseconds every few seconds). Skipped
   when nothing changed. commons-api needs **no change**: `readPublicRuns` opens the file fresh on
   every import, and the copy keeps `meta.instance` and the run ids, so its `{instance, lastId}`
   cursor carries on; a replaced file with the same instance just has more rows. **Extra lag: runs show
   up in private Commons within about a minute** (plus commons-api's own 5 s import throttle);
   accepted. Guards: the task refuses a copy whose highest run id is lower than one it already pulled
   for the same instance (the VM's data was reset or restored: a person decides), and never swaps
   while the Windows service `commons-public` is running (it owns the file then, e.g. after a
   rollback). The hub's offsite backup keeps snapshotting the Windows `public.db`, now this copy,
   at most a minute old (open question 4 below).
3. **Route: Funnel stays on `http://127.0.0.1:8792`; a loopback portproxy carries it to the VM.**
   The first run (2026-12-02, Funnel :10000 → `http://192.168.250.10:8792`) got **HTTP 502** through
   Funnel although the host reached the container. Cause: tailscaled on Windows binds its outbound
   sockets for non-loopback targets to the default-route NIC (`IP_UNICAST_IF`), so its dial to the
   internal switch left through Ethernet and never arrived. Reproduced read-only: a TCP connect from
   the host to `192.168.250.10:3001` works, the same connect bound to the default-route NIC
   (Ethernet, ifIndex 19) times out, bound to `vEthernet (docker-nat)` it works. Loopback targets are
   not bound, so the script adds `netsh interface portproxy add v4tov4 listenaddress=127.0.0.1
listenport=8792 connectaddress=192.168.250.10 connectport=8792` once the Windows service has
   stopped. iphlpsvc dials with normal routing, and the serve/Funnel config is not touched at all.
   `compose.vm.yaml` publishes on the VM's internal address only. The portproxy's connection
   leaves the host from `192.168.250.1` and Docker's DNAT keeps that source, so the gateway's TCP peer
   is `192.168.250.1`: `GATEWAY_TRUSTED_PROXIES=192.168.250.1` (not `loopback`: nothing in the
   container proxies). The portproxy is plain TCP, so tailscaled's `X-Forwarded-For` (real client
   address appended last) passes through unchanged and the gateway keys on its last entry. As
   before, any local process on the host could forge that header by connecting to 127.0.0.1:8792;
   that was already true with `loopback` trusted. The script proves it: through the portproxy, 12
   unknown-tag requests forwarded for one TEST-NET address get 429 while another gets 404 (distinct
   buckets), and a request through Funnel that spoofs the locked address still gets 404 (the same
   spoof probe runs against today's route first, as the baseline). The portproxy and the Windows
   service both want `127.0.0.1:8792`: the script stops the service before adding it, and removes
   it (and waits for the port to be free) before starting the service on any rollback. The service is
   Disabled, so it can't take the port at boot.

### Watching it

- Hub (`D:\hub\registry\health.yaml`, once `state.json` says `commonsPublic = vm`):
  `http:commons-public-local` checks `http://192.168.250.10:8792/health`, `vm:commons-public-app-1`
  the container, `vm:commons-public-sync` that `status.json` is ok and under 5 minutes old, and
  `svc:commons-public` reports the Disabled service as info. `http:commons-public-funnel` is unchanged
  and covers the portproxy (Funnel → 127.0.0.1:8792 → VM).
- By hand: `Get-Content D:\services\commons-public\vm-sync\status.json`;
  `ssh docker-host docker logs --tail 50 commons-public-app-1`;
  `Get-ScheduledTask -TaskPath \Commons\ -TaskName commons-public-vm-sync | Get-ScheduledTaskInfo`.
- One-off sync run for a diagnosis (stop the task first; the mutex allows one copy):
  `powershell -NoProfile -ExecutionPolicy Bypass -File D:\services\commons-public\vm-sync\vm-sync.ps1 -Once`.

### What breaks and what happens

| Failure                          | Effect                                                                                                                                                               | What to do                                                                                                    |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Sync task dead                   | snapshot changes stop reaching the gateway (a disabled tag keeps working), runs stop showing up in private Commons; the watchdog trigger restarts it within a minute | hub `vm:commons-public-sync` alerts after 5 min; look at the log                                              |
| VM down                          | public taps fail (Funnel answers 502); runs are safe in the VM                                                                                                       | `Start-VM docker-host`; `-Rollback` if it stays down                                                          |
| Portproxy gone or iphlpsvc down  | Funnel answers 502; the container is fine (`http:commons-public-local` ok, `http:commons-public-funnel` fails)                                                       | `netsh interface portproxy show v4tov4`; `Start-Service iphlpsvc`; re-add the line from decision 3 (elevated) |
| Container down                   | the same                                                                                                                                                             | `docker logs`; `sudo docker compose ... up -d` with the stack command above                                   |
| Copy refused (run ids went back) | the Windows copy stays as it was; `status.json` says why                                                                                                             | find out why the VM's `public.db` is older (a restore?), then move `status.json` aside to accept it           |

### Rollback

`cutover-commons-public.ps1 -Rollback` (2-week window): removes the sync task, removes the portproxy
(and points Funnel :10000 back to 127.0.0.1 if the first attempt had left it on the VM), takes a final
consistent export of the VM's `public.db` and copies it over the Windows file (after a
backup), sets the service Automatic and starts it, checks health locally and through Funnel, stops the
container (stack, bind dirs and image kept) and records `commonsPublic = windows`. If the Windows
side does not come up, it puts the portproxy and the sync back. A rerun of `-Apply` after a failed
or rolled-back attempt removes the old stopped container and moves leftover bind-dir data aside to
`/srv/data/commons-public/prev-<stamp>/` (the Windows copy is the authoritative one by then). After the 2 weeks: `npm run deploy -- -Remove`
(elevated) retires the NSSM service; keep `D:\services\commons-public\data` (the sync writes there).

## Open questions for cutover

1. ~~Route while Funnel :10000 is the front door~~: decided, a VM port (`192.168.250.10:8792`)
   reached through a loopback portproxy (Funnel can't dial the internal switch directly); see
   "docker-host VM". Phase 2 (Caddy) replaces it later.
2. ~~Caddy's client-IP setup behind cloudflared~~: decided (2026-12-12). homelab `stacks/edge`
   pins Caddy at `172.30.0.10` and cloudflared at `172.30.0.11`; Caddy trusts
   `Cf-Connecting-IP` only from cloudflared and sends it as the sole `X-Forwarded-For`. In the
   VM: `GATEWAY_TRUSTED_PROXIES=192.168.250.1,172.30.0.10` (Funnel path + edge path) while both
   run. Cutover: `homelab/hosts/server-pc/edge-cutover.ps1`, runbook `homelab/stacks/edge/README.md`.
3. ~~The hand-off option~~: option 2 (copy jobs) while commons-api is on Windows; option 1 once D8
   moves commons-api into the VM too.
4. Backups: the hub's offsite backup (`D:\hub\scripts\offsite-backup.ps1`) snapshots
   `D:\services\commons-public\data\public.db`; after the VM cutover that file is the sync's copy
   (at most a minute old), so it keeps working unchanged. The VM's own copy is also in the hub's
   weekly VM export. When commons-api moves too (D8), move the data into the platform backup
   (restic + `VACUUM INTO`).
