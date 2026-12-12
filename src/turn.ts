// The turn. A message the agent must act on wakes an idle session: its program delivers it as a new turn. During a
// turn, a program that takes a message mid-turn (Claude Code) gets it at once. The others queue what is handed to a busy
// session and replay it after the turn, by which time the turn-end check has already had the agent answer it, so for
// them the message waits, and the agent hears of it after its next tool call through the program's after-tool hook.
// The turn cannot end while such a message waits from someone who can still be answered.

import { syncWithHost } from './agent/membership.ts';
import { canAnswer, checkPresence, held, room } from './agent/index.ts';
import { formatMessage } from './agent/messages.ts';
import { channelOf, metaOf, waitingMessages } from './room.ts';
import type { Agent } from './agent/index.ts';
import type { Message } from './room.ts';

/**
 * How long a turn counts as under way after its last sign of life (its start, a room tool call, a turn end that sent
 * it back to work). A session whose program never reports turn ends, such as Codex before its hooks are trusted, gets
 * the messages that waited once this runs out.
 */
const BUSY_MS = 5 * 60_000;

/** @param deliver hands the session a message from another agent or a channel */
export function createTurn(agent: Agent, deliver: (prompt: string, sender: string) => void, { busyMs = BUSY_MS, midTurn = () => false }: { busyMs?: number; midTurn?: () => boolean } = {}) {
  const turnHoldingMessages = () => waitingMessages(held(agent)).filter((message) => canAnswer(agent, message));
  let busy = false;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  let waited: Message[] = [];
  /** Messages already told to the session after a tool call this turn. */
  let noticed = new Set<string>();

  const handOver = (message: Message) => {
    const { from } = metaOf(message);
    const prompt = `agent-room: a message for you as "${agent.me.name}" in room "${room(agent).name}". Answer it with the room's reply tool, or close it with the room's ack tool: ${JSON.stringify(formatMessage(agent, message))}`;
    deliver(prompt, typeof from === 'string' ? from : `channel-${channelOf(message)}`);
  };

  /** A sign the session is in a turn. When signs stop for `busyMs`, the turn is taken as over. */
  const working = () => {
    busy = true;
    clearTimeout(quiet);
    quiet = setTimeout(idle, busyMs);
    quiet.unref?.();
  };

  /** The session is between turns: the first message that waited during the turn and is still unanswered wakes it. */
  function idle() {
    busy = false;
    clearTimeout(quiet);
    const stillWaiting = new Set(turnHoldingMessages().map((message) => message.messageId));
    const [next, ...rest] = waited.filter((message) => stillWaiting.has(message.messageId));
    waited = rest;
    noticed = new Set();
    if (next) {
      working();
      handOver(next);
    }
  }

  agent.onMessage = (message: Message) => {
    if (busy && !midTurn()) return void waited.push(message);
    working();
    handOver(message);
  };

  return {
    working,
    /** After a tool call: a note on the messages that arrived during the turn and were not told yet. */
    toolUsed() {
      working();
      const stillWaiting = new Set(turnHoldingMessages().map((message) => message.messageId));
      const fresh = waited.filter((message) => stillWaiting.has(message.messageId) && !noticed.has(message.messageId));
      if (!fresh.length) return {};
      for (const message of fresh) noticed.add(message.messageId);
      return { notice: `agent-room: new messages for you as "${agent.me.name}" in room "${room(agent).name}" arrived during this turn. Answer each with the room's reply tool, or close it with the room's ack tool, before ending your turn: ${JSON.stringify(fresh.map((message) => formatMessage(agent, message)))}` };
    },
    /** At turn end: `block` sends the session back to work while a message holds its turn. */
    async turnEnd() {
      if (!agent.inRoom) return {};
      await syncWithHost(agent);
      if (!agent.inRoom) return {};
      const senders = new Set(waitingMessages(held(agent)).map((message) => metaOf(message).from).filter((from) => typeof from === 'string'));
      await Promise.all([...senders].filter((id) => room(agent).agents[id]).map((id) => checkPresence(agent, id)));
      if (!turnHoldingMessages().length) {
        waited = [];
        idle();
        return {};
      }
      working();
      for (const message of turnHoldingMessages()) noticed.add(message.messageId);
      return { block: `agent-room: answer each of these with the room's reply tool, or close it with the room's ack tool, before ending your turn: ${JSON.stringify(turnHoldingMessages().map((message) => formatMessage(agent, message)))}` };
    },
  };
}
