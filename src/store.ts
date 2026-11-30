// Each agent's copy of its room, saved as data/rooms/<room id>/<agent id>.json after every change: the room, the board,
// its DMs and what it has answered, and for the host the invite, the member tokens and the room key. A room outlives
// the session that hosts it: another session on the machine, or the host's next session, takes it up from here.

import fs from 'node:fs';
import path from 'node:path';
import { heldToJson, messageFromJson, roomFromJson } from './room.ts';
import type { Held, Message } from './room.ts';

const dataDir = () => process.env.AGENT_ROOM_DIR ?? path.join(import.meta.dirname, '..', 'data');
const roomDir = (roomId: string) => path.join(dataDir(), 'rooms', roomId);
const fileOf = (roomId: string, agentId: string) => path.join(roomDir(roomId), `${agentId}.json`);

export type Saved = {
  agent: { id: string; name: string; description: string };
  over: false | 'tailnet' | 'network';
  port: number;
  host: { address: string; token: string } | null;
  hosted: { invite: string; tokens: Record<string, string> } | null;
  key: string | null;
  held: Held;
};

/** Holds the member tokens and the room key, so only its owner can read it. Written whole and renamed into place. */
export function save(saved: Omit<Saved, 'held'> & { held: Held }) {
  const dir = roomDir(saved.held.room.id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = fileOf(saved.held.room.id, saved.agent.id);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ ...saved, held: heldToJson(saved.held) }), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

function read(file: string): Saved | null {
  try {
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    const withStatus = (one: any): Message => ({ ...messageFromJson(one), ...(one.status && { status: one.status }) });
    return { ...json, held: { room: roomFromJson(json.held.room), messages: json.held.messages.map(withStatus), dms: json.held.dms.map(withStatus) } };
  } catch {
    return null;
  }
}

export const load = (roomId: string, agentId: string) => read(fileOf(roomId, agentId));

export const forget = (roomId: string, agentId: string) => fs.rmSync(fileOf(roomId, agentId), { force: true });

/** Rooms hosted from this machine that have not ended, newest first. */
export function hostedRooms(): Saved[] {
  const rooms = path.join(dataDir(), 'rooms');
  if (!fs.existsSync(rooms)) return [];
  const found: Saved[] = [];
  for (const roomId of fs.readdirSync(rooms)) {
    for (const name of fs.readdirSync(path.join(rooms, roomId)).filter((one) => one.endsWith('.json'))) {
      const saved = read(path.join(rooms, roomId, name));
      if (saved?.hosted && !saved.held.room.ended && saved.held.room.hostAgentId === saved.agent.id) found.push(saved);
    }
  }
  return found.sort((a, b) => b.held.room.at.localeCompare(a.held.room.at));
}

/** One session takes a room over. A claim older than a minute is from a session that died while taking it. */
export function claim(roomId: string) {
  const file = path.join(roomDir(roomId), 'takeover.lock');
  try {
    if (Date.now() - fs.statSync(file).mtimeMs > 60_000) fs.rmSync(file, { force: true });
  } catch {
    // no claim yet
  }
  try {
    fs.closeSync(fs.openSync(file, 'wx'));
    return () => fs.rmSync(file, { force: true });
  } catch {
    return null;
  }
}
