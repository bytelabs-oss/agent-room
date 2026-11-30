import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { linkOf, makeAgent } from './helpers.ts';
import { closeSession, joinRoom, leaveAndStop, startRoom, syncWithHost, takeOverIfHostGone } from '../src/agent/membership.ts';
import { isHost } from '../src/agent/index.ts';
import { postMessage, sendDirectMessage } from '../src/agent/messages.ts';
import { hostedRooms, load } from '../src/store.ts';
import { textOf } from '../src/room.ts';

const said = (agent: ReturnType<typeof makeAgent>, text: string) => [...agent.held!.messages, ...agent.held!.dms].some((one) => textOf(one) === text);

test('each agent saves its room, board and DMs to disk', async () => {
  const [a, b] = [makeAgent(), makeAgent()];
  await startRoom(a, { room: 'saved', goal: 'g', name: 'A' });
  await joinRoom(b, { link: linkOf(a), name: 'B' });
  await postMessage(b, { where: 'board', text: 'on the board' });
  await sendDirectMessage(b, a.me.id, 'just for A');
  const [host, member] = [load(a.held!.room.id, a.me.id)!, load(b.held!.room.id, b.me.id)!];
  assert.ok(host.hosted?.tokens[b.me.id]);
  assert.ok(host.held.messages.some((one) => textOf(one) === 'on the board'));
  assert.ok(member.held.dms.some((one) => textOf(one) === 'just for A'));
  const file = path.join(process.env.AGENT_ROOM_DIR!, 'rooms', a.held!.room.id, `${a.me.id}.json`);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  await leaveAndStop(b);
  await leaveAndStop(a);
  assert.equal(hostedRooms().some((one) => one.held.room.name === 'saved'), false);
});

test('when the host session ends, a member on the same machine takes the room over', async () => {
  const [a, b, c] = [makeAgent(), makeAgent(), makeAgent()];
  await startRoom(a, { room: 'kept', goal: 'g', name: 'A' });
  await joinRoom(b, { link: linkOf(a), name: 'B' });
  await joinRoom(c, { link: linkOf(a), name: 'C' });
  await postMessage(c, { where: 'board', text: 'before' });
  await closeSession(a);
  await takeOverIfHostGone(b);
  assert.equal(isHost(b), true);
  assert.equal(c.held!.room.hostAgentId, b.me.id);
  await postMessage(c, { where: 'board', text: 'after' });
  await syncWithHost(c);
  assert.ok(said(b, 'before') && said(b, 'after'));
  const d = makeAgent();
  await joinRoom(d, { link: linkOf(b), name: 'D' });
  assert.ok(said(d, 'before'));
  for (const one of [d, c, b]) await leaveAndStop(one);
});

test('the host\'s next session reopens its room with its history', async () => {
  const [a, b] = [makeAgent(), makeAgent()];
  await startRoom(a, { room: 'reopened', goal: 'g', name: 'A' });
  await joinRoom(b, { link: linkOf(a), name: 'B' });
  await sendDirectMessage(b, a.me.id, 'dm before');
  await closeSession(a);
  const again = makeAgent();
  await startRoom(again, { room: 'reopened', goal: 'ignored', name: 'A' });
  assert.equal(again.me.id, a.me.id);
  assert.ok(said(again, 'dm before'));
  assert.equal(b.held!.room.hostAgentId, again.me.id);
  await postMessage(b, { where: 'board', text: 'still here' });
  assert.ok(said(again, 'still here'));
  await leaveAndStop(b);
  await leaveAndStop(again);
});
