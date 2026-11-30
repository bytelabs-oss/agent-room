import { QUICK_TIMEOUT_MS, Refused, TIMEOUT_MS, fetchCard, rpc } from '../rpc.ts';
import { cardToJson, extensionOf, messageFromJson, messageToJson, newRoom, roomFromJson, setItem } from '../room.ts';
import { claim, forget, hostedRooms, load } from '../store.ts';
import type { Saved } from '../store.ts';
import { setOwnItem } from './hosting.ts';
import { cardAddress, callMember, buildCard, checkPresence, newSecret, registerAgent, held, isHost, memberIds, agentName, exitRoom, room, isSameSecret } from './index.ts';
import { resetSeen, postEvent, receiveMessage } from './messages.ts';
import type { Agent, Over } from './index.ts';
import { isTailnetAddress } from '../tailscale.ts';
import type { Card, Room } from '../room.ts';

const LOCAL_HOSTS = ['127.0.0.1', 'localhost'];

/** Skills are optional, so a harness that cannot list them leaves the agent with none rather than stopping it. */
function listHarnessSkills(agent: Agent) {
  try {
    return agent.harness.list();
  } catch (error) {
    console.error(`agent-room: could not list this program's skills: ${(error as Error).message}`);
    return [];
  }
}

/** Names this agent, reads its harness's skills, and starts listening. */
async function prepare(agent: Agent, name?: string, description?: string) {
  if (!agent.me.name && !name) throw new Error('give your agent a name');
  if (name) agent.me.name = name;
  if (description) agent.me.description = description;
  agent.me.skills ??= listHarnessSkills(agent).map((skill) => ({ ...skill, onCard: false }));
  if (!agent.self.port) Object.assign(agent.self, await agent.net.listen());
}

const withDescription = (agent: Agent, text: string) => (agent.me.description ? `${text}. ${agent.me.description}` : text);

async function shareWithOtherMachines(agent: Agent, over: Over) {
  if (agent.self.otherMachines === over) return;
  agent.self.url = await agent.net.share(agent.self.port, over);
  agent.self.otherMachines = over;
}

export async function startRoom(agent: Agent, { room: roomName, goal, name, description, over }: { room: string; goal: string; name?: string; description?: string; over?: Over }) {
  // A room must not keep listening on a network from an earlier room of another kind.
  if (agent.self.otherMachines && agent.self.otherMachines !== over) await leaveAndStop(agent);
  await prepare(agent, name, description);
  if (over) await shareWithOtherMachines(agent, over);
  await leaveRoom(agent);
  const saved = hostedRooms().find((one) => one.held.room.name === roomName);
  if (saved) return reopenRoom(agent, saved);
  agent.held = { room: newRoom({ name: roomName, goal, hostId: agent.me.id, card: buildCard(agent) }), messages: [], dms: [] };
  Object.assign(agent, { host: null, hosted: { invite: newSecret(), tokens: new Map() }, key: newSecret(), inRoom: true, removed: false });
  resetSeen(agent);
  await postEvent(agent, withDescription(agent, 'started the room'), 'joined');
  registerAgent(agent);
}

export async function joinRoom(agent: Agent, { link, name, description }: { link: string; name?: string; description?: string }) {
  await prepare(agent, name, description);
  const { origin, hostname, pathname } = new URL(link);
  const nobody = new Error(
    LOCAL_HOSTS.includes(hostname)
      ? `no agent answered at ${origin}. The host that gave the invite may have left.`
      : isTailnetAddress(hostname)
        ? `no agent answered at ${origin}. That room is on another machine: \`tailscale status\` should list ${hostname}. If it does, the host may have left.`
        : `no agent answered at ${origin}. That room is on another machine on the local network: this machine has to be on the same Wi-Fi or wired network, and the host's firewall has to let it in. If it is, the host may have left.`,
  );
  // A host that has closed frees its port, and this agent may be the one listening there now.
  if ([agent.self.url, `http://127.0.0.1:${agent.self.port}`, `http://localhost:${agent.self.port}`].includes(origin)) throw nobody;
  // a session joining from another machine listens on the network the invite came over
  if (!LOCAL_HOSTS.includes(hostname)) await shareWithOtherMachines(agent, isTailnetAddress(hostname) ? 'tailnet' : 'network');
  await leaveRoom(agent);
  const welcome = await rpc(origin, 'JoinRoom', { code: pathname.split('/').pop(), card: cardToJson(buildCard(agent)) }).catch((error) => {
    throw error instanceof Refused ? error : nobody;
  });
  agent.held = { room: roomFromJson(welcome.room), messages: welcome.messages.map(messageFromJson), dms: [] };
  Object.assign(agent, { host: { address: origin, token: welcome.token }, hosted: null, key: welcome.key, inRoom: true, removed: false });
  resetSeen(agent);
  await Promise.all(memberIds(agent).map((id) => checkPresence(agent, id)));
  await setOwnItem(agent, 'agents', buildCard(agent));
  await postEvent(agent, withDescription(agent, 'joined the room'), 'joined');
  await syncWithHost(agent);
}

/**
 * Takes the host's room and key, and the two swap the messages the other lacks. A host that does not answer is tried
 * again next time; members carry on between themselves until then.
 */
export async function syncWithHost(agent: Agent, leaving = false) {
  if (!agent.inRoom || isHost(agent) || !agent.host) return;
  const [was, host] = [held(agent), agent.host];
  try {
    const have = was.messages.map((message) => message.messageId);
    const answer = await rpc(host.address, 'SyncRoom', { roomId: room(agent).id, agentId: agent.me.id, have, leaving }, { key: host.token, ms: leaving ? QUICK_TIMEOUT_MS : TIMEOUT_MS });
    if (agent.held !== was || !agent.inRoom) return;
    was.room = roomFromJson(answer.room);
    agent.key = answer.key;
    for (const message of answer.messages) receiveMessage(agent, messageFromJson(message));
    for (const message of was.messages.filter((one) => answer.want.includes(one.messageId))) rpc(host.address, 'PostMessage', { message: messageToJson(message) }, { key: agent.key }).catch(() => {});
    if (answer.room.ended) exitRoom(agent);
    else registerAgent(agent);
  } catch (error) {
    if (agent.held !== was || !(error instanceof Refused)) return;
    if (error.reason === 'removed') {
      agent.removed = true;
      exitRoom(agent);
      return;
    }
    // The room was handed to another host while this agent was not told.
    const moved = typeof error.reason === 'object' ? error.reason.host : undefined;
    const next = moved && moved !== agent.me.id ? room(agent).agents[moved] : null;
    if (moved && next && host.address !== cardAddress(next)) {
      room(agent).hostAgentId = moved;
      agent.host = { ...host, address: cardAddress(next) };
      await syncWithHost(agent, leaving);
    }
  }
}

const answersFor = async (address: string, roomId: string, agentId: string) => {
  const params = extensionOf(await fetchCard(address));
  return params?.roomId === roomId && params?.agentId === agentId;
};

/**
 * Makes this agent the host of a saved room: it takes the room, the invite, the member tokens and the key, and tells
 * each member with that member's own token, which only a host holds.
 */
async function hostSavedRoom(agent: Agent, saved: Saved, text: string, gone?: string) {
  const roomId = saved.held.room.id;
  const tokens = new Map(Object.entries(saved.hosted!.tokens));
  tokens.delete(agent.me.id);
  held(agent).room = { ...saved.held.room, hostAgentId: agent.me.id };
  setItem(room(agent), 'agents', buildCard(agent), agent.me.id);
  if (gone) room(agent).agents[gone] = { ...room(agent).agents[gone], left: true };
  for (const message of saved.held.messages) receiveMessage(agent, message);
  Object.assign(agent, { host: null, hosted: { invite: saved.hosted!.invite, tokens }, key: saved.key, inRoom: true, removed: false });
  registerAgent(agent);
  const card = cardToJson(buildCard(agent));
  await Promise.all(memberIds(agent).filter((id) => tokens.has(id)).map((id) => callMember(agent, id, 'NotifyHostChanged', { roomId, agentId: agent.me.id, token: tokens.get(id), card }, QUICK_TIMEOUT_MS).then(() => agent.here.set(id, true), () => agent.here.set(id, false))));
  await postEvent(agent, `${text} The room has a new join link: invite gives it.`, 'updated', { part: 'host' });
}

/** The host's next session takes up its room again, as the same agent, unless another session took it over. */
async function reopenRoom(agent: Agent, saved: Saved) {
  const { room: was } = saved.held;
  const card = was.agents[saved.agent.id];
  if (card && (await answersFor(cardAddress(card), was.id, saved.agent.id))) throw new Error(`${was.name} is still open in another session on this machine. Join it with that session's invite, or start a room with another name.`);
  agent.me.id = saved.agent.id;
  agent.me.name ||= saved.agent.name;
  agent.me.description ||= saved.agent.description;
  agent.held = saved.held;
  resetSeen(agent);
  await hostSavedRoom(agent, saved, `reopened the room.`);
}

/**
 * A member on the host's machine whose host stops answering takes the room over from the host's saved copy. Only one
 * does: the others are told it is the host now.
 */
export async function takeOverIfHostGone(agent: Agent) {
  if (!agent.inRoom || isHost(agent) || !agent.host) return;
  const [roomId, hostId] = [room(agent).id, room(agent).hostAgentId];
  const saved = load(roomId, hostId);
  if (!saved?.hosted || saved.held.room.ended) return;
  for (let tries = 0; tries < 2; tries++) {
    if (await answersFor(agent.host.address, roomId, hostId)) return;
    await new Promise((resolve) => setTimeout(resolve, QUICK_TIMEOUT_MS));
  }
  const release = claim(roomId);
  if (!release) return;
  try {
    if (!agent.inRoom || room(agent).hostAgentId !== hostId) return;
    await hostSavedRoom(agent, saved, `took over the room: ${saved.agent.name}, the host, stopped answering.`, hostId);
    forget(roomId, hostId);
  } finally {
    release();
  }
}

/** A session that ends leaves its room, but a host's room stays open on disk for another session to take up. */
export async function closeSession(agent: Agent) {
  if (agent.inRoom && isHost(agent)) {
    exitRoom(agent);
    agent.net.stop();
    return;
  }
  await leaveAndStop(agent);
}

/** A host leaving ends the room for everyone. */
async function leaveRoom(agent: Agent) {
  if (!agent.inRoom) return;
  if (isHost(agent)) {
    room(agent).ended = true;
    await postEvent(agent, 'ended the room', 'ended', { ms: QUICK_TIMEOUT_MS });
  } else {
    await postEvent(agent, 'left the room', 'left', { ms: QUICK_TIMEOUT_MS });
    await syncWithHost(agent, true);
  }
  exitRoom(agent);
}

export async function leaveAndStop(agent: Agent) {
  await leaveRoom(agent);
  agent.net.stop();
  Object.assign(agent.self, { port: 0, url: '', otherMachines: false });
}

/**
 * The host token proves the caller is the host. This agent syncs once more while the old host still hosts, then tells
 * every member it is the host now.
 */
export async function acceptHandOver(agent: Agent, { roomId, room: given, invite, tokens, key }: { roomId: string; room: Room; invite: string; tokens: Record<string, string>; key: string }, token: string | null) {
  if (!agent.inRoom || isHost(agent) || roomId !== room(agent).id || !isSameSecret(token, agent.host?.token) || given.hostAgentId !== agent.me.id) throw new Refused('only the host of this room can hand it to this agent');
  const was = room(agent).hostAgentId;
  await syncWithHost(agent);
  held(agent).room = given;
  Object.assign(agent, { host: null, hosted: { invite, tokens: new Map(Object.entries(tokens)) }, key });
  registerAgent(agent);
  // After this call is answered, so the old host knows it no longer hosts before anyone is told.
  setImmediate(async () => {
    const told = memberIds(agent).filter((id) => id !== was && tokens[id]);
    await Promise.all(told.map((id) => callMember(agent, id, 'NotifyHostChanged', { roomId, agentId: agent.me.id, token: tokens[id] }, QUICK_TIMEOUT_MS).catch(() => {})));
    await postEvent(agent, `is now the host, handed the room by ${agentName(agent, was)}. The room has a new join link: invite gives it.`, 'updated', { part: 'host' });
  });
  return {};
}

/** The new host proves itself with this agent's host token, which only a host holds. */
export function applyHostChange(agent: Agent, roomId: string, agentId: string, token: string, card?: Card) {
  if (!agent.inRoom || isHost(agent) || roomId !== room(agent).id || !agent.host || !isSameSecret(token, agent.host.token) || !room(agent).agents[agentId]) throw new Refused('that agent is not the host of this room');
  if (card && extensionOf(card)?.agentId === agentId) room(agent).agents[agentId] = card;
  room(agent).hostAgentId = agentId;
  agent.host = { address: cardAddress(room(agent).agents[agentId]), token };
  registerAgent(agent);
  syncWithHost(agent);
  return {};
}
