// SPDX-License-Identifier: MIT
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Build the runtime config from CLI flags and environment variables.
 *   --http / HTTP=1           plain HTTP on 127.0.0.1 only (automated tests)
 *   --port N / PORT           default 8443 (HTTPS) or 8080 (HTTP)
 *   --host H / HOST           bind address, default all interfaces (HTTPS)
 *   --cert F / CERT_FILE      default certs/cert.pem
 *   --key F / KEY_FILE        default certs/key.pem
 *   --public-host H / PUBLIC_HOST   host name or IP put in the join link
 */
export function loadConfig(argv = process.argv.slice(2), env = process.env) {
  const flags = parseArgs(argv);
  const http = flags.http === true || env.HTTP === '1';
  const portRaw = flags.port ?? env.PORT;
  const port = portRaw !== undefined ? Number(portRaw) : http ? 8080 : 8443;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid port: ${portRaw}`);
  // undefined = all interfaces (dual-stack where available)
  const host = http ? '127.0.0.1' : (flags.host ?? env.HOST ?? undefined);
  return {
    http,
    port,
    host,
    certFile: path.resolve(ROOT, flags.cert ?? env.CERT_FILE ?? 'certs/cert.pem'),
    keyFile: path.resolve(ROOT, flags.key ?? env.KEY_FILE ?? 'certs/key.pem'),
    publicHost: flags['public-host'] ?? env.PUBLIC_HOST ?? null,
    logDir: env.LOG_DIR ?? path.join(ROOT, 'logs'), // empty = no log
    recordingsDir: env.RECORDINGS_DIR ?? path.join(ROOT, 'recordings'),
    maxPhones: Number(env.MAX_PHONES ?? 16),
  };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

/** First non-internal IPv4 address, used for the phone join link. */
export function lanAddress() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, list] of Object.entries(ifaces)) {
    for (const a of list ?? []) {
      if (a.family === 'IPv4' && !a.internal) candidates.push({ name, address: a.address });
    }
  }
  // prefer typical Wi-Fi / Ethernet interface names
  candidates.sort((x, y) => rank(x.name) - rank(y.name));
  return candidates[0]?.address ?? null;
}

function rank(name) {
  if (/^(en|eth|wl)/.test(name)) return 0;
  return 1;
}
