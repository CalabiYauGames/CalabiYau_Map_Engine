#!/usr/bin/env bash
# Run over SSH. The deployment state is outside the public site directory.
set -euo pipefail
umask 022

root=${1:?site root required}
root=${root%/}
release=${2:?release ID required}
checksum=${3:?archive SHA-256 required}
[[ "$root" == /* && "$root" != / && "$root" != *"'"* ]] || exit 2
[[ "$release" =~ ^[0-9]+-[0-9]+$ ]] || exit 2
[[ "$checksum" =~ ^[a-f0-9]{64}$ ]] || exit 2
test -d "$root/artifacts"
test -s "$root/index.html"

state="${root%/*}/.deploy"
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
    index.html|guide.html|manifest.json|map-engine-logo.png|map-engine-mark.png|robots.txt|sitemap.xml|assets|assets/*) ;;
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
test -s "$stage/guide.html"
test -s "$stage/manifest.json"
test -d "$stage/assets"
test -s "$stage/map-engine-logo.png"
test -s "$stage/map-engine-mark.png"
test -s "$stage/robots.txt"
test -s "$stage/sitemap.xml"

# The hosted legacy editor has its own assets. Add an indexing directive to its entry HTML in place.
legacy_index="$root/v1/index.html"
legacy_temp="$root/v1/.index-deploy-$release"
legacy_robots='<meta name="robots" content="noindex">'
if [[ -f "$legacy_index" ]] && ! grep -Fq -- "$legacy_robots" "$legacy_index"; then
  cp -p -- "$legacy_index" "$stage/previous-v1-index.html"
  sed -E '0,/<head([[:space:]][^>]*)?>/I s//&<meta name="robots" content="noindex">/' \
    "$stage/previous-v1-index.html" > "$stage/v1-index.html"
  if ! grep -Fq -- "$legacy_robots" "$stage/v1-index.html"; then
    echo 'Could not add noindex to the legacy HTML head.' >&2
    exit 1
  fi
fi

cp -- "$root/index.html" "$stage/previous-index.html"
published=0
legacy_published=0
finish() {
  status=$?
  trap - EXIT HUP INT TERM
  if [ "$status" -ne 0 ] && [ "$published" -eq 1 ]; then
    cp -- "$stage/previous-index.html" "$root/.index-rollback-$release"
    chmod 644 "$root/.index-rollback-$release"
    mv -f -- "$root/.index-rollback-$release" "$root/index.html"
    echo 'Verification failed; restored the previous index.html.' >&2
  fi
  if [ "$status" -ne 0 ] && [ "$legacy_published" -eq 1 ]; then
    cp -p -- "$stage/previous-v1-index.html" "$root/v1/.index-rollback-$release"
    mv -f -- "$root/v1/.index-rollback-$release" "$legacy_index"
    echo 'Restored the previous legacy index.html.' >&2
  fi
  rm -f -- "$root/.index-deploy-$release" "$legacy_temp"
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
cp -- "$stage/guide.html" "$stage/manifest.json" "$stage/robots.txt" "$stage/sitemap.xml" "$root/"
chmod 644 "$root/guide.html" "$root/manifest.json" "$root/robots.txt" "$root/sitemap.xml"
cp -- "$stage/index.html" "$root/.index-deploy-$release"
chmod 644 "$root/.index-deploy-$release"
published=1
mv -f -- "$root/.index-deploy-$release" "$root/index.html"

# Verify files on disk only; HTTP response rewriting is outside this check.
cmp -- "$stage/index.html" "$root/index.html"
cmp -- "$stage/guide.html" "$root/guide.html"
cmp -- "$stage/manifest.json" "$root/manifest.json"
cmp -- "$stage/map-engine-logo.png" "$root/map-engine-logo.png"
cmp -- "$stage/map-engine-mark.png" "$root/map-engine-mark.png"
cmp -- "$stage/robots.txt" "$root/robots.txt"
cmp -- "$stage/sitemap.xml" "$root/sitemap.xml"
find "$stage/assets" -type f -print0 | while IFS= read -r -d '' asset; do
  cmp -- "$asset" "$root/assets/${asset#"$stage/assets/"}"
done
test -s "$root/artifacts/items-v1.json"

if [[ -f "$stage/v1-index.html" ]]; then
  cp -- "$stage/v1-index.html" "$legacy_temp"
  chmod --reference="$stage/previous-v1-index.html" "$legacy_temp"
  legacy_published=1
  mv -f -- "$legacy_temp" "$legacy_index"
  cmp -- "$stage/v1-index.html" "$legacy_index"
fi

rm -f -- "$archive"
echo "Deployed $release; files verified (HTTP not checked); previous index saved in $stage/previous-index.html"
