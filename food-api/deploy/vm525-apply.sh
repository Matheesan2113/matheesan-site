#!/bin/bash
# food-lookup-apply.sh — run as root on VM525 (staged via orca-worker-gate).
# Extracts food-api code into /opt/stacks/food-lookup, installs the root-only env
# file, builds/starts the container on media-network, clones NPM host 2 (public)
# to food-api.matheesan.ca -> food-lookup:8788, and upserts the public A record.
set -euo pipefail
cd "$(dirname "$0")"
STAGE_DIR=$(pwd -P)
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
STACK=/opt/stacks/food-lookup
TAR=food-lookup-code.tar.gz
ENVFILE=food-lookup.env
HELPER=npm-host-edit.js
R53=route53-upsert.py

[ "$(id -u)" = 0 ] || { echo "must run as root" >&2; exit 1; }
for f in "$TAR" "$ENVFILE" "$HELPER" "$R53"; do
  [ -s "$STAGE_DIR/$f" ] || { echo "missing staged file: $f" >&2; exit 1; }
done
cleanup_env() { rm -f "$STAGE_DIR/$ENVFILE"; }
trap cleanup_env EXIT

echo "== validating archive =="
for entry in $(tar -tzf "$TAR"); do
  case "$entry" in
    Dockerfile|.dockerignore|docker-compose.yml|server.mjs|lookup.mjs|./Dockerfile|./.dockerignore|./docker-compose.yml|./server.mjs|./lookup.mjs) ;;
    *) echo "unexpected archive entry: $entry" >&2; exit 1 ;;
  esac
done
docker network inspect media-network >/dev/null 2>&1 || { echo "media-network missing" >&2; exit 1; }

echo "== backing up and extracting stack =="
mkdir -p /opt/stacks/food-lookup.backups
BK=/opt/stacks/food-lookup.backups/$STAMP
mkdir -p "$BK"
if [ -d "$STACK" ]; then
  find "$STACK" -mindepth 1 -maxdepth 1 ! -name data ! -name .env -exec cp -a {} "$BK/" \; 2>/dev/null || true
fi
mkdir -p "$STACK"
tar -xzf "$TAR" -C "$STACK"
install -m 0600 -o root -g root "$ENVFILE" "$STACK/.env"
cleanup_env
mkdir -p "$STACK/data"
chown 1000:1000 "$STACK/data"
chmod 700 "$STACK/data"

echo "== building and starting container =="
cd "$STACK"
docker compose -f docker-compose.yml up -d --build

status=missing
for _ in $(seq 1 60); do
  status=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' food-lookup 2>/dev/null || echo missing)
  [ "$status" = healthy ] && break
  sleep 2
done
if [ "$status" != healthy ]; then
  echo "container did not become healthy (status=$status)" >&2
  docker logs --tail 60 food-lookup 2>&1 || true
  exit 1
fi
echo "== verifying internal health (Google configured) =="
docker exec food-lookup node -e "fetch('http://127.0.0.1:8788/health').then(async (r) => { const b = await r.json(); console.log(JSON.stringify({ ok: b.ok, googleConfigured: b.googleConfigured, googleAvailable: b.googleAvailable, placesDailyCap: b.placesDailyCap })); process.exit(r.ok && b.googleConfigured ? 0 : 1); }).catch((e) => { console.error(e.message); process.exit(1); })"

echo "== ensuring NPM host food-api.matheesan.ca =="
if docker exec nginx-proxy-manager sh -c "grep -l 'food-api.matheesan.ca' /data/nginx/proxy_host/*.conf 2>/dev/null | head -1" | grep -q .; then
  echo "NPM host food-api.matheesan.ca already present"
else
  clone_out=$(docker exec -i nginx-proxy-manager node - clone 2 food-api food-lookup 8788 "$STAMP" < "$STAGE_DIR/$HELPER")
  printf '%s\n' "$clone_out"
  printf '%s\n' "$clone_out" | grep -q 'food-api.matheesan.ca' || { echo "NPM clone did not report success" >&2; exit 1; }
fi

echo "== ensuring Route53 A record =="
ip=$(docker exec nginx-proxy-manager /opt/certbot/bin/python -c "import urllib.request; print(urllib.request.urlopen('https://api.ipify.org', timeout=10).read().decode().strip())")
if ! [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
  echo "could not determine public IPv4: $ip" >&2
  exit 1
fi
dns_out=$(docker exec -i nginx-proxy-manager /opt/certbot/bin/python - upsert food-api.matheesan.ca "$ip" 300 < "$STAGE_DIR/$R53")
printf '%s\n' "$dns_out"
printf '%s\n' "$dns_out" | grep -q '^UPSERT food-api.matheesan.ca.' || { echo "Route53 upsert did not confirm" >&2; exit 1; }

echo "OK: food-lookup deployed (stack backup $BK, public IP $ip)"
