#!/usr/bin/env bash
# Smoke test for the container image, run through deploy/compose.yaml itself (the file a
# cutover would use), with throwaway config and empty volumes. Used by .github/workflows/ci.yml.
#
#   bash deploy/ci-smoke.sh <tag>     # image ghcr.io/vekbui96/commons-public:<tag>, built locally
#
# Needs: docker with compose v2, curl, jq, sudo (writes /srv/secrets). Linux runner only: it talks
# to the container on its edge-network IP because the stack publishes no ports. The runner host
# plays Caddy: its address on the test edge network (172.30.0.1) is the trusted proxy.
set -euo pipefail

TAG="${1:?usage: ci-smoke.sh <tag>}"
IMAGE="ghcr.io/vekbui96/commons-public:${TAG}"
HERE="$(cd "$(dirname "$0")" && pwd)"
COMPOSE=(docker compose -f "$HERE/compose.yaml")
SECRETS=/srv/secrets/commons-public.env
SUBNET=172.30.0.0/24
PROXY=172.30.0.1          # the bridge gateway = the runner host = "Caddy" for this test
KEY=AAAAAAAAAAAAAAAAAAAAAAAA   # the contract's test vector
KEY_HASH=1bda9f0aed80857d43c9329457f28b1ca29f736a0c539901e1ba16a909eb07b4
export TAG

fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }
ok() { echo "ok - $*"; }

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "---- container logs ----" >&2
    "${COMPOSE[@]}" logs --no-color 2>&1 | tail -n 100 >&2 || true
  fi
  "${COMPOSE[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || true
  docker volume rm commons-public-data commons-public-snapshot >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT

# 1. The image's default user is 10001; /app holds only the runtime; no package managers.
uid="$(docker run --rm --entrypoint id "$IMAGE" -u)"
[ "$uid" = "10001" ] || fail "image default uid is $uid, want 10001"
ok "image USER is 10001"
contents="$(docker run --rm --entrypoint sh "$IMAGE" -c 'ls -A /app | tr "\n" " "')"
[ "$contents" = "dist node_modules package.json " ] || fail "/app holds: $contents"
docker run --rm --entrypoint sh "$IMAGE" -c '! command -v npm && ! command -v yarn && ! command -v corepack' >/dev/null \
  || fail "a package manager is still in the image"
ok "/app holds dist, node_modules, package.json; no npm/yarn/corepack"

# 2. Without GATEWAY_TRUSTED_PROXIES the container refuses to start (no silent one-bucket rate limit).
if out="$(docker run --rm "$IMAGE" 2>&1)"; then fail "started without GATEWAY_TRUSTED_PROXIES"; fi
echo "$out" | grep -q 'GATEWAY_TRUSTED_PROXIES' || fail "unexpected refusal: $out"
ok "refuses to start without GATEWAY_TRUSTED_PROXIES"

# 3. Throwaway config. GATEWAY_HOST=127.0.0.1 is what the Windows service carries: compose's
#    `environment:` must override it, or Caddy could never reach the gateway.
sudo mkdir -p /srv/secrets
printf '%s\n' "GATEWAY_TRUSTED_PROXIES=loopback,$PROXY" 'GATEWAY_HOST=127.0.0.1' | sudo tee "$SECRETS" >/dev/null
sudo chown "$(id -u):$(id -g)" "$SECRETS"
chmod 600 "$SECRETS"
docker network inspect edge >/dev/null 2>&1 || docker network create --subnet "$SUBNET" edge >/dev/null
gw="$(docker network inspect -f '{{(index .IPAM.Config 0).Gateway}}' edge)"
[ "$gw" = "$PROXY" ] || fail "edge gateway is $gw, want $PROXY"

# 4. A snapshot in the (empty) snapshot volume, written the way commons-api writes it: temp + rename.
write_snapshot() {
  docker run --rm -u 0 -v commons-public-snapshot:/snapshot --entrypoint node "$IMAGE" -e '
    const fs = require("node:fs");
    const tags = JSON.parse(process.argv[1]);
    fs.writeFileSync("/snapshot/.tmp", JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), tags }));
    fs.chmodSync("/snapshot/.tmp", 0o644);
    fs.renameSync("/snapshot/.tmp", "/snapshot/public-tags.json");' "$1"
}
"${COMPOSE[@]}" up --no-start >/dev/null 2>&1   # creates the networks and both volumes, empty
write_snapshot "[{\"id\":\"cat-fed\",\"name\":\"Fed the cat\",\"keyHash\":\"$KEY_HASH\",\"action\":{\"type\":\"log\",\"params\":{\"label\":\"Fed the cat\"}}}]"

# 5. Up, and wait for the compose healthcheck to report healthy.
"${COMPOSE[@]}" up -d --wait --wait-timeout 120
cid="$("${COMPOSE[@]}" ps -q app)"
[ -n "$cid" ] || fail "no container for service app"
ok "compose up; healthcheck healthy"
ip="$(docker inspect -f '{{(index .NetworkSettings.Networks "edge").IPAddress}}' "$cid")"
[ -n "$ip" ] || fail "container has no edge-network IP"
base="http://$ip:8792"
docker inspect -f '{{json (index .NetworkSettings.Networks "edge").Aliases}}' "$cid" | jq -e 'index("commons-public") != null' >/dev/null \
  || fail "no commons-public alias on edge"
ok "edge alias commons-public"

# 6. No host ports published (public BFF: reached only through Caddy on edge).
ports="$(docker inspect -f '{{json .NetworkSettings.Ports}}' "$cid" | jq '[.[] | select(. != null)] | length')"
[ "$ports" = "0" ] || fail "host ports published: $(docker port "$cid")"
ok "no host ports"

# 7. Health in the standard shape, version baked in, snapshot loaded.
health="$(curl -fsS "$base/health")"
echo "$health"
echo "$health" | jq -e '.ok == true and .app == "commons-public" and .service == "commons-public" and .checks.db.ok == true and .checks.snapshot.ok == true' >/dev/null \
  || fail "/health shape"
commit="${BUILD_COMMIT:-}"
echo "$health" | jq -e --arg c "${commit:0:7}" 'if $c == "" then true else (.version | endswith("+" + $c)) end' >/dev/null \
  || fail "/health version lacks the commit"
ok "/health 200, standard shape (reached on the edge IP, so the GATEWAY_HOST override held)"

# 8. Tag read + run: snapshot read through the read-only directory mount, public.db written to /data.
c=(-H "X-Forwarded-For: 192.0.2.10" -H "X-Tag-Key: $KEY")
curl -fsS "${c[@]}" "$base/public/v1/nfc/t/cat-fed" | jq -e '.ok == true and .tag.id == "cat-fed"' >/dev/null || fail "tag read"
curl -fsS "${c[@]}" -H 'Content-Type: application/json' -d '{}' "$base/public/v1/nfc/t/cat-fed/run" \
  | jq -e '.ok == true and .run.message == "Logged"' >/dev/null || fail "tag run"
code="$(curl -s -o /dev/null -w '%{http_code}' -H "X-Forwarded-For: 192.0.2.11" "$base/public/v1/nfc/t/abc")"
[ "$code" = "404" ] || fail "unknown tag returned $code"
docker exec "$cid" sh -c 'stat -c "%u %n" /data/public.db' | grep -q '^10001 /data/public.db$' || fail "public.db not owned by 10001"
ok "tag read 200, run 200 (public.db written by 10001), unknown tag 404"

# 8b. The public.db hand-off copy (RUNBOOK.md, "docker-host VM"): export.js next to the running
#     gateway, as uid 10001, VACUUM INTO a writable path (here the tmpfs; in the VM /export).
out="$(docker exec "$cid" node dist/export.js /tmp/handoff.db)"
echo "$out"
echo "$out" | jq -e '.ok == true and .maxId >= 1 and .runs >= 1 and (.instance | length) >= 8 and (.sha256 | length) == 64' >/dev/null \
  || fail "export.js: $out"
docker exec "$cid" sh -c 'stat -c "%a" /tmp/handoff.db' | grep -qx '644' || fail "export copy is not mode 644"
if docker exec "$cid" node dist/export.js /app/x.db >/dev/null 2>&1; then fail "export wrote into the read-only root"; fi
ok "export.js makes a consistent copy with the run (mode 644); fails cleanly on a read-only target"

# 9. The snapshot is replaced by rename (as commons-api does it) and the gateway sees the new one.
write_snapshot '[]'
sleep 2
code="$(curl -s -o /dev/null -w '%{http_code}' -H "X-Forwarded-For: 192.0.2.12" -H "X-Tag-Key: $KEY" "$base/public/v1/nfc/t/cat-fed")"
[ "$code" = "404" ] || fail "tag still served after the snapshot dropped it ($code)"
ok "snapshot replaced by rename is picked up (directory mount)"

# 10. X-Forwarded-For: believed from the trusted proxy, not from another container on edge.
#     The 11th tag_unavailable answer in a minute locks that IP out for 10 minutes: the 12th is 429.
for i in $(seq 1 12); do
  code="$(curl -s -o /dev/null -w '%{http_code}' -H "X-Forwarded-For: 198.51.100.1" "$base/public/v1/nfc/t/nope$i")"
done
[ "$code" = "429" ] || fail "12th unknown-tag request for one forwarded IP was $code, want 429"
code="$(curl -s -o /dev/null -w '%{http_code}' -H "X-Forwarded-For: 198.51.100.2" "$base/public/v1/nfc/t/nope")"
[ "$code" = "404" ] || fail "a different forwarded IP was $code, want 404 (XFF from the proxy ignored?)"
ok "XFF from the trusted proxy picks the rate-limit bucket"
last="$(docker run --rm --network edge --entrypoint node "$IMAGE" -e '
  (async () => {
    let s = 0;
    for (let i = 1; i <= 12; i++) {
      const r = await fetch(process.argv[1] + "/public/v1/nfc/t/nope" + i, { headers: { "X-Forwarded-For": "198.51.100." + (100 + i) } });
      s = r.status;
    }
    console.log(s);
  })();' "http://commons-public:8792")"
[ "$last" = "429" ] || fail "an untrusted edge peer rotating XFF got $last on the 12th, want 429"
ok "XFF from an untrusted edge peer is ignored (keyed on its own address)"

# 11. node is PID 1 and runs as 10001; the root filesystem is read-only.
# (/proc/1/comm is the main thread's name, which Node changes; the cmdline is what ran.)
pid1="$(docker exec "$cid" cat /proc/1/cmdline | tr -s '\000' ' ')"
case "$pid1" in node\ *dist/index.js*) ;; *) fail "PID 1 is: $pid1" ;; esac
puid="$(docker exec "$cid" awk '/^Uid:/{print $2}' /proc/1/status)"
[ "$puid" = "10001" ] || fail "node runs as uid $puid"
ok "node is PID 1 and runs as uid 10001"
[ "$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' "$cid")" = "true" ] || fail "ReadonlyRootfs not set"
if docker exec "$cid" sh -c 'echo x > /app/smoke' 2>/dev/null; then fail "write to /app succeeded"; fi
if docker exec "$cid" sh -c 'echo x > /snapshot/smoke' 2>/dev/null; then fail "write to /snapshot succeeded"; fi
docker exec "$cid" sh -c 'echo x > /tmp/smoke' || fail "write to /tmp (tmpfs) failed"
ok "rootfs and /snapshot read-only, /tmp writable"

# 12. stdout logs are JSON lines; none holds the key, a tag id or a forwarded IP.
out_logs="$(docker logs "$cid" 2>/dev/null)"
logs="$(docker logs "$cid" 2>&1)"
echo "$out_logs" | jq -e -s 'length > 0 and all(.[]; .app == "commons-public")' >/dev/null || fail "logs are not all JSON"
for s in "$KEY" cat-fed 192.0.2.10 198.51.100.1; do
  if echo "$logs" | grep -qF "$s"; then fail "logs contain $s"; fi
done
ok "stdout logs are JSON, no key, tag id or IP"

echo "memory: $(docker stats --no-stream --format '{{.MemUsage}}' "$cid")"

# 13. SIGTERM: clean exit (code 0) inside stop_grace_period.
"${COMPOSE[@]}" stop -t 10 app
[ "$(docker inspect -f '{{.State.ExitCode}}' "$cid")" = "0" ] || fail "exit code after SIGTERM: $(docker inspect -f '{{.State.ExitCode}}' "$cid")"
ok "clean exit on SIGTERM"

echo "SMOKE PASS"
