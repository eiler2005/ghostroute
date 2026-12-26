#!/bin/sh
# Run as root inside a versioned release on the Console host.
set -eu
umask 077
base=/opt/ghostroute-traffic-intelligence
stamp=${PWD##*/}
test "$PWD" = "$base/releases/$stamp"
printf '%s\n' "$stamp" | grep -Eq '^[0-9a-f]{40}$'
exec 9>"$base/activate.lock"
flock -n 9
previous=
if test -f "$base/active"; then
    previous=$(cat "$base/active")
    printf '%s\n' "$previous" | grep -Eq '^[0-9a-f]{40}$'
    test -f "$base/releases/$previous/vps/.env"
fi
if docker inspect ghostroute-traffic-intelligence >/dev/null 2>&1; then
    test -n "$previous"
    test "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' ghostroute-traffic-intelligence)" = ghostroute-traffic-intelligence
fi

# A separate local tag keeps the same image layers across Console upgrades.
unset TRAFFIC_RUNTIME_IMAGE
if test ! -f vps/.env; then
    image=$(docker inspect -f '{{.Image}}' ghostroute-console)
    tag="ghostroute-traffic-intelligence:$stamp"
    docker image tag "$image" "$tag"
    printf 'TRAFFIC_RUNTIME_IMAGE=%s\n' "$tag" > vps/.env.new
    mv vps/.env.new vps/.env
fi
compose() {
    TRAFFIC_ANALYZER_REVISION="${PWD##*/}" docker compose --env-file vps/.env -f vps/compose.yaml "$@"
}
compose config --quiet
# Verify the runtime and the current snapshot format without touching published output.
tag=$(sed -n 's/^TRAFFIC_RUNTIME_IMAGE=//p' vps/.env)
test "$tag" = "ghostroute-traffic-intelligence:$stamp"
docker run --rm --pull never --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges --pids-limit 48 --memory 1152m --memory-swap 1152m \
    --cpus 0.5 --user 10000:10000 --ulimit core=0 \
    --mount "type=bind,src=$PWD/bin,dst=/analysis/bin,readonly" \
    --mount "type=bind,src=$PWD/lib,dst=/analysis/lib,readonly" \
    --mount type=bind,src=/var/lib/ghostroute-network-catalog,dst=/catalog,readonly \
    --mount type=bind,src=/opt/ghostroute-console/data/snapshots,dst=/snapshots,readonly \
    --tmpfs /out:rw,noexec,nosuid,nodev,size=2m,uid=10000,gid=10000,mode=0700 \
    --env "TRAFFIC_ANALYZER_REVISION=$stamp" --workdir /analysis --entrypoint node "$tag" --max-old-space-size=640 \
    bin/traffic-snapshot.mjs /snapshots /out

if compose up -d --no-build --wait --wait-timeout 200 traffic-types; then
    printf '%s\n' "$stamp" > "$base/active.new"
    mv "$base/active.new" "$base/active"
else
    if test -n "$previous"; then
        cd "$base/releases/$previous"
        compose up -d --no-build --wait --wait-timeout 200 traffic-types
    else
        compose down
    fi
    exit 1
fi
