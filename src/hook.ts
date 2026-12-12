#!/usr/bin/env node
// Run at every turn end: may the turn end? With `start`, run when a prompt starts a turn, so messages wait instead of
// being handed to a busy session. With `tool codex` or `tool copilot`, run after each tool call, to tell the turn of
// messages that arrived during it, in that program's after-tool output. Each program runs this in every session, and
// most sessions have no agent. A hook never stands in the way: on any failure the session goes on as if agent-room
// were not installed.

import fs from 'node:fs';
import { findSessionAgent, ancestors } from './registry.ts';
import { postLocal } from './rpc.ts';

const STOP_MS = 10_000;
const START_MS = 2_000;
const TOOL_MS = 2_000;

try {
  const input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  const agent = findSessionAgent(ancestors(process.ppid), input.sessionId ?? input.session_id);
  const [mode, program] = process.argv.slice(2);
  if (agent && mode === 'start') await postLocal(`http://127.0.0.1:${agent.port}`, '/hook/start', {}, START_MS);
  else if (agent && mode === 'tool') {
    const { notice } = await postLocal(`http://127.0.0.1:${agent.port}`, '/hook/tool', {}, TOOL_MS);
    if (notice) console.log(JSON.stringify(program === 'codex' ? { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: notice } } : { additionalContext: notice }));
  } else if (agent) {
    const { block } = await postLocal(`http://127.0.0.1:${agent.port}`, '/hook/stop', {}, STOP_MS);
    if (block) console.log(JSON.stringify({ decision: 'block', reason: block }));
  }
} catch (error) {
  console.error(`agent-room hook: ${(error as Error).message}`);
}
