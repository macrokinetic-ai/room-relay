#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Creates certs/cert.pem and certs/key.pem with mkcert for localhost and this
// machine's LAN address. It does NOT run `mkcert -install` (that changes the
// system trust store; do it yourself once, see docs/macos-setup.md).
//
// Usage: npm run certs [-- extra-host-or-ip ...]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT, lanAddress } from '../server/config.js';

const mkcert = process.env.MKCERT || 'mkcert';
const dir = path.join(ROOT, 'certs');
fs.mkdirSync(dir, { recursive: true });

const hostname = os.hostname().replace(/\.local$/, '');
const hosts = ['localhost', '127.0.0.1', '::1', `${hostname}.local`];
const lan = lanAddress();
if (lan) hosts.push(lan);
hosts.push(...process.argv.slice(2));

try {
  execFileSync(
    mkcert,
    ['-cert-file', path.join(dir, 'cert.pem'), '-key-file', path.join(dir, 'key.pem'), ...hosts],
    { stdio: 'inherit' },
  );
} catch (err) {
  if (err.code === 'ENOENT') {
    console.error('mkcert was not found. Install it (macOS: brew install mkcert) or set MKCERT=/path/to/mkcert.');
    console.error('See docs/macos-setup.md.');
  } else {
    console.error(`mkcert failed: ${err.message}`);
  }
  process.exit(1);
}
console.log(`\nCertificate for: ${hosts.join(', ')}`);
console.log('If your LAN address changes, run `npm run certs` again.');
console.log('Phones must trust the mkcert root CA (`mkcert -CAROOT` shows where it is). Test devices only.');
