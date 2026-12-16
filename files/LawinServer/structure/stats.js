// Career stats (Battle Royale) for the OG launcher.
//
// The match server writes one small JSON file per event to
// Launcher/GameServer/Runtime/progression-queue: "kill" (one per elimination), "match" (when you are
// eliminated or win, with your place) and "win". This module reads those files, keeps its own copy in
// profiles/stats-store.json (so the stats survive if the queue folder is cleaned), and answers the
// stats requests the game makes. 1.7.2 asks statsv1 (".../bulk/window/alltime"); later builds ask statsv2.

const fs = require("fs");
const path = require("path");
const accounts = require("./accounts.js");

const QUEUE_DIR = path.join(__dirname, "..", "Launcher", "GameServer", "Runtime", "progression-queue");
const STORE_FILE = path.join(__dirname, "..", "profiles", "stats-store.json");

// statsv1 playlist ids: p2 solo, p10 duos, p9 squads.
const MODES = {
    solo: { v1: "p2", v2: "playlist_defaultsolo", top: [1, 10, 25] },
    duos: { v1: "p10", v2: "playlist_defaultduo", top: [1, 5, 12] },
    squad: { v1: "p9", v2: "playlist_defaultsquad", top: [1, 3, 6] }
};

function modeKey(mode) {
    const m = String(mode || "").toLowerCase();
    if (m.startsWith("duo")) return "duos";
    if (m.startsWith("squad") || m === "trios") return "squad";
    return "solo";
}

let store = null;

function loadStore() {
    if (store) return store;
    try {
        store = JSON.parse(fs.readFileSync(STORE_FILE, "utf8"));
    } catch {
        store = {};
    }
    if (!store.seen || typeof store.seen !== "object") store.seen = {};
    if (!store.matches || typeof store.matches !== "object") store.matches = {};
    return store;
}

function saveStore() {
    try {
        fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true });
        const temp = STORE_FILE + ".tmp";
        fs.writeFileSync(temp, JSON.stringify(store, null, 1), "utf8");
        fs.renameSync(temp, STORE_FILE);
    } catch (err) {
        console.log("[Stats] Could not save stats-store.json:", err.message);
    }
}

// Reads any queue files not seen before into the store.
function ingest() {
    const s = loadStore();
    let files;
    try { files = fs.readdirSync(QUEUE_DIR); } catch { return s; }
    let changed = false;

    for (const name of files) {
        if (!name.toLowerCase().endsWith(".json") || s.seen[name]) continue;
        let event;
        try {
            event = JSON.parse(fs.readFileSync(path.join(QUEUE_DIR, name), "utf8"));
        } catch {
            continue; // half-written: try again next time
        }
        s.seen[name] = 1;
        changed = true;
        if (!event || !event.match || !event.username) continue;
        if (event.arena) continue; // Arena is not part of 1.7.2's career stats

        const match = s.matches[event.match] || (s.matches[event.match] = {
            username: String(event.username),
            mode: modeKey(event.mode),
            kills: 0,
            place: 0,
            seconds: 0,
            players: 0,
            ended: false,
            at: 0
        });
        const when = (() => { try { return Math.floor(fs.statSync(path.join(QUEUE_DIR, name)).mtimeMs / 1000); } catch { return 0; } })();
        match.at = Math.max(match.at || 0, when);

        switch (event.kind) {
            case "kill":
                match.kills += 1;
                break;
            case "match":
                match.ended = true;
                if (event.place > 0) match.place = event.place;
                match.seconds = Math.max(match.seconds, Number(event.seconds) || 0);
                match.players = Number(event.players) || match.players;
                break;
            case "win":
                match.ended = true;
                match.place = 1;
                match.seconds = Math.max(match.seconds, Number(event.seconds) || 0);
                break;
            case "survival":
                match.seconds = Math.max(match.seconds, Number(event.seconds) || 0);
                break;
        }
    }

    if (changed) saveStore();
    return s;
}

// Which recorded player is this account? The account id is the display name. If it matches no one but only
// one player has ever been recorded, those stats are yours only if this is your own PC (you changed your name);
// a friend on your server, or someone using a copy you sent, never gets them.
function matchesFor(accountId) {
    const s = ingest();
    const all = Object.values(s.matches);
    const id = String(accountId || "").toLowerCase();
    let mine = all.filter(m => m.username.toLowerCase() === id);
    const isHost = accounts.normId(id) === accounts.normId(accounts.idForName(accounts.configName()));
    if (!mine.length && isHost) {
        const names = [...new Set(all.map(m => m.username.toLowerCase()))];
        if (names.length === 1) mine = all;
    }
    return mine;
}

function totals(accountId) {
    const result = {};
    for (const key of Object.keys(MODES)) {
        result[key] = { matchesplayed: 0, kills: 0, minutesplayed: 0, lastmodified: 0, place: {} };
        for (const top of MODES[key].top) result[key].place[top] = 0;
    }
    for (const m of matchesFor(accountId)) {
        const t = result[m.mode] || result.solo;
        t.kills += m.kills;
        t.lastmodified = Math.max(t.lastmodified, m.at || 0);
        if (!m.ended) continue; // still in progress (or the game closed before the end): kills count, the match not yet
        t.matchesplayed += 1;
        t.minutesplayed += Math.round((m.seconds || 0) / 60);
        for (const top of MODES[m.mode].top) if (m.place > 0 && m.place <= top) t.place[top] += 1;
    }
    return result;
}

// statsv1: an array of { name, value, window, ownerType }.
function statsV1(accountId) {
    const out = [];
    const add = (name, value) => out.push({ name, value, window: "alltime", ownerType: 1 });
    const all = totals(accountId);
    for (const [key, t] of Object.entries(all)) {
        const p = MODES[key].v1;
        for (const platform of ["pc"]) {
            add(`br_matchesplayed_${platform}_m0_${p}`, t.matchesplayed);
            add(`br_kills_${platform}_m0_${p}`, t.kills);
            add(`br_minutesplayed_${platform}_m0_${p}`, t.minutesplayed);
            add(`br_lastmodified_${platform}_m0_${p}`, t.lastmodified);
            add(`br_score_${platform}_m0_${p}`, 0);
            for (const [top, count] of Object.entries(t.place)) add(`br_placetop${top}_${platform}_m0_${p}`, count);
        }
    }
    return out;
}

// statsv2: { stats: { name: value } } with input-type names.
function statsV2(accountId) {
    const stats = {};
    const all = totals(accountId);
    for (const [key, t] of Object.entries(all)) {
        const p = MODES[key].v2;
        for (const input of ["keyboardmouse"]) {
            stats[`br_matchesplayed_${input}_m0_${p}`] = t.matchesplayed;
            stats[`br_kills_${input}_m0_${p}`] = t.kills;
            stats[`br_minutesplayed_${input}_m0_${p}`] = t.minutesplayed;
            stats[`br_lastmodified_${input}_m0_${p}`] = t.lastmodified;
            for (const [top, count] of Object.entries(t.place)) stats[`br_placetop${top}_${input}_m0_${p}`] = count;
        }
    }
    return {
        startTime: 0,
        endTime: 0,
        stats,
        accountId
    };
}

module.exports = { statsV1, statsV2, totals, ingest };
