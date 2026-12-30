#!/usr/bin/env bash
# Print the verified executable's directory for PATH and go:embed.
set -euo pipefail
cd "$(dirname "$0")/../internal/daemon/ripgrep"
version=$(cat VERSION)
target=${1:-$(go env GOOS)-$(go env GOARCH)}
# Official archive digests from github.com/BurntSushi/ripgrep/releases/tag/16.0.0.
case "$target" in
  linux-amd64)
    triple=x86_64-unknown-linux-musl
    sha=54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0 ;;
  linux-arm64)
    triple=aarch64-unknown-linux-musl
    sha=374f1886be881e8e8683d7107278f7af1b6017fda75eb97de71f5783f42b0110 ;;
  darwin-amd64)
    triple=x86_64-apple-darwin
    sha=aa9183b0e0bfac03c5818895ad18b75001c402d230063898abfe5a58cd413caa ;;
  darwin-arm64)
    triple=aarch64-apple-darwin
    sha=5a145656d5067144001bfce6648767fd3254599aa736f1ffdb7fb907760b8ca1 ;;
  *) echo "Unsupported ripgrep target: $target" >&2; exit 1 ;;
esac

dir="$PWD/.tmp/$target"
mkdir -p "$dir"
cd "$dir"
stage=$(mktemp -d .fetch.XXXXXXXX)
trap 'rm -rf "$stage"' EXIT
name="ripgrep-$version-$triple"
archive="$name.tar.gz"
verify() {
  printf '%s  %s\n' "$sha" "$1" | shasum -a 256 -c - >/dev/null
}
if [[ ! -f "$archive" ]] || ! verify "$archive"; then
  curl -fsSL --retry 3 -o "$stage/archive" \
    "https://github.com/BurntSushi/ripgrep/releases/download/$version/$archive"
  verify "$stage/archive"
  mv "$stage/archive" "$archive"
fi
tar -xOf "$archive" "$name/rg" > "$stage/rg"
chmod 755 "$stage/rg"
mv "$stage/rg" rg
pwd
