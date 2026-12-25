#!/bin/sh
# Starts a public Rendezvous relay on an empty Ubuntu or Debian server, or updates it. Run as root:
#   sh install.sh relay2.example.com
# The name must already point to this server, because the certificate is made for it.
set -eu
HOST=${1:?usage: install.sh <name of the relay, such as relay2.example.com>}
case $HOST in *[!a-z0-9.-]* | -* | *..* | .* | *.) echo "not a host name: $HOST" >&2; exit 2 ;; *.*) ;; *) echo "not a full host name: $HOST" >&2; exit 2 ;; esac
[ "$(id -u)" = 0 ] || { echo "run this as root (sudo sh install.sh $HOST)" >&2; exit 2; }
DIR=${RELAY_DIR:-/opt/rendezvous-relay}
FROM=https://raw.githubusercontent.com/omernesh/rendezvous/${RELAY_REF:-main}/impl/deploy/relay/public

command -v curl >/dev/null || { apt-get update && apt-get install -y curl; }
docker compose version >/dev/null 2>&1 || curl -fsSL https://get.docker.com | sh

mkdir -p "$DIR/relay" "$DIR/data" "$DIR/caddy"
cd "$DIR"
chown 1000:1000 data   # the relay does not run as root
for f in docker-compose.yml Caddyfile relay/strfry.conf relay/policy.awk relay/prune.sh relay/start.sh; do
  curl -fsSL "$FROM/$f" -o "$f.new"
done
for f in docker-compose.yml Caddyfile relay/strfry.conf relay/policy.awk relay/prune.sh relay/start.sh; do mv "$f.new" "$f"; done
grep -v '^RELAY_HOST=' .env > .env.new 2>/dev/null || true
echo "RELAY_HOST=$HOST" >> .env.new
mv .env.new .env

# Some images (Oracle's Ubuntu) refuse everything but SSH in iptables.
saved=
for t in iptables ip6tables; do
  command -v $t >/dev/null && $t -S INPUT 2>/dev/null | grep -q -- '-j REJECT' || continue
  for p in 80 443; do
    $t -C INPUT -p tcp --dport $p -j ACCEPT 2>/dev/null || $t -I INPUT -p tcp --dport $p -j ACCEPT
  done
  saved=1
done
[ -z "$saved" ] || ! command -v netfilter-persistent >/dev/null || netfilter-persistent save

docker compose up -d --force-recreate
i=0
until curl -fsS -m 5 -H 'Accept: application/nostr+json' "https://$HOST/" >/dev/null 2>&1; do
  i=$((i + 1))
  if [ $i -ge 30 ]; then
    echo "The relay runs, but https://$HOST/ does not answer yet. Does $HOST point to this server, and are ports 80 and 443 open?" >&2
    echo "Look at: cd $DIR && docker compose logs caddy" >&2
    exit 1
  fi
  sleep 4
done
echo "The relay is ready: wss://$HOST"
