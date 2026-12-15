const WebSocket = require("ws").Server;
const XMLBuilder = require("xmlbuilder");
const XMLParser = require("xml-parser");

const functions = require("./../structure/functions.js");
const matchmaker = require("./matchmaker.js");
const accounts = require("./accounts.js");

const port = 80;
const MUC_DOMAIN = "muc.prod.ol.epicgames.com";

const wss = new WebSocket({ port: port }, () => console.log("XMPP and Matchmaker started listening on port", port));
wss.on("error", (err) => {
    console.log("XMPP and Matchmaker \x1b[31mFAILED\x1b[0m to start hosting.");
})


global.Clients = [];
global.MUCs = {}; // party chat rooms: room address -> { members: [{ client, nick, roomJid }] }

// Friends join over Radmin VPN / ZeroTier: a dropped connection must not leave a ghost player behind
// (they could not sign in again), so idle connections are pinged and dropped when they stop answering.
const keepAlive = setInterval(() => {
    for (const ws of wss.clients) {
        if (ws.isAlive === false) { try { ws.terminate(); } catch {} continue; }
        ws.isAlive = false;
        try { ws.ping(); } catch {}
    }
}, 30000);
wss.on("close", () => clearInterval(keepAlive));

wss.on('connection', async (ws, req) => {
    ws.on('error', () => {});
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    if (ws.protocol.toLowerCase() != "xmpp") return matchmaker(ws, req);

    var accountId = "";
    var jid = "";
    var id = "";
    var ID = functions.MakeID();
    var Authenticated = false;
    var address = accounts.cleanAddress(req?.socket?.remoteAddress);

    ws.on('message', async (message) => {
        if (Buffer.isBuffer(message)) message = message.toString();
        const msg = XMLParser(message);
        if (!msg.root) return Error(ws);

        switch (msg.root.name) {
            case "open":
                ws.send(XMLBuilder.create("open")
                .attribute("xmlns", "urn:ietf:params:xml:ns:xmpp-framing")
                .attribute("from", "prod.ol.epicgames.com")
                .attribute("id", ID)
                .attribute("version", "1.0")
                .attribute("xml:lang", "en").toString())

                if (Authenticated == true) {
                    ws.send(XMLBuilder.create("stream:features").attribute("xmlns:stream", "http://etherx.jabber.org/streams")
                    .element("ver").attribute("xmlns", "urn:xmpp:features:rosterver").up()
                    .element("starttls").attribute("xmlns", "urn:ietf:params:xml:ns:xmpp-tls").up()
                    .element("bind").attribute("xmlns", "urn:ietf:params:xml:ns:xmpp-bind").up()
                    .element("compression").attribute("xmlns", "http://jabber.org/features/compress")
                    .element("method", "zlib").up().up()
                    .element("session").attribute("xmlns", "urn:ietf:params:xml:ns:xmpp-session").up().toString())
                } else {
                    ws.send(XMLBuilder.create("stream:features").attribute("xmlns:stream", "http://etherx.jabber.org/streams")
                    .element("mechanisms").attribute("xmlns", "urn:ietf:params:xml:ns:xmpp-sasl")
                    .element("mechanism", "PLAIN").up().up()
                    .element("ver").attribute("xmlns", "urn:xmpp:features:rosterver").up()
                    .element("starttls").attribute("xmlns", "urn:ietf:params:xml:ns:xmpp-tls").up()
                    .element("compression").attribute("xmlns", "http://jabber.org/features/compress")
                    .element("method", "zlib").up().up()
                    .element("auth").attribute("xmlns", "http://jabber.org/features/iq-auth").up().toString())
                }
            break;

            case "auth":
                if (!msg.root.content) return Error(ws);
                if (!functions.DecodeBase64(msg.root.content)) return Error(ws);
                if (!functions.DecodeBase64(msg.root.content).includes("\u0000")) return Error(ws);
                var decodedBase64 = functions.DecodeBase64(msg.root.content).split("\u0000");

                if (decodedBase64 && decodedBase64[1] && decodedBase64.length == 3) {
                    accountId = decodedBase64[1];

                    // Signed in again (the game restarted, or a VPN drop left the old connection behind):
                    // the new connection replaces the old one instead of being refused.
                    const previous = global.Clients.find(i => i.accountId.toLowerCase() == accountId.toLowerCase());
                    if (previous) {
                        console.log(`An xmpp client with the account id ${accountId} signed in again; closing its old connection.`);
                        RemoveClient(previous.client);
                        try { previous.client.close(); } catch {}
                    }

                    Authenticated = true;

                    console.log(`An xmpp client with the account id ${accountId} has logged in.`);
                    if (!accounts.isLoopback(address)) accounts.log(`${accounts.displayNameFor(accountId)} connected to chat and parties from ${address}`);

                    ws.send(XMLBuilder.create("success").attribute("xmlns", "urn:ietf:params:xml:ns:xmpp-sasl").toString());
                } else {
                    return Error(ws);
                }
            break;

            case "iq":
                switch (msg.root.attributes.id) {
                    case "_xmpp_bind1":
                        if (!msg.root.children.find(i => i.name == "bind")) return;
                        if (!msg.root.children.find(i => i.name == "bind").children.find(i => i.name == "resource")) return;
                        var resource = msg.root.children.find(i => i.name == "bind").children.find(i => i.name == "resource").content;
                        jid = `${accountId}@prod.ol.epicgames.com/${resource}`;
                        id = `${accountId}@prod.ol.epicgames.com`;

                        ws.send(XMLBuilder.create("iq")
                        .attribute("to", jid)
                        .attribute("id", "_xmpp_bind1")
                        .attribute("xmlns", "jabber:client")
                        .attribute("type", "result")
                        .element("bind")
                        .attribute("xmlns", "urn:ietf:params:xml:ns:xmpp-bind")
                        .element("jid", jid).up().up().toString())
                    break;

                    case "_xmpp_session1":
                        if (!global.Clients.find(i => i.client == ws)) return Error(ws);
                        var xml = XMLBuilder.create("iq")
                        .attribute("to", jid)
                        .attribute("from", "prod.ol.epicgames.com")
                        .attribute("id", "_xmpp_session1")
                        .attribute("xmlns", "jabber:client")
                        .attribute("type", "result");

                        ws.send(xml.toString());
                        getPresenceFromAll(ws);
                    break;

                    default:
                        if (!global.Clients.find(i => i.client == ws)) return Error(ws);
                        var xml = XMLBuilder.create("iq")
                        .attribute("to", jid)
                        .attribute("from", "prod.ol.epicgames.com")
                        .attribute("id", msg.root.attributes.id)
                        .attribute("xmlns", "jabber:client")
                        .attribute("type", "result");

                        ws.send(xml.toString());
                }
            break;

            case "message":
                var sender = global.Clients.find(i => i.client == ws);
                if (!sender) return Error(ws);
                if (!msg.root.children.find(i => i.name == "body")) return;
                var body = decodeXml(msg.root.children.find(i => i.name == "body").content);
                var to = msg.root.attributes.to;
                var type = msg.root.attributes.type;

                // Party chat room.
                if (to && isRoom(to)) {
                    if (type == "groupchat") roomMessage(sender, to, body, msg.root.attributes.id);
                    return;
                }

                // A message for another player: party invites, join requests, party data and whispers.
                // (LawinServer only delivered invites; everything else came back to the sender, so two
                // players could never be in one party.)
                var receiver = to ? findClient(to) : null;
                if (receiver && receiver != sender) {
                    var forwarded = XMLBuilder.create("message")
                    .attribute("from", sender.jid)
                    .attribute("to", receiver.jid)
                    .attribute("xmlns", "jabber:client");
                    if (msg.root.attributes.id) forwarded = forwarded.attribute("id", msg.root.attributes.id);
                    if (type) forwarded = forwarded.attribute("type", type);
                    receiver.client.send(forwarded.element("body", body).up().toString());
                    logParty(sender, receiver, body);
                    return;
                }

                // To yourself, or to a player who is not online: same as before (party data comes back).
                if (type == "chat") return;
                if (ifJSON(body)) {
                    var object = JSON.parse(body);

                    if (object && typeof object.type == "string") {
                        if (object.type.toLowerCase() == "com.epicgames.party.invitation") return;

                        ws.send(XMLBuilder.create("message")
                        .attribute("from", jid)
                        .attribute("id", msg.root.attributes.id)
                        .attribute("to", jid)
                        .attribute("xmlns", "jabber:client")
                        .element("body", body).up().toString());
                    }
                }
            break;

            case "presence":
                var self = global.Clients.find(i => i.client == ws);
                if (!self) return Error(ws);
                var presenceTo = msg.root.attributes.to;

                // Joining or leaving a party chat room.
                if (presenceTo && isRoom(presenceTo)) {
                    if (msg.root.attributes.type == "unavailable") leaveRoom(self, presenceTo);
                    else joinRoom(self, presenceTo);
                    return;
                }

                if (!msg.root.children.find(i => i.name == "status")) return;
                var body = decodeXml(msg.root.children.find(i => i.name == "status").content);
                if (!ifJSON(body)) return;
                var away = false;
                if (msg.root.children.find(i => i.name == "show")) away = true;

                // Presence sent to one player only.
                if (presenceTo && findClient(presenceTo)) {
                    var target = findClient(presenceTo);
                    var directed = XMLBuilder.create("presence")
                    .attribute("to", target.jid)
                    .attribute("xmlns", "jabber:client")
                    .attribute("from", self.jid)
                    .attribute("type", "available");
                    if (away) directed = directed.element("show", "away").up();
                    target.client.send(directed.element("status", body).up().toString());
                    return;
                }

                updatePresenceForAll(ws, body, away, false)
            break;
        }

        if (!global.Clients.find(i => i.client == ws)) {
            if (accountId && jid && ID && id && Authenticated == true) {
                global.Clients.push({ "client": ws, "accountId": accountId, "jid": jid, "id": id, "address": address, "lastPresenceUpdate": { "away": false, "status": "{}" } });
            }
        }
    })

    ws.on('close', () => RemoveClient(ws))
})

function RemoveClient(ws) {
    if (global.Clients.find(i => i.client == ws)) {
        var client = global.Clients.find(i => i.client == ws);
        leaveAllRooms(client);
        updatePresenceForAll(ws, "{}", false, true);

        console.log(`An xmpp client with the account id ${client.accountId} has logged out.`);
        if (!accounts.isLoopback(client.address)) accounts.log(`${accounts.displayNameFor(client.accountId)} left chat and parties`);

        global.Clients.splice(global.Clients.findIndex(i => i.client == ws), 1);
    }
}

function Error(ws) {
    ws.send(XMLBuilder.create("close").attribute("xmlns", "urn:ietf:params:xml:ns:xmpp-framing").toString());
    ws.close();
}

function updatePresenceForAll(ws, body, away, offline) {
    if (global.Clients.find(i => i.client == ws)) {
        var SenderData = global.Clients.find(i => i.client == ws);
        var SenderIndex = global.Clients.findIndex(i => i.client == ws);
        global.Clients[SenderIndex].lastPresenceUpdate.away = away;
        global.Clients[SenderIndex].lastPresenceUpdate.status = body;

        global.Clients.forEach(ClientData => {
            var xml = XMLBuilder.create("presence")
            .attribute("to", ClientData.jid)
            .attribute("xmlns", "jabber:client")
            .attribute("from", SenderData.jid)

            if (offline == true) xml = xml.attribute("type", "unavailable");
            else xml = xml.attribute("type", "available")

            if (away == true) xml = xml.element("show", "away").up().element("status", body).up();
            else xml = xml.element("status", body).up();

            ClientData.client.send(xml.toString())
        })
    } else {
        return Error(ws);
    }
}

function getPresenceFromAll(ws) {
    if (global.Clients.find(i => i.client == ws)) {
        var SenderData = global.Clients.find(i => i.client == ws);

        global.Clients.forEach(ClientData => {
            var xml = XMLBuilder.create("presence")
            .attribute("to", SenderData.jid)
            .attribute("xmlns", "jabber:client")
            .attribute("from", ClientData.jid)

            if (ClientData.lastPresenceUpdate.away == true) xml = xml.attribute("type", "available").element("show", "away").up().element("status", ClientData.lastPresenceUpdate.status).up();
            else xml = xml.attribute("type", "available").element("status", ClientData.lastPresenceUpdate.status).up();

            SenderData.client.send(xml.toString())
        })
    } else {
        return Error(ws);
    }
}

// The player a message or presence is addressed to: the exact connection (user@domain/resource) or,
// for a bare address (user@domain), that player's connection. Addresses ignore case.
function findClient(to) {
    var target = String(to || "").toLowerCase();
    var bare = target.split("/")[0];
    if (!bare.includes("@")) bare += "@prod.ol.epicgames.com";
    return global.Clients.find(i => i.jid.toLowerCase() == target) || global.Clients.find(i => i.id.toLowerCase() == bare);
}

/* Party chat rooms (XMPP multi-user chat): Party-<id>@muc.prod.ol.epicgames.com/<nick> */

function isRoom(address) {
    return String(address || "").toLowerCase().split("/")[0].endsWith("@" + MUC_DOMAIN);
}

function roomName(address) {
    return String(address || "").split("/")[0].toLowerCase();
}

function roomPresence(member, to, offline, self) {
    var xml = XMLBuilder.create("presence")
    .attribute("to", to.jid)
    .attribute("from", member.roomJid)
    .attribute("xmlns", "jabber:client");
    if (offline) xml = xml.attribute("type", "unavailable");
    var x = xml.element("x").attribute("xmlns", "http://jabber.org/protocol/muc#user");
    x.element("item").attribute("nick", member.nick).attribute("jid", member.client.jid).attribute("role", offline ? "none" : "participant").attribute("affiliation", "none");
    if (self) x.element("status").attribute("code", "110");
    return xml.toString();
}

function joinRoom(client, address) {
    var name = roomName(address);
    var nick = String(address).split("/")[1] || client.accountId;
    var room = global.MUCs[name] || (global.MUCs[name] = { members: [] });
    var existing = room.members.find(m => m.client == client);
    if (existing) room.members.splice(room.members.indexOf(existing), 1);
    var member = { client, nick, roomJid: `${String(address).split("/")[0]}/${nick}` };

    // The newcomer sees who is already in the room, then everyone (newcomer included) sees them arrive.
    for (var other of room.members) client.client.send(roomPresence(other, client, false, false));
    room.members.push(member);
    for (var other of room.members) other.client.client.send(roomPresence(member, other.client, false, other == member));
}

function leaveRoom(client, address) {
    var name = roomName(address);
    var room = global.MUCs[name];
    if (!room) return;
    var member = room.members.find(m => m.client == client);
    if (!member) return;
    for (var other of room.members) {
        try { other.client.client.send(roomPresence(member, other.client, true, other == member)); } catch {}
    }
    room.members.splice(room.members.indexOf(member), 1);
    if (!room.members.length) delete global.MUCs[name];
}

function leaveAllRooms(client) {
    for (var name of Object.keys(global.MUCs)) {
        if (global.MUCs[name].members.find(m => m.client == client)) leaveRoom(client, name);
    }
}

function roomMessage(sender, address, body, messageId) {
    var room = global.MUCs[roomName(address)];
    if (!room) return;
    var member = room.members.find(m => m.client == sender);
    if (!member) return;
    for (var other of room.members) {
        var xml = XMLBuilder.create("message")
        .attribute("to", other.client.jid)
        .attribute("from", member.roomJid)
        .attribute("xmlns", "jabber:client")
        .attribute("type", "groupchat");
        if (messageId) xml = xml.attribute("id", messageId);
        other.client.client.send(xml.element("body", body).up().toString());
    }
}

/* Activity log: party invites and joins between players, so a problem can be traced. */

const PARTY_EVENTS = {
    "com.epicgames.party.invitation": (a, b) => `${a} invited ${b} to their party`,
    "com.epicgames.party.joinrequest": (a, b) => `${a} asked to join ${b}'s party`,
    "com.epicgames.party.joinacknowledged": (a, b) => `${a} let ${b} into their party`,
    "com.epicgames.party.joinrejected": (a, b) => `${a} turned down ${b}'s request to join (party full or not joinable)`,
    "com.epicgames.party.memberexited": (a, b) => `${a} left the party with ${b}`
};
var lastPartyLog = "";
function logParty(sender, receiver, body) {
    if (!ifJSON(body)) return;
    var type = String(JSON.parse(body)?.type || "").toLowerCase();
    var describe = PARTY_EVENTS[type];
    if (!describe) return;
    var line = describe(accounts.displayNameFor(sender.accountId), accounts.displayNameFor(receiver.accountId));
    if (line == lastPartyLog) return;
    lastPartyLog = line;
    accounts.log(line);
}

// LawinServer's XML parser leaves entities (&quot; &amp; ...) as they are; the builder escapes again on the
// way out, so decode first or the text would be escaped twice.
function decodeXml(text) {
    return String(text || "").replace(/&(#x[0-9a-f]+|#\d+|quot|apos|lt|gt|amp);/gi, (whole, entity) => {
        var e = entity.toLowerCase();
        if (e == "quot") return "\"";
        if (e == "apos") return "'";
        if (e == "lt") return "<";
        if (e == "gt") return ">";
        if (e == "amp") return "&";
        var code = e.startsWith("#x") ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    });
}

function ifJSON(str) {
    try {
        JSON.parse(str)
    } catch (err) {
        return false;
    }
    return true;
}
