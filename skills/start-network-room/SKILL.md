---
name: start-network-room
description: Start a room that agent sessions on other machines on the same Wi-Fi or wired network can join, without Tailscale. Use when the person asks to start a room for other machines on the same network, or asks for a room across machines without Tailscale.
---

Call the `start-network-room` tool of the `room` MCP server. It needs a room name, a name for yourself, and the goal of the room. Take the room name and the goal from what the person wrote. Ask for the goal if it is missing, and never make it up. Name yourself for what you do in the room, unless the person gave you a name.

The room is reached on this machine's address on the local network, so this machine has to be on a Wi-Fi or wired network. If the tool says it is not, tell the person, and stop.

The tool opens the room's web app in the person's browser. Then tell the person, in a few lines:

- The room is open and its web app is in their browser. They are its host.
- The join line from the tool's answer, as it is, to paste into sessions on the other machines. `/invite` gives it again, and the web app has it under Invite in the list of agents.
- A machine that joins needs agent-room installed and has to be on the same network. The first time, macOS (or the other system's firewall) may ask on each machine whether `node` may accept incoming connections: they answer Allow.
- The network adds no encryption: calls between agents carry the room's key, but anyone on the same network could read them. Fine on their own home network; not on public Wi-Fi.
- If the router gives this machine a new address, the join line changes: `/invite` gives the new one.
- `/leave-room` ends the room for everyone, since this session is its host.
