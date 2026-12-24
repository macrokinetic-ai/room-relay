#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import { loadConfig } from './config.js';
import { CertError, createRoomRelayServer } from './app.js';

let config;
let relay;
try {
  config = loadConfig();
  relay = createRoomRelayServer(config);
} catch (err) {
  if (err instanceof CertError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}

try {
  const addr = await relay.listen();
  const scheme = config.http ? 'http' : 'https';
  const hubUrl = `${scheme}://${config.http ? '127.0.0.1' : 'localhost'}:${addr.port}/hub`;
  if (relay.log.file) console.log(`Log file: ${relay.log.file}`);
  console.log(`room-relay listening on ${scheme}://${config.host ?? '*'}:${addr.port}`);
  console.log(`Open the hub on this machine: ${hubUrl}`);
  if (config.http) {
    console.log('HTTP mode: bound to 127.0.0.1 only. Phones cannot join; use this for automated tests.');
  } else {
    console.log('Phones join by scanning the QR code shown on the hub page.');
  }
  // machine-readable line for the simulator
  console.log(`ROOM_RELAY_READY ${JSON.stringify({ port: addr.port, scheme })}`);
} catch (err) {
  console.error(`Could not start the server: ${err.message}`);
  process.exit(1);
}

const shutdown = () => {
  relay.close().then(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
