const Express = require("express");
const express = Express.Router();
const fs = require("fs");
const path = require("path");
const iniparser = require("ini");
const config = iniparser.parse(fs.readFileSync(path.join(__dirname, "..", "Config", "config.ini")).toString());
const functions = require("./functions.js");
const stw = require("./stw.js");
const accounts = require("./accounts.js");
const matchmaker = require("./matchmaker.js");
const PLAYLIST_NAMES = { Playlist_DefaultSolo: "Solo", Playlist_DefaultDuo: "Duos", Playlist_DefaultSquad: "Squads" };

// Where a player's game finds the match server. The host's own game uses config.ini's address (127.0.0.1);
// a friend's game is sent to the address it reached this PC on (the host's Radmin/ZeroTier/LAN address).
// A custom [GameServer] ip in config.ini (another PC hosting the match) is used for everyone.
function gameServerAddress(req) {
    const configured = String(config.GameServer.ip || "127.0.0.1");
    if (!accounts.isLoopback(configured)) return configured;
    return accounts.serverAddressFor(req);
}
const supportedPlaylists = ["Playlist_DefaultSolo", "Playlist_DefaultDuo", "Playlist_DefaultSquad"];
// Pre-season and Season 1 (1.x) name the mode by number in the bucket ("3700114:0:NAE:10"): 2 Solo, 10 Duos,
// 9 Squads (the ids Erbium gives the game state). Later builds use the playlist's name.
const PLAYLIST_BY_ID = { "2": "Playlist_DefaultSolo", "10": "Playlist_DefaultDuo", "9": "Playlist_DefaultSquad" };
function playlistFromBucket(bucketId) {
    const parts = String(bucketId || "").split(":");
    for (const part of parts) {
        const named = supportedPlaylists.find(name => name.toLowerCase() === part.trim().toLowerCase());
        if (named) return named;
    }
    const id = (parts.length >= 4 ? parts[3] : parts[parts.length - 1] || "").trim();
    return PLAYLIST_BY_ID[id] || "Playlist_DefaultSolo";
}

// Battle Royale or Save the World, and Solo / Duos / Squads, are picked in the game. The launcher writes what its match
// server plays to server-playlist.txt (solo, duo, squad or stw). When the game asks for something else and nobody is in
// that match yet, this leaves playlist.request for the launcher, which restarts the match server for it, and holds the
// player meanwhile (match-starting.flag, see matchmaker.js).
const RUNTIME = path.join(__dirname, "..", "Launcher", "GameServer", "Runtime");
const SERVER_PLAYLIST = path.join(RUNTIME, "server-playlist.txt");
const PLAYLIST_REQUEST = path.join(RUNTIME, "playlist.request");
const STARTING_FLAG = path.join(RUNTIME, "match-starting.flag");
const OCCUPANCY = path.join(RUNTIME, "occupancy.json");
const TEAM_OF = { Playlist_DefaultSolo: "solo", Playlist_DefaultDuo: "duo", Playlist_DefaultSquad: "squad" };

// Bot teammates (Duos / Squads fill): a party smaller than the team is filled with bots. The match server reads
// Runtime/team-fill/<hex of the player's name>.txt when it puts bots on teams (pid=0: any match server). The places of
// party members still loading in are kept for them for 75 seconds ("reserve"). The game's Fill / Don't Fill choice
// is followed when the ticket carries one; without it, fill is on.
const TEAM_FILL_DIR = path.join(RUNTIME, "team-fill");
let loggedTicketKeys = false;
function wantsFill(query) {
    for (const [key, value] of Object.entries(query || {})) {
        if (!/fill/i.test(key)) continue;
        const text = String(Array.isArray(value) ? value[0] : value).toLowerCase();
        if (["false", "0", "no", "nofill", "off"].includes(text)) return false;
    }
    return true;
}

function writeTeamFill(playlist, player, partyPlayers, query) {
    const mode = TEAM_OF[playlist];
    if (!loggedTicketKeys) { loggedTicketKeys = true; accounts.log(`matchmaking options from the game: ${Object.keys(query || {}).join(", ") || "(none)"}`); }
    if (mode !== "duo" && mode !== "squad") return;
    const size = mode === "duo" ? 2 : 4;
    const members = partyPlayers.length ? partyPlayers : [player];
    const fill = wantsFill(query);
    const now = Math.floor(Date.now() / 1000);
    try {
        fs.mkdirSync(TEAM_FILL_DIR, { recursive: true });
        for (const id of members) {
            const name = String(accounts.displayNameFor(id) || id).toLowerCase();
            const file = path.join(TEAM_FILL_DIR, `${Buffer.from(name, "utf8").toString("hex")}.txt`);
            fs.writeFileSync(file, [`pid=0`, `expires=${now + 15 * 60}`, `fill=${fill ? 1 : 0}`, `mode=${mode}`, `party=${members.length}`, `reserve=${now + 75}`, ""].join("\r\n"), "utf8");
        }
        const bots = fill ? Math.max(0, size - members.length) : 0;
        accounts.log(bots ? `${accounts.displayNameFor(player)}'s team gets ${bots} bot teammate${bots > 1 ? "s" : ""} (${PLAYLIST_NAMES[playlist]}, party of ${members.length})`
            : `${accounts.displayNameFor(player)}'s team: no bot teammates (${fill ? "full party" : "Don't Fill"})`);
    } catch (error) {
        accounts.log(`could not set up bot teammates: ${error.message}`);
    }
}

// What the game asked for, so a mode that was read wrong can be seen afterwards (Runtime/matchmaking.log).
function logTicket(bucketId, playlist, query) {
    try {
        const file = path.join(RUNTIME, "matchmaking.log");
        try { if (fs.statSync(file).size > 256 * 1024) fs.rmSync(file, { force: true }); } catch {}
        fs.mkdirSync(RUNTIME, { recursive: true });
        const options = Object.entries(query || {}).filter(([key]) => key !== "partyPlayerIds").map(([key, value]) => `${key}=${value}`).join("&");
        fs.appendFileSync(file, `${new Date().toISOString()} bucket=${bucketId} -> ${playlist} ${options}\r\n`, "utf8");
    } catch {}
}

function readFresh(file, maxAgeMs) {
    try {
        if (Date.now() - fs.statSync(file).mtimeMs > maxAgeMs) return null;
        return fs.readFileSync(file, "utf8");
    } catch { return null; }
}

function serverPlays() {
    try { return fs.readFileSync(SERVER_PLAYLIST, "utf8").trim(); } catch { return ""; }
}

function writeRequest(request) {
    const at = Date.now();
    fs.mkdirSync(RUNTIME, { recursive: true });
    fs.writeFileSync(PLAYLIST_REQUEST, JSON.stringify({ ...request, at }), "utf8");
    fs.writeFileSync(STARTING_FLAG, String(at), "utf8");
}

function pendingRequest() {
    try { return JSON.parse(readFresh(PLAYLIST_REQUEST, 60 * 1000) || "null"); } catch { return null; }
}

function playersInMatch() {
    try {
        const occupancy = JSON.parse(readFresh(OCCUPANCY, 5000) || "null");
        return occupancy && occupancy.Connected > 0 && !occupancy.Ended ? occupancy.Connected : 0;
    } catch { return 0; }
}

// Only the player on this PC switches its match server between Battle Royale and Save the World (a friend picking Save
// the World must not end the host's Battle Royale).
function fromThisPc(req) {
    return accounts.isLoopback(req.socket.remoteAddress);
}

// Battle Royale or Save the World picked in the game (the subgame select screen, or Save the World asking for a
// server). "stw" switches the match server to Save the World, "br" back to Battle Royale.
function requestGameMode(mode, req, player) {
    if (mode === "stw" && !stw.isOpen()) return false; // Save the World is closed for now (structure/stw.js)
    const current = serverPlays();
    if (!current) return false; // no match server from the launcher on this PC
    if ((mode === "stw") === (current === "stw")) return false; // already playing that
    const name = accounts.displayNameFor(player);
    if (!fromThisPc(req)) {
        accounts.log(`${name} picked ${mode === "stw" ? "Save the World" : "Battle Royale"}; the match server only switches for the player on this PC`);
        return false;
    }
    const pending = pendingRequest();
    if (pending && pending.mode === mode) return true;
    if (mode === "stw" && playersInMatch()) {
        accounts.log(`${name} picked Save the World, but there are players in the Battle Royale match; it stays on Battle Royale`);
        return false;
    }
    try {
        writeRequest({ mode, by: name });
        accounts.log(mode === "stw" ? `${name} picked Save the World: switching the match server to Save the World`
            : `${name} picked Battle Royale: switching the match server back to Battle Royale`);
        return true;
    } catch (error) {
        accounts.log(`could not switch the match server: ${error.message}`);
        return false;
    }
}

function requestTeamSize(playlist, player, req) {
    const want = TEAM_OF[playlist];
    const current = serverPlays();
    if (!want || !current || current === want) return; // no launcher match server here, or it already plays this
    const name = accounts.displayNameFor(player);
    // Back from Save the World: Battle Royale with this team size.
    if (current === "stw") {
        if (!fromThisPc(req)) { accounts.log(`${name} is looking for a Battle Royale match, but this PC's match server is on Save the World`); return; }
        const pending = pendingRequest();
        if (pending && pending.mode === "br" && pending.team === want) return;
        try {
            writeRequest({ mode: "br", team: want, by: name });
            accounts.log(`${name} picked Battle Royale (${PLAYLIST_NAMES[playlist]}): switching the match server back from Save the World`);
        } catch (error) {
            accounts.log(`could not switch the match server to Battle Royale: ${error.message}`);
        }
        return;
    }
    const pending = pendingRequest();
    if (pending && pending.team === want) return;
    let occupancy = null;
    try { occupancy = JSON.parse(readFresh(OCCUPANCY, 5000) || "null"); } catch {}
    if (occupancy && occupancy.Connected > 0 && !occupancy.Ended) {
        accounts.log(`${name} picked ${PLAYLIST_NAMES[playlist]}, but the match server is playing ${PLAYLIST_NAMES[Object.keys(TEAM_OF).find(key => TEAM_OF[key] === current)] || current} with players in it; joining that match`);
        return;
    }
    const at = Date.now();
    try {
        fs.mkdirSync(RUNTIME, { recursive: true });
        fs.writeFileSync(PLAYLIST_REQUEST, JSON.stringify({ team: want, at, by: name }), "utf8");
        fs.writeFileSync(STARTING_FLAG, String(at), "utf8");
        accounts.log(`${name} picked ${PLAYLIST_NAMES[playlist]}: restarting the match server for it (about 30 seconds in the queue)`);
    } catch (error) {
        accounts.log(`could not switch the match server to ${PLAYLIST_NAMES[playlist]}: ${error.message}`);
    }
}

express.get("/fortnite/api/matchmaking/session/findPlayer/*", async (req, res) => {
    res.status(200);
    res.end();
})

express.get("/fortnite/api/game/v2/matchmakingservice/ticket/player/*", async (req, res) => {
    const bucketId = typeof req.query.bucketId === "string" ? req.query.bucketId : "";
    const playlist = playlistFromBucket(bucketId);
    logTicket(bucketId, playlist, req.query);

    res.cookie("currentbuildUniqueId", bucketId.split(":")[0] || "0");
    res.cookie("currentPlaylist", playlist);

    const player = accounts.accountFromRequest(req);
    const partyPlayers = String(req.query.partyPlayerIds || "").split(",").filter(Boolean);
    accounts.log(`${accounts.displayNameFor(player)} is looking for a match (${PLAYLIST_NAMES[playlist] || playlist}${partyPlayers.length > 1 ? `, party of ${partyPlayers.length}` : ""})`);
    requestTeamSize(playlist, player, req);
    writeTeamFill(playlist, player, partyPlayers, req.query);

    res.json({
        "serviceUrl": accounts.websocketUrlFor(req),
        "ticketType": "mms-player",
        "payload": "69=",
        "signature": "420="
    })
    res.end();
})

express.get("/fortnite/api/game/v2/matchmaking/account/:accountId/session/:sessionId", async (req, res) => {
    res.json({
        "accountId": req.params.accountId,
        "sessionId": req.params.sessionId,
        // Erbium does not encrypt the Battle Royale connection. A real 32-byte key here made the game encrypt
        // its packets and the match server could not read them; "none" is ignored by the client
        // (same as Syndicate's backend). The Save the World tutorial session is the exception: its beacon
        // needs the key the match server's beacon uses (structure/stw.js).
        "key": stw.stwSession(req.params.sessionId) ? stw.BEACON_KEY : "none"
    })
})

express.get("/fortnite/api/matchmaking/session/:session_id", async (req, res) => {
    const stwSession = stw.stwSession(req.params.session_id);
    if (stwSession) return res.json({ ...stwSession, lastUpdated: new Date().toISOString() });

    const playlist = supportedPlaylists.includes(req.cookies.currentPlaylist)
        ? req.cookies.currentPlaylist
        : "Playlist_DefaultSolo";

    res.json({
        "id": req.params.session_id,
        "ownerId": functions.MakeID().replace(/-/ig, "").toUpperCase(),
        "ownerName": "LawinServer 1.7.2",
        "serverName": "LawinServer 1.7.2",
        "serverAddress": gameServerAddress(req),
        "serverPort": Number(config.GameServer.port),
        "maxPublicPlayers": 100,
        "openPublicPlayers": 100,
        "maxPrivatePlayers": 0,
        "openPrivatePlayers": 0,
        "attributes": {
          "REGION_s": "EU",
          "GAMEMODE_s": "FORTATHENA",
          "ALLOWBROADCASTING_b": true,
          "SUBREGION_s": "GB",
          "DCID_s": "FORTNITE-LIVEEUGCEC1C2E30UBRCORE0A-14840880",
          "tenant_s": "Fortnite",
          "MATCHMAKINGPOOL_s": "Any",
          "STORMSHIELDDEFENSETYPE_i": 0,
          "HOTFIXVERSION_i": 0,
          "PLAYLISTNAME_s": playlist,
          "SESSIONKEY_s": functions.MakeID().replace(/-/ig, "").toUpperCase(),
          "TENANT_s": "Fortnite",
          "BEACONPORT_i": 15009
        },
        "publicPlayers": [],
        "privatePlayers": [],
        "totalPlayers": 0,
        "allowJoinInProgress": false,
        "shouldAdvertise": false,
        "isDedicated": false,
        "usesStats": false,
        "allowInvites": false,
        "usesPresence": false,
        "allowJoinViaPresence": true,
        "allowJoinViaPresenceFriendsOnly": false,
        "buildUniqueId": req.cookies.currentbuildUniqueId || "0", // buildUniqueId is different for every build, this uses the netver of the version you're currently using
        "lastUpdated": new Date().toISOString(),
        "started": false
      })
})

express.post("/fortnite/api/matchmaking/session/*/join", async (req, res) => {
    const player = accounts.accountFromRequest(req, false);
    if (player && !accounts.isLoopback(req.socket.remoteAddress)) accounts.log(`${accounts.displayNameFor(player)} is joining the match on ${gameServerAddress(req)}:${config.GameServer.port}`);
    res.status(204);
    res.end();
})

// The subgame select screen counts each pick (SubGameSelectCount_Campaign = Save the World,
// SubGameSelectCount_Athena = Battle Royale): the match server switches over while the player is still in the menus.
// The counter itself is kept by mcp.js.
express.post("/fortnite/api/game/v2/profile/*/client/IncrementNamedCounterStat", (req, res, next) => {
    const counter = String(req.body?.counterName || "");
    try {
        if (/^SubGameSelectCount_/i.test(counter)) {
            const player = accounts.accountFromRequest(req, false) || String(req.params[0] || "").split("/")[0];
            if (/_Campaign$/i.test(counter)) requestGameMode("stw", req, player);
            else if (/_Athena$/i.test(counter)) requestGameMode("br", req, player);
        }
    } catch (error) {
        accounts.log(`could not read the game mode pick: ${error.message}`);
    }
    next();
});

// Save the World: 1.7.2 asks for an empty dedicated server (GAMEMODE_s FORTEMPTY) to load a mission on, and the local
// match server is offered as that server. If it is still on Battle Royale (or switching), the answer waits until the
// Save the World host is ready, up to 2 minutes.
const STW_WAIT_MS = 120 * 1000;
express.post("/fortnite/api/matchmaking/session/matchMakingRequest", async (req, res) => {
    if (!stw.wantsEmptyServer(req.body)) return res.json([]);
    if (!stw.isOpen()) {
        console.log("[OG STW] Save the World is closed for now; no server offered.");
        return res.json([]);
    }
    const player = accounts.accountFromRequest(req, false);
    requestGameMode("stw", req, player);
    if (matchmaker.serverStarting() && fromThisPc(req)) {
        console.log("[OG STW] Waiting for the Save the World host before answering the game.");
        const started = Date.now();
        let closed = false;
        req.on("close", () => { closed = true; });
        while (matchmaker.serverStarting() && !closed && Date.now() - started < STW_WAIT_MS) await functions.sleep(1000);
        if (closed) return;
        if (matchmaker.serverStarting()) {
            console.log("[OG STW] The Save the World host is still loading; the game can try again in a moment.");
            return res.json([]);
        }
        await functions.sleep(2000); // let its beacon open
    }
    const session = stw.emptyServerSession(req.body, config.GameServer.ip, Number(config.GameServer.port));
    console.log(`[OG STW] Offering the local match server for Save the World (session ${session.id}).`);
    res.json([session]);
})

module.exports = express;
