#!/bin/bash
# SPDX-License-Identifier: MIT
# macOS: checks what is needed, makes the certificate, starts room-relay and
# opens the hub in Chrome. Run it again any time; close the window to stop.
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

fail() { echo; echo "STOP: $1"; echo; read -r -p "Press Enter to close. "; exit 1; }

command -v node >/dev/null || fail "Node.js is missing. Install it from https://nodejs.org and run this again."
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ] || fail "Node.js $(node -v) is too old. Install the current version from https://nodejs.org."
[ -d "/Applications/Google Chrome.app" ] || fail "Google Chrome is missing. Install it from https://www.google.com/chrome."

if ! command -v mkcert >/dev/null; then
  command -v brew >/dev/null || fail "mkcert is missing. Install Homebrew from https://brew.sh, then run this again."
  echo "Installing mkcert (makes the certificate the phones need)..."
  brew install mkcert || fail "Could not install mkcert."
fi

ca="$(mkcert -CAROOT)"
if [ ! -f "$ca/rootCA.pem" ]; then
  echo "First time only: this Mac will ask for your password to trust the new certificate."
  mkcert -install || fail "Could not set up the certificate."
fi

[ -d node_modules ] || npm ci --omit=dev || fail "Could not download the parts room-relay needs."
npm run --silent certs || fail "Could not make the certificate."

cp "$ca/rootCA.pem" certs/room-relay-phone-certificate.pem
if [ ! -f certs/.phone-certificate-shown ]; then
  touch certs/.phone-certificate-shown
  echo "AirDrop the file selected in Finder to each iPhone (see docs/iphone.md)."
  open -R certs/room-relay-phone-certificate.pem
fi

(sleep 2; open -a "Google Chrome" "https://localhost:8443/hub") &
exec npm start
