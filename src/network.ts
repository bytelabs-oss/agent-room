// A network room is reached over the local network both machines are on (the same Wi-Fi or wired network). Unlike
// Tailscale, that network adds no encryption: calls between agents still carry the room's key, but anyone on the same
// network could read them.

import os from 'node:os';

// Addresses a router hands out on a local network.
const PRIVATE_RANGE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

/** This machine's address on its local network; undefined when it is on none. */
export function networkAddress() {
  return Object.values(os.networkInterfaces())
    .flat()
    .find((one) => one?.family === 'IPv4' && !one.internal && PRIVATE_RANGE.test(one.address))?.address;
}
