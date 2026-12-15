const Express = require("express");
const express = Express.Router();
const functions = require("./functions.js");
const accounts = require("./accounts.js");

// Friends for everyone on this server (accounts.js keeps each player's list). Friend requests sent from
// the game's social panel arrive here; the other player is told over XMPP so their list updates at once.

function selfEntry(accountId) {
    // LawinServer always listed the player as their own friend; builds before Season 7 keep that entry.
    return { "accountId": accountId, "status": "ACCEPTED", "direction": "OUTBOUND", "created": "2017-09-26T00:00:00.000Z", "favorite": false };
}

function noContent(res) {
    res.status(204);
    res.end();
}

function canActFor(req, accountId) {
    // The token's account must be the account in the path (a missing token is the host's own game).
    const caller = accounts.accountFromRequest(req, false);
    return !caller || caller === accountId;
}

function forbidden(res) {
    res.set({ "X-Epic-Error-Name": "errors.com.epicgames.common.authentication.token_verification_failed", "X-Epic-Error-Code": 1014 });
    res.status(401).json({
        "errorCode": "errors.com.epicgames.common.authentication.token_verification_failed",
        "errorMessage": "This sign-in can't change another player's friends.",
        "numericErrorCode": 1014,
        "originatingService": "com.epicgames.friends.public",
        "intent": "prod"
    });
}

express.get("/friends/api/v1/*/settings", async (req, res) => {
    res.json({ "acceptInvites": "public" })
})

express.get("/friends/api/v1/*/blocklist", async (req, res) => {
    res.json([])
})

express.get("/friends/api/public/friends/:accountId", async (req, res) => {
    const memory = functions.GetVersionInfo(req);
    const accountId = String(req.params.accountId).split("@")[0];
    const includePending = String(req.query.includePending ?? "true").toLowerCase() !== "false";
    const list = accounts.friendEntries(accountId, includePending);

    if (memory.season < 7 && !list.find(entry => entry.accountId == accountId)) list.push(selfEntry(accountId));
    res.json(list);
})

express.get("/friends/api/public/friends/:accountId/:friendId", async (req, res) => {
    const entry = accounts.friendEntries(req.params.accountId).find(item => item.accountId == req.params.friendId);
    if (!entry) return res.status(404).json({
        "errorCode": "errors.com.epicgames.friends.friendship_not_found",
        "errorMessage": "Friendship not found",
        "numericErrorCode": 14004,
        "originatingService": "com.epicgames.friends.public",
        "intent": "prod"
    });
    res.json(entry);
})

// Send a friend request (or accept the one the other player sent).
express.post("/friends/api/public/friends/:accountId/:friendId", async (req, res) => {
    if (!canActFor(req, req.params.accountId)) return forbidden(res);
    accounts.requestFriend(req.params.accountId, String(req.params.friendId).split("@")[0]);
    noContent(res);
})

// Remove a friend, cancel a request or decline one.
express.delete("/friends/api/public/friends/:accountId/:friendId", async (req, res) => {
    if (!canActFor(req, req.params.accountId)) return forbidden(res);
    accounts.removeFriend(req.params.accountId, String(req.params.friendId).split("@")[0]);
    noContent(res);
})

/* Friends v2 (Season 7 and later builds) */

function summary(accountId) {
    const entries = accounts.friendEntries(accountId);
    const short = entry => ({ "accountId": entry.accountId, "mutual": 0, "favorite": entry.favorite, "created": entry.created });
    return {
        "friends": entries.filter(entry => entry.status === "ACCEPTED").map(entry => ({ ...short(entry), "groups": [], "alias": "", "note": "" })),
        "incoming": entries.filter(entry => entry.status === "PENDING" && entry.direction === "INBOUND").map(short),
        "outgoing": entries.filter(entry => entry.status === "PENDING" && entry.direction === "OUTBOUND").map(short),
        "suggested": [],
        "blocklist": [],
        "settings": { "acceptInvites": "public" },
        "limitsReached": { "incoming": false, "outgoing": false, "accepted": false }
    };
}

express.get("/friends/api/v1/:accountId/summary", async (req, res) => {
    res.json(summary(req.params.accountId));
})

express.get("/friends/api/v1/:accountId/friends", async (req, res) => {
    res.json(summary(req.params.accountId).friends);
})

express.get("/friends/api/v1/:accountId/incoming", async (req, res) => {
    res.json(summary(req.params.accountId).incoming);
})

express.get("/friends/api/v1/:accountId/outgoing", async (req, res) => {
    res.json(summary(req.params.accountId).outgoing);
})

express.post("/friends/api/v1/:accountId/friends/:friendId", async (req, res) => {
    if (!canActFor(req, req.params.accountId)) return forbidden(res);
    accounts.requestFriend(req.params.accountId, String(req.params.friendId).split("@")[0]);
    noContent(res);
})

express.delete("/friends/api/v1/:accountId/friends/:friendId", async (req, res) => {
    if (!canActFor(req, req.params.accountId)) return forbidden(res);
    accounts.removeFriend(req.params.accountId, String(req.params.friendId).split("@")[0]);
    noContent(res);
})

express.get("/friends/api/public/list/fortnite/*/recentPlayers", async (req, res) => {
    res.json([])
})

express.get("/friends/api/public/blocklist/*", async (req, res) => {
    res.json({
        "blockedUsers": []
    })
})

// For the Essence Launcher: "Join a friend" checks the host's server with this before starting the game.
express.get("/og/multiplayer/info", async (req, res) => {
    const online = accounts.onlineAccounts();
    res.json({
        "app": "Essence",
        "version": 1,
        "host": accounts.displayNameFor(accounts.idForName(accounts.configName())),
        "online": online.map(id => accounts.displayNameFor(id)),
        "onlineIds": online,
        "players": Object.keys(accounts.loadAccounts()).length,
        "autoFriend": accounts.autoFriendEnabled(),
        "yourAddress": accounts.cleanAddress(req.socket.remoteAddress),
        "serverAddress": accounts.serverAddressFor(req)
    });
})

module.exports = express;
