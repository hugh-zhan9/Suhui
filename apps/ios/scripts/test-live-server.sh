#!/usr/bin/env bash
set -euo pipefail

repo="$(cd "$(dirname "$0")/../../.." && pwd)"
scratch="$(mktemp -d)"
server_pid=
cleanup() {
    local result=$?
    trap - EXIT
    if [[ -n "$server_pid" ]]; then
        if kill -0 "$server_pid" 2>/dev/null; then
            kill -TERM "$server_pid"
        fi
        if wait "$server_pid" && [[ ! -e "$scratch/.suhui-server.lock" ]]; then
            echo "Live server stopped with exit code 0 and released its data lock"
        else
            cat "$scratch/server.log" >&2
            result=1
        fi
    fi
    rm -rf "$scratch"
    exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
export SUHUI_PASSWORD="$(uuidgen)"
export SUHUI_AUTH_TOKEN="$(uuidgen)"
export SUHUI_LIVE_SERVER_PASSWORD="$SUHUI_PASSWORD"
export SUHUI_LIVE_SERVER_STATIC_TOKEN="$SUHUI_AUTH_TOKEN"
(
    cd "$scratch"
    unset DB_CONN
    DB_TYPE=sqlite SUHUI_BONJOUR=0 exec node "$repo/apps/server/dist/index.mjs" \
        --host 127.0.0.1 --port 0 --data-dir "$scratch" --refresh-interval-ms 0 --no-qr
) >"$scratch/server.log" 2>&1 &
server_pid=$!

address=
for ((attempt = 0; attempt < 100; attempt++)); do
    address="$(sed -n 's/^Suhui server listening on //p' "$scratch/server.log")"
    if [[ -n "$address" ]]; then break; fi
    if ! kill -0 "$server_pid" 2>/dev/null; then break; fi
    sleep 0.1
done
if [[ -z "$address" ]]; then
    cat "$scratch/server.log" >&2
    exit 1
fi
export SUHUI_LIVE_SERVER_URL="$address"

sqlite3 -bail -cmd '.timeout 5000' "$scratch/suhui.db" <<'SQL'
BEGIN;
INSERT INTO feeds (id, title, url) VALUES ('live-feed', 'Live feed', 'https://example.test/rss');
INSERT INTO subscriptions (id, type, feed_id, user_id, view, is_private)
VALUES ('live-subscription', 'feed', 'live-feed', 'local', 0, 0);
INSERT INTO entries (id, guid, feed_id, title, content, published_at, inserted_at, read)
VALUES ('live-entry', 'live-entry', 'live-feed', 'Suhui live fixture',
        '<p>Article body for the live test.</p>', 1, 2, 0);
COMMIT;
SQL

cd "$repo"
swift test --package-path apps/ios/SuhuiCore --filter LiveServerIntegrationTests
