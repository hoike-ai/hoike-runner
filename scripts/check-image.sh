#!/usr/bin/env bash
# Checks a built runner image: it runs as a non-root user, holds no secret, and starts the entry. Usage: check-image.sh [image]  (default hoike/runner:r8b)
set -uo pipefail
IMAGE="${1:-hoike/runner:r8b}"
fail=0
ok()  { printf 'ok    %s\n' "$*"; }
bad() { printf 'FAIL  %s\n' "$*"; fail=1; }

user=$(docker run --rm --entrypoint id "$IMAGE" -u)
[ "$user" != 0 ] && ok "runs as uid $user, not root" || bad "runs as root"
cfg=$(docker image inspect "$IMAGE" --format '{{.Config.User}}')
[ -n "$cfg" ] && [ "$cfg" != root ] && [ "$cfg" != 0 ] && ok "image sets USER $cfg" || bad "image does not set a non-root USER"

# 1. No environment variable in the image names a secret, and none holds a runner key.
envs=$(docker image inspect "$IMAGE" --format '{{range .Config.Env}}{{println .}}{{end}}')
if printf '%s\n' "$envs" | grep -Eiq '(KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL)[A-Z_]*='; then bad "an image environment variable looks like a secret: $(printf '%s\n' "$envs" | grep -Ei '(KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL)[A-Z_]*=' | sed 's/=.*/=<hidden>/')"; else ok "no secret-like environment variable in the image"; fi
# 2. Nothing in the build history carries one.
if docker history --no-trunc --format '{{.CreatedBy}}' "$IMAGE" | grep -Eiq 'hoike_rnk_|AKIA[0-9A-Z]{16}|BEGIN [A-Z ]*PRIVATE KEY|(SECRET|TOKEN|PASSWORD)=[^ ]'; then bad "the build history holds a secret"; else ok "no secret in the build history"; fi
# 3. No file of ours or of the account's home holds one.
hits=$(docker run --rm --entrypoint sh "$IMAGE" -c "grep -rIlE 'hoike_rnk_[A-Za-z0-9_-]{10,}|AKIA[0-9A-Z]{16}|BEGIN [A-Z ]*PRIVATE KEY' /app/dist /app/package.json /home/node /etc/environment /etc/hoike /run 2>/dev/null; true")
[ -z "$hits" ] && ok "no key, AWS id or private key in /app/dist, /home/node or /etc" || bad "files holding a secret: $hits"
# 4. No .env or credentials file anywhere we put things.
files=$(docker run --rm --entrypoint sh "$IMAGE" -c "find /app /home/node -maxdepth 3 \( -name '.env*' -o -name 'credentials' -o -name '*.pem' -o -name '*.key' -o -name '.npmrc' \) -not -path '*/node_modules/*' 2>/dev/null; true")
[ -z "$files" ] && ok "no .env, credentials, .npmrc or key file" || bad "unexpected files: $files"
# 5. The entry runs, and refuses to start with no settings (exit 78) without printing anything but what to set.
out=$(docker run --rm "$IMAGE" serve 2>&1); code=$?
[ "$code" = 78 ] && ok "serve with no settings exits 78: $(printf '%s' "$out" | tail -1 | cut -c1-90)" || bad "serve with no settings exited $code: $out"
out=$(docker run --rm -e HOIKE_URL=http://x -e HOIKE_RUNNER_KEY=hoike_rnk_0123456789abcdef -e HOIKE_RUNNER_TYPE=hosted "$IMAGE" serve 2>&1); code=$?
{ [ "$code" = 78 ] && ! printf '%s' "$out" | grep -q hoike_rnk_; } && ok "hosted with no egress proxy exits 78, and never prints the key" || bad "hosted without a proxy: exit $code: $out"
# 5b. The hosted runner's key file: readable by everyone, or missing, stops it with a clear message and exit 78. (The owner-only case and an unreadable file are tested
# on real files in serve.test.ts: from a Mac host the mounted file's owner is not meaningful.) The folder is under $HOME, which Colima shares.
kdir=$(mktemp -d "$HOME/.hoike-keycheck.XXXXXX"); trap 'rm -rf "$kdir"' EXIT
printf 'hoike_rnk_0123456789abcdefghij\n' > "$kdir/runner.key"; chmod 0644 "$kdir/runner.key"
out=$(docker run --rm -v "$kdir/runner.key:/run/secrets/hoike-runner-key:ro" -e HOIKE_URL=http://x -e HOIKE_RUNNER_KEY_FILE=/run/secrets/hoike-runner-key -e HOIKE_RUNNER_TYPE=hosted -e HOIKE_EGRESS_PROXY=http://egress:4750 "$IMAGE" serve 2>&1); code=$?
{ [ "$code" = 78 ] && printf '%s' "$out" | grep -q 'every user' && ! printf '%s' "$out" | grep -q 0123456789abcdef; } && ok "hosted with a world-readable key file exits 78 and says so, without the key" || bad "hosted with a 0644 key file: exit $code: $out"
out=$(docker run --rm -e HOIKE_URL=http://x -e HOIKE_RUNNER_KEY_FILE=/run/secrets/nope -e HOIKE_RUNNER_TYPE=hosted -e HOIKE_EGRESS_PROXY=http://egress:4750 "$IMAGE" serve 2>&1); code=$?
{ [ "$code" = 78 ] && printf '%s' "$out" | grep -q 'is missing'; } && ok "hosted with no key file exits 78 and says it is missing" || bad "hosted with no key file: exit $code: $out"
out=$(printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"1"}}}' | docker run --rm -i "$IMAGE" mcp 2>/dev/null)
printf '%s' "$out" | grep -q '"name":"hoike-runner"' && ok "mcp answers over stdio" || bad "mcp did not answer: $(printf '%s' "$out" | head -c 200)"
# 6. Chromium and the pinned agent-browser are there.
v=$(docker run --rm --entrypoint agent-browser "$IMAGE" --version 2>&1 | head -1)
case "$v" in *0.27.0*) ok "agent-browser $v";; *) bad "agent-browser version: $v";; esac
docker run --rm --entrypoint chromium "$IMAGE" --version >/dev/null 2>&1 && ok "chromium present" || bad "chromium missing"
exit $fail
