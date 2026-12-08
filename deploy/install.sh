#!/usr/bin/env sh
# SPDX-License-Identifier: AGPL-3.0-or-later
set -eu

VERSION="${NANOFLUXER_VERSION:-0.3.14}"
INSTALL_DIR="${NANOFLUXER_INSTALL_DIR:-/usr/local/bin}"
DATA_DIR="${NANOFLUXER_DATA_DIR:-/var/lib/nanofluxer}"
CONFIG_DIR="${NANOFLUXER_CONFIG_DIR:-/etc/nanofluxer}"

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"

case "$ARCH" in
  x86_64|amd64) ARCH="x64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) echo "Unsupported architecture: $ARCH" >&2; exit 1 ;;
esac

if [ "$OS" != "linux" ]; then
  echo "install.sh targets Linux hosts (detected: $OS)" >&2
  exit 1
fi

BIN_URL="https://github.com/HomelessAvatar/Nanofluxer/releases/download/v${VERSION}/nanofluxer-linux-${ARCH}"
TMP_BIN="$(mktemp)"
trap 'rm -f "$TMP_BIN"' EXIT

echo "Downloading nanofluxer v${VERSION} (${OS}-${ARCH})..."
curl -fsSL "$BIN_URL" -o "$TMP_BIN"
chmod 0755 "$TMP_BIN"

mkdir -p "$INSTALL_DIR" "$DATA_DIR" "$CONFIG_DIR"
mv "$TMP_BIN" "${INSTALL_DIR}/nanofluxer"

if [ ! -f "${CONFIG_DIR}/nanofluxer.toml" ]; then
  "${INSTALL_DIR}/nanofluxer" ctl init --config "${CONFIG_DIR}/nanofluxer.toml" --db "${DATA_DIR}/nanofluxer.db"
fi

echo "Installed nanofluxer $(${INSTALL_DIR}/nanofluxer --version) to ${INSTALL_DIR}/nanofluxer"
