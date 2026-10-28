#!/usr/bin/env bash
# Run over SSH. The deployment state is outside the public index directory.
set -euo pipefail
umask 022

root=${1:?site root required}
release=${2:?release ID required}
checksum=${3:?archive SHA-256 required}
site_url=${4:?site URL required}
[[ "$root" == /*/index && "$root" != *"'"* ]] || exit 2
[[ "$release" =~ ^[0-9]+-[0-9]+$ ]] || exit 2
[[ "$checksum" =~ ^[a-f0-9]{64}$ ]] || exit 2
[[ "$site_url" =~ ^https://[a-zA-Z0-9.-]+$ ]] || exit 2
test -d "$root/artifacts"
test -s "$root/index.html"

state="${root%/index}/.deploy"
archive="$state/incoming/$release.tar.gz"
stage="$state/releases/$release"
mkdir -p "$state/releases"
chmod 700 "$state"
exec 9>"$state/deploy.lock"
flock -w 300 9
test ! -e "$stage"
mkdir -m 700 "$stage"
printf '%s  %s\n' "$checksum" "$archive" | sha256sum --check --status

# Only the application paths may be extracted, never baked or legacy assets.
while IFS= read -r entry; do
  case "$entry" in
    index.html|map-engine-logo.png|map-engine-mark.png|assets|assets/*) ;;
    *) echo "Unexpected archive entry: $entry" >&2; exit 1 ;;
  esac
  [[ "/$entry/" != *'/../'* && "/$entry/" != *'/./'* ]] || exit 1
done < <(tar -tzf "$archive")
if tar -tvzf "$archive" | awk 'substr($0,1,1) != "-" && substr($0,1,1) != "d" { bad=1 } END { exit !bad }'; then
  echo 'Archive contains a link or special file' >&2
  exit 1
fi
tar -xzf "$archive" --no-same-owner --no-same-permissions -C "$stage"
test -s "$stage/index.html"
test -d "$stage/assets"
test -s "$stage/map-engine-logo.png"
test -s "$stage/map-engine-mark.png"

# Refuse to touch a site whose current response is already being rewritten.
host=${site_url#https://}
curl --fail --silent --show-error --connect-timeout 10 --max-time 30 \
  --retry 2 --resolve "$host:443:127.0.0.1" \
  "$site_url/index.html?deployment=preflight-$release" -o "$stage/preflight-index.html"
if ! cmp -- "$root/index.html" "$stage/preflight-index.html"; then
  echo 'Origin modifies index.html; refusing to publish before the rewrite is resolved.' >&2
  exit 1
fi

cp -- "$root/index.html" "$stage/previous-index.html"
published=0
finish() {
  status=$?
  trap - EXIT HUP INT TERM
  if [ "$status" -ne 0 ] && [ "$published" -eq 1 ]; then
    cp -- "$stage/previous-index.html" "$root/.index-rollback-$release"
    chmod 644 "$root/.index-rollback-$release"
    mv -f -- "$root/.index-rollback-$release" "$root/index.html"
    echo 'Verification failed; restored the previous index.html.' >&2
  fi
  rm -f -- "$root/.index-deploy-$release"
  exit "$status"
}
trap finish EXIT
trap 'exit 1' HUP INT TERM

# Never delete existing files: open clients still need their old hashed bundles.
mkdir -p "$root/assets"
cp -R -- "$stage/assets/." "$root/assets/"
find "$stage/assets" -type f -printf '%P\n' | while IFS= read -r asset; do
  chmod 644 "$root/assets/$asset"
done
cp -- "$stage/map-engine-logo.png" "$stage/map-engine-mark.png" "$root/"
chmod 644 "$root/map-engine-logo.png" "$root/map-engine-mark.png"
cp -- "$stage/index.html" "$root/.index-deploy-$release"
chmod 644 "$root/.index-deploy-$release"
published=1
mv -f -- "$root/.index-deploy-$release" "$root/index.html"

# Bypass the public CDN and verify the exact bytes served by local OpenResty.
curl --fail --silent --show-error --connect-timeout 10 --max-time 30 \
  --retry 2 --resolve "$host:443:127.0.0.1" \
  "$site_url/index.html?deployment=$release" -o "$stage/served-index.html"
cmp -- "$stage/index.html" "$stage/served-index.html"
curl --fail --silent --show-error --connect-timeout 10 --max-time 30 \
  --retry 2 --resolve "$host:443:127.0.0.1" \
  "$site_url/artifacts/items-v1.json" -o /dev/null

rm -f -- "$archive"
echo "Deployed $release; origin verified; previous index saved in $stage/previous-index.html"
