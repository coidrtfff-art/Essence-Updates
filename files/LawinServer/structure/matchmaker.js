const functions = require("./functions.js");
const fs = require("fs");
const path = require("path");

// OG launcher: while it swaps in a fresh match server after a match, the launcher leaves this file in
// Launcher/GameServer/Runtime. Joining then would land in the old, finished match ("Match has started"),
// so the player stays in the queue until the new server is ready.
const STARTING_FLAG = path.join(__dirname, "..", "Launcher", "GameServer", "Runtime", "match-starting.flag");
// Solo / Duos / Squads picked in the game (structure/matchmaking.js): the launcher takes playlist.request within a
// second. Still there after 20 seconds means no launcher is watching (the match server was started some other
// way): let the player in instead of holding them.
const PLAYLIST_REQUEST = path.join(__dirname, "..", "Launcher", "GameServer", "Runtime", "playlist.request");
function dropUnansweredTeamRequest() {
  try {
    const request = JSON.parse(fs.readFileSync(PLAYLIST_REQUEST, "utf8"));
    if (Date.now() - Number(request.at) < 20 * 1000) return;
    fs.rmSync(PLAYLIST_REQUEST, { force: true });
    if (fs.readFileSync(STARTING_FLAG, "utf8").trim() === String(request.at)) fs.rmSync(STARTING_FLAG, { force: true });
    console.log("[OG Matchmaker] Nobody restarted the match server for what was picked in the game; using the current one.");
  } catch {}
}

function serverStarting() {
  dropUnansweredTeamRequest();
  try {
    const since = Number(fs.readFileSync(STARTING_FLAG, "utf8")) || 0;
    return Date.now() - since < 6 * 60 * 1000; // a flag left behind by a crash stops counting after 6 minutes
  } catch { return false; }
}

const handleMatchmaker = async (ws) => {
  // create hashes
  const ticketId = functions.MakeID().replace(/-/gi, "");
  const matchId = functions.MakeID().replace(/-/gi, "");
  const sessionId = functions.MakeID().replace(/-/gi, "");

  // The match server is already running when the game starts (the launcher waits for it), so the
  // status steps only need to arrive in order. Timing follows Syndicate's matchmaker.
  ws.send = (original => function (data) { if (ws.readyState === 1) original.call(ws, data); })(ws.send);

  Connecting();
  await functions.sleep(100);
  Waiting();
  await functions.sleep(100);
  Queued();
  await functions.sleep(300);
  if (serverStarting()) {
    console.log("[OG Matchmaker] A fresh match server is starting; keeping the player in the queue.");
    let waited = 0;
    while (serverStarting() && ws.readyState === 1 && waited < 5 * 60 * 1000) {
      await functions.sleep(1000);
      waited += 1000;
      if (waited % 5000 === 0) Queued();
    }
    if (ws.readyState !== 1) return; // cancelled in the lobby
    await functions.sleep(1500); // let the new server finish opening its port
  }
  SessionAssignment();
  await functions.sleep(200);
  Join();
  // Older clients (1.7.2 included) only finish the match assignment when the matchmaking socket
  // closes; left open, Ready never got past matchmaking.
  await functions.sleep(1000);
  if (ws.readyState === 1) ws.close(1000);

  function Connecting() {
    ws.send(
      JSON.stringify({
        payload: {
          state: "Connecting",
        },
        name: "StatusUpdate",
      })
    );
  }

  function Waiting() {
    ws.send(
      JSON.stringify({
        payload: {
          totalPlayers: 1,
          connectedPlayers: 1,
          state: "Waiting",
        },
        name: "StatusUpdate",
      })
    );
  }

  function Queued() {
    ws.send(
      JSON.stringify({
        payload: {
          ticketId: ticketId,
          queuedPlayers: 0,
          estimatedWaitSec: 0,
          status: {},
          state: "Queued",
        },
        name: "StatusUpdate",
      })
    );
  }

  function SessionAssignment() {
    ws.send(
      JSON.stringify({
        payload: {
          matchId: matchId,
          state: "SessionAssignment",
        },
        name: "StatusUpdate",
      })
    );
  }

  function Join() {
    ws.send(
      JSON.stringify({
        payload: {
          matchId: matchId,
          sessionId: sessionId,
          joinDelaySec: 1,
        },
        name: "Play",
      })
    );
  }
};

module.exports = handleMatchmaker;
// Also used by matchmaking.js (Save the World waits for its host the same way the queue does).
module.exports.serverStarting = serverStarting;
