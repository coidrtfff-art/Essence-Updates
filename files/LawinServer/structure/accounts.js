// Essence multiplayer: accounts, sign-in tokens and friends for everyone who plays on this server.
//
// LawinServer was made for one player: every token was "lawinstokenlol" and the account was the name in
// Config/config.ini. Friends who join the host's server (over Radmin VPN / ZeroTier) each sign in with their
// own name, so each player gets a token that carries their account, and their own friends list.
//
// The account id is the display name itself when it is a plain name (letters, numbers, _ - .), the way
// LawinServer always did it; any other name gets a hex id so it is safe inside XMPP addresses and URLs.

const fs = require("fs");
const path = require("path");
const iniparser = require("ini");

const ROOT = path.join(__dirname, "..");
const CONFIG_PATH = path.join(ROOT, "Config", "config.ini");
const DATA_DIR = path.join(ROOT, "Config", "multiplayer");
const ACCOUNTS_FILE = path.join(DATA_DIR, "accounts.json");
const FRIENDS_FILE = path.join(DATA_DIR, "friends.json");
const TOKEN_PREFIX = "og1-";
const NAME_PREFIX = "og-"; // the launcher passes the display name as -AUTH_PASSWORD=og-<hex of the name>
const PLAIN_ID = /^[A-Za-z0-9_.-]{1,32}$/;

function log(message) {
    console.log(`[Multiplayer] ${message}`);
}

function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

function writeJson(file, value) {
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const temp = `${file}.tmp`;
        fs.writeFileSync(temp, JSON.stringify(value, null, 2));
        fs.renameSync(temp, file);
    } catch (error) {
        log(`could not save ${path.basename(file)}: ${error.message}`);
    }
}

function config() {
    try { return iniparser.parse(fs.readFileSync(CONFIG_PATH, "utf8")); } catch { return {}; }
}

// [Multiplayer] AutoFriend=true: everyone who signs in to this server is friends with everyone else. Off by default:
// players add each other from the game's friends list (Add Friend, then accept the request).
function autoFriendEnabled() {
    const value = config().Multiplayer?.AutoFriend;
    return value === true || String(value).toLowerCase() === "true";
}

function configName() {
    const cfg = config().Config || {};
    const name = typeof cfg.displayName === "string" ? cfg.displayName.trim() : "";
    return name || "LawinServer";
}

function cleanName(value) {
    let name = String(value ?? "").trim();
    if (name.includes("@")) name = name.split("@")[0];
    name = name.replace(/[\u0000-\u001f\u007f<>&"'\/\\]/g, "").trim();
    if (!name || name.length > 32) return "";
    if (name.toLowerCase() === "unused") return "";
    return name;
}

// "og-4a6f65" -> "Joe"; anything else is used as it is.
function decodeLoginName(value) {
    const text = String(value ?? "").trim();
    if (text.toLowerCase().startsWith(NAME_PREFIX) && /^[0-9a-f]+$/i.test(text.slice(NAME_PREFIX.length))) {
        try { return cleanName(Buffer.from(text.slice(NAME_PREFIX.length), "hex").toString("utf8")); } catch { return ""; }
    }
    return cleanName(text);
}

// Account ids are lower case (XMPP addresses ignore case); the display name keeps the player's spelling.
function idForName(name) {
    if (PLAIN_ID.test(name)) return name.toLowerCase();
    return "og" + Buffer.from(name.toLowerCase(), "utf8").toString("hex").slice(0, 30);
}

function normId(accountId) {
    return String(accountId ?? "").split("@")[0].trim().toLowerCase();
}

/* Accounts */

let accounts = null; // id -> { displayName, created, lastLogin, lastAddress }
function loadAccounts() {
    if (!accounts) accounts = readJson(ACCOUNTS_FILE, {});
    return accounts;
}

function saveAccounts() { writeJson(ACCOUNTS_FILE, loadAccounts()); }

function displayNameFor(accountId) {
    const id = normId(accountId);
    return loadAccounts()[id]?.displayName || String(accountId ?? "").split("@")[0];
}

function findByDisplayName(displayName) {
    const wanted = String(displayName ?? "").trim().toLowerCase();
    if (!wanted) return null;
    const all = loadAccounts();
    for (const [id, account] of Object.entries(all)) {
        if (String(account.displayName).toLowerCase() === wanted || id.toLowerCase() === wanted) return { id, displayName: account.displayName };
    }
    return null;
}

function register(displayName, address) {
    const id = idForName(displayName);
    const all = loadAccounts();
    const now = new Date().toISOString();
    const isNew = !all[id];
    all[id] = { ...(all[id] || { created: now }), displayName, lastLogin: now, lastAddress: address || all[id]?.lastAddress || "" };
    saveAccounts();
    if (isNew) log(`new player on this server: ${displayName}${address && !isLoopback(address) ? ` (from ${address})` : ""}`);
    if (autoFriendEnabled()) autoFriend(id);
    return id;
}

/* Tokens */

function tokenFor(accountId) {
    return TOKEN_PREFIX + Buffer.from(String(accountId), "utf8").toString("base64url");
}

function accountFromToken(token) {
    const text = String(token ?? "").trim().replace(/^(bearer|basic)\s+/i, "");
    if (!text.startsWith(TOKEN_PREFIX)) return "";
    try {
        const id = Buffer.from(text.slice(TOKEN_PREFIX.length), "base64url").toString("utf8");
        return /^[^\u0000-\u001f@\/<>&"' ]{1,40}$/.test(id) ? normId(id) : "";
    } catch { return ""; }
}

// The signed-in account behind a request: its token, else the name in config.ini (the host).
function accountFromRequest(req, fallback = true) {
    const fromToken = accountFromToken(req.headers?.authorization);
    if (fromToken) return fromToken;
    return fallback ? idForName(configName()) : "";
}

// Which account a sign-in (POST /account/api/oauth/token) is for. A client_credentials token (asked for
// before the player signs in) belongs to no player: it stays the old shared token.
function accountForLogin(body = {}, address = "") {
    const grant = String(body.grant_type || "");
    if (grant === "client_credentials") return { accountId: idForName(configName()), client: true };
    if (grant === "refresh_token") {
        const id = accountFromToken(body.refresh_token);
        if (id) return { accountId: id, client: false };
    }
    const name = decodeLoginName(body.exchange_code) || decodeLoginName(body.password) || decodeLoginName(body.username);
    return { accountId: register(name || configName(), address), client: false };
}

/* Friends */

// version 2: friends are added by hand. The friendships version 1 made automatically for everyone who had signed in
// are cleared once, so each player starts with an empty list and adds the people they want.
const FRIENDS_VERSION = 2;
let friends = null; // { version, links: { [accountId]: { [friendId]: { status, direction, created, favorite } } }, removed: { "a|b": true } }
function loadFriends() {
    if (!friends) {
        friends = readJson(FRIENDS_FILE, null);
        const old = friends && typeof friends === "object" && friends.links;
        if (!old || Number(friends.version || 1) < FRIENDS_VERSION) {
            const had = old ? Object.values(friends.links).reduce((n, list) => n + Object.keys(list || {}).length, 0) : 0;
            friends = { version: FRIENDS_VERSION, links: {}, removed: {} };
            if (old) {
                writeJson(FRIENDS_FILE, friends);
                log(`friends are now added by hand: cleared ${had / 2 | 0} automatic friendship(s)`);
            }
        }
        if (!friends.removed) friends.removed = {};
        friends.version = FRIENDS_VERSION;
    }
    return friends;
}

function saveFriends() { writeJson(FRIENDS_FILE, loadFriends()); }

function pairKey(a, b) { return [a, b].sort().join("|"); }

function linksOf(accountId) {
    const data = loadFriends();
    const id = normId(accountId);
    if (!data.links[id]) data.links[id] = {};
    return data.links[id];
}

function friendEntries(accountId, includePending = true) {
    return Object.entries(linksOf(accountId))
        .filter(([, link]) => includePending || link.status === "ACCEPTED")
        .map(([id, link]) => ({ accountId: id, status: link.status, direction: link.direction, created: link.created, favorite: link.favorite === true }));
}

function link(a, b, status, direction, created) {
    linksOf(a)[b] = { ...(linksOf(a)[b] || {}), status, direction, created, favorite: linksOf(a)[b]?.favorite === true };
}

function makeFriends(a, b, created = new Date().toISOString()) {
    const directionA = linksOf(a)[b]?.direction || "OUTBOUND";
    const directionB = linksOf(b)[a]?.direction || (directionA === "OUTBOUND" ? "INBOUND" : "OUTBOUND");
    link(a, b, "ACCEPTED", directionA, linksOf(a)[b]?.created || created);
    link(b, a, "ACCEPTED", directionB, linksOf(b)[a]?.created || created);
    delete loadFriends().removed[pairKey(a, b)];
}

// Send a friend request, or accept one that is waiting. Returns "requested", "accepted" or "already".
function requestFriend(from, to) {
    from = normId(from); to = normId(to);
    if (!from || !to || from === to) return "already";
    const mine = linksOf(from)[to];
    const theirs = linksOf(to)[from];
    if (mine?.status === "ACCEPTED" && theirs?.status === "ACCEPTED") return "already";
    const now = new Date().toISOString();
    if (theirs?.status === "PENDING" && theirs.direction === "OUTBOUND") {
        makeFriends(from, to, now);
        saveFriends();
        notifyFriend(from, to);
        notifyFriend(to, from);
        log(`${displayNameFor(from)} and ${displayNameFor(to)} are now friends`);
        return "accepted";
    }
    if (mine?.status === "PENDING" && mine.direction === "OUTBOUND") return "already";
    link(from, to, "PENDING", "OUTBOUND", now);
    link(to, from, "PENDING", "INBOUND", now);
    delete loadFriends().removed[pairKey(from, to)];
    saveFriends();
    notifyFriend(from, to);
    notifyFriend(to, from);
    log(`${displayNameFor(from)} sent ${displayNameFor(to)} a friend request`);
    return "requested";
}

function removeFriend(from, to) {
    from = normId(from); to = normId(to);
    const had = Boolean(linksOf(from)[to] || linksOf(to)[from]);
    delete linksOf(from)[to];
    delete linksOf(to)[from];
    loadFriends().removed[pairKey(from, to)] = true; // automatic friends don't bring this one back
    saveFriends();
    if (had) {
        notifyRemoval(from, to);
        notifyRemoval(to, from);
        log(`${displayNameFor(from)} removed ${displayNameFor(to)} as a friend`);
    }
    return had;
}

function autoFriend(accountId) {
    const data = loadFriends();
    let added = 0;
    for (const other of Object.keys(loadAccounts())) {
        if (other === accountId || data.removed[pairKey(accountId, other)]) continue;
        if (linksOf(accountId)[other]?.status === "ACCEPTED" && linksOf(other)[accountId]?.status === "ACCEPTED") continue;
        makeFriends(other, accountId);
        notifyFriend(accountId, other);
        notifyFriend(other, accountId);
        added++;
    }
    if (added) {
        saveFriends();
        log(`${displayNameFor(accountId)} is now friends with ${added} other player(s) on this server`);
    }
}

/* XMPP notifications (the friends list in the game updates without reopening it) */

function sendToAccount(accountId, body) {
    if (!global.Clients) return 0;
    const text = typeof body === "object" ? JSON.stringify(body) : String(body);
    let sent = 0;
    for (const client of global.Clients) {
        if (normId(client.accountId) !== normId(accountId)) continue;
        try {
            const XMLBuilder = require("xmlbuilder");
            client.client.send(XMLBuilder.create("message")
                .attribute("from", "xmpp-admin@prod.ol.epicgames.com")
                .attribute("xmlns", "jabber:client")
                .attribute("to", client.jid)
                .element("body", text).up().toString());
            sent++;
        } catch {}
    }
    return sent;
}

// Tells `to` about their friendship with `about`, as it now stands.
function notifyFriend(to, about) {
    const entry = linksOf(to)[about];
    if (!entry) return;
    const timestamp = new Date().toISOString();
    sendToAccount(to, {
        payload: { accountId: about, status: entry.status, direction: entry.direction, created: entry.created, favorite: entry.favorite === true },
        type: "com.epicgames.friends.core.apiobjects.Friend",
        timestamp
    });
    sendToAccount(to, {
        type: "FRIENDSHIP_REQUEST",
        timestamp,
        from: entry.direction === "INBOUND" ? about : to,
        to: entry.direction === "INBOUND" ? to : about,
        status: entry.status
    });
}

function notifyRemoval(to, about) {
    const timestamp = new Date().toISOString();
    sendToAccount(to, { payload: { accountId: about, reason: "DELETED" }, type: "com.epicgames.friends.core.apiobjects.FriendRemoval", timestamp });
    sendToAccount(to, { type: "FRIENDSHIP_REMOVE", timestamp, from: about, to, reason: "DELETED" });
}

/* Addresses */

function cleanAddress(address) {
    return String(address ?? "").replace(/^::ffff:/i, "");
}

function isLoopback(address) {
    const a = cleanAddress(address);
    return !a || a === "::1" || a.startsWith("127.") || a.toLowerCase() === "localhost";
}

// The address this PC answered the request on: 127.0.0.1 for the host's own game, the VPN address
// (Radmin 26.x.x.x, ZeroTier, LAN) for a friend's game. Friends must be sent to that address.
function serverAddressFor(req) {
    const local = cleanAddress(req.socket?.localAddress);
    return isLoopback(local) ? "127.0.0.1" : local;
}

function websocketUrlFor(req) {
    const address = serverAddressFor(req);
    return `ws://${address.includes(":") ? `[${address}]` : address}`;
}

function onlineAccounts() {
    return [...new Set((global.Clients || []).map(client => client.accountId))];
}

module.exports = {
    log,
    cleanName,
    decodeLoginName,
    idForName,
    normId,
    displayNameFor,
    findByDisplayName,
    register,
    tokenFor,
    accountFromToken,
    accountFromRequest,
    accountForLogin,
    friendEntries,
    requestFriend,
    removeFriend,
    autoFriendEnabled,
    sendToAccount,
    cleanAddress,
    isLoopback,
    serverAddressFor,
    websocketUrlFor,
    onlineAccounts,
    loadAccounts,
    configName
};
