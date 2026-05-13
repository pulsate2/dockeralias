#!/usr/bin/env bash
set -euo pipefail

BASE="${REGISTRY_BASE:-http://127.0.0.1:8787}"
IMAGE="${IMAGE:-quay-io-prometheus-busybox}"
TAG="${TAG:-latest}"
OS="${OS:-linux}"
ARCH="${ARCH:-amd64}"
OUT="${OUT:-/tmp/dockeralias-real-pull-${IMAGE//\//_}}"
ACCEPT_INDEX='application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json'
ACCEPT_MANIFEST='application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json'

curl_get() {
  curl -fsSL --retry 5 --retry-delay 2 --connect-timeout 15 -m 180 "$@"
}

digest_file() {
  local file="$1"
  printf 'sha256:%s' "$(sha256sum "$file" | awk '{print $1}')"
}

save_blob() {
  local digest="$1"
  local src="$2"
  local alg="${digest%%:*}"
  local hex="${digest#*:}"
  local actual
  actual="$(digest_file "$src")"
  if [[ "$actual" != "$digest" ]]; then
    echo "digest mismatch for $src: expected $digest got $actual" >&2
    exit 1
  fi
  mkdir -p "$OUT/blobs/$alg"
  cp "$src" "$OUT/blobs/$alg/$hex"
}

echo "Pulling $BASE/$IMAGE:$TAG"
echo "Platform $OS/$ARCH"
echo "Output $OUT"
rm -rf "$OUT"
mkdir -p "$OUT/blobs/sha256"
printf '{"imageLayoutVersion":"1.0.0"}\n' > "$OUT/oci-layout"

index_tmp="$(mktemp)"
curl_get -H "Accept: $ACCEPT_INDEX" "$BASE/v2/$IMAGE/manifests/$TAG" -o "$index_tmp"
top_digest="$(digest_file "$index_tmp")"
top_media="$(jq -r '.mediaType // ""' "$index_tmp")"
echo "Top-level mediaType: ${top_media:-unknown}"
echo "Top-level digest: $top_digest"

manifest_tmp="$index_tmp"
manifest_digest="$top_digest"
manifest_media="$top_media"

if jq -e '.manifests | type == "array"' "$index_tmp" >/dev/null; then
  descriptor="$(jq -c --arg os "$OS" --arg arch "$ARCH" '(.manifests[] | select(.platform.os == $os and .platform.architecture == $arch)) // .manifests[0]' "$index_tmp")"
  manifest_digest="$(jq -r '.digest' <<<"$descriptor")"
  manifest_media="$(jq -r '.mediaType // "application/vnd.oci.image.manifest.v1+json"' <<<"$descriptor")"
  manifest_tmp="$(mktemp)"
  echo "Selected manifest: $manifest_digest"
  curl_get -H "Accept: $ACCEPT_MANIFEST" "$BASE/v2/$IMAGE/manifests/$manifest_digest" -o "$manifest_tmp"
fi

save_blob "$manifest_digest" "$manifest_tmp"

config_digest="$(jq -r '.config.digest' "$manifest_tmp")"
config_tmp="$(mktemp)"
echo "Downloading config: $config_digest"
curl_get "$BASE/v2/$IMAGE/blobs/$config_digest" -o "$config_tmp"
save_blob "$config_digest" "$config_tmp"
config_size="$(wc -c < "$config_tmp" | tr -d ' ')"

total="$config_size"
layer_count="$(jq '.layers | length' "$manifest_tmp")"
for i in $(seq 0 $((layer_count - 1))); do
  digest="$(jq -r ".layers[$i].digest" "$manifest_tmp")"
  tmp="$(mktemp)"
  echo "Downloading layer $((i + 1))/$layer_count: $digest"
  curl_get "$BASE/v2/$IMAGE/blobs/$digest" -o "$tmp"
  save_blob "$digest" "$tmp"
  size="$(wc -c < "$tmp" | tr -d ' ')"
  total=$((total + size))
  echo "  ok $size bytes"
done

manifest_size="$(wc -c < "$manifest_tmp" | tr -d ' ')"
cat > "$OUT/index.json" <<JSON
{
  "schemaVersion": 2,
  "manifests": [
    {
      "mediaType": "$manifest_media",
      "digest": "$manifest_digest",
      "size": $manifest_size,
      "platform": { "os": "$OS", "architecture": "$ARCH" },
      "annotations": {
        "org.opencontainers.image.ref.name": "$TAG",
        "io.dockeralias.source": "$BASE/$IMAGE:$TAG"
      }
    }
  ]
}
JSON

find "$OUT" -type f | sort
printf '\nPull completed\n'
printf 'image=%s tag=%s manifest=%s blobs=%s downloaded_bytes=%s out=%s\n' "$IMAGE" "$TAG" "$manifest_digest" "$((layer_count + 2))" "$total" "$OUT"
