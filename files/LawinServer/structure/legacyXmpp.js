// Legacy XMPP bridge for Fortnite 1.x (Pre-season 1.7.2 to 1.11).
//
// Those builds use the old libjingle XMPP client: a plain TCP connection that upgrades to TLS with
// STARTTLS, and they cannot use LawinServer's WebSocket XMPP. Without XMPP there is no party, so
// Ready never starts matchmaking. This bridge listens on 127.0.0.1:7071, does the STARTTLS step
// itself, and passes every stanza through to LawinServer's XMPP (ws://127.0.0.1:80, protocol
// "xmpp"), translating between the classic <stream:stream> framing and the WebSocket framing
// (<open/>/<close/>, RFC 7395).
//
// The game only trusts the bridge certificate (Config/legacy-xmpp-tls/cert.pem) after the OG
// launcher swaps it into the game in place of an expired built-in root certificate.
//
// Stanzas are forwarded as the exact text the game sent (never re-serialised), because
// LawinServer's XML parser does not decode entities.

const net = require("net");
const tls = require("tls");
const fs = require("fs");
const path = require("path");
const WebSocket = require("ws");
const { StringDecoder } = require("string_decoder");

const PORT = Number(process.env.LEGACY_XMPP_PORT || 7071);
const UPSTREAM = process.env.LEGACY_XMPP_UPSTREAM || "ws://127.0.0.1:80";
const TLS_DIR = path.join(__dirname, "..", "Config", "legacy-xmpp-tls");
const MAX_BUFFER = 1024 * 1024;
const DEBUG = process.env.LEGACY_XMPP_DEBUG === "1";

// LawinServer only answers the bind/session requests when they use these exact ids.
const LAWIN_IDS = { bind: "_xmpp_bind1", session: "_xmpp_session1" };

function log(message) {
    console.log(`[Legacy XMPP] ${message}`);
}

function loadSecureContext() {
    try {
        const key = fs.readFileSync(path.join(TLS_DIR, "key.pem"));
        const cert = fs.readFileSync(path.join(TLS_DIR, "cert.pem"));
        // 1.x builds ship OpenSSL 1.0.2 and only speak TLS 1.0, which Node refuses by default.
        // This listener is loopback-only.
        return tls.createSecureContext({ key, cert, minVersion: "TLSv1", ciphers: "DEFAULT:@SECLEVEL=0" });
    } catch (error) {
        log(`TLS is not available (${error.message}); 1.x builds will not be able to log in.`);
        return null;
    }
}

// Splits the game's XML stream into events: stream open, stream close, and complete top-level
// stanzas (as raw text). Whitespace keep-alives between stanzas are ignored.
class StreamSplitter {
    constructor() {
        this.buffer = "";
        this.depth = 0;
        this.stanzaStart = -1;
    }

    push(text) {
        this.buffer += text;
        if (this.buffer.length > MAX_BUFFER) throw new Error("stanza too large");
        const events = [];
        let i = 0;
        let consumed = 0;

        while (i < this.buffer.length) {
            const lt = this.buffer.indexOf("<", i);
            if (lt < 0) break;
            const tagEnd = this.findTagEnd(lt);
            if (tagEnd < 0) break; // incomplete tag; wait for more data
            const tag = this.buffer.slice(lt, tagEnd + 1);
            i = tagEnd + 1;

            if (tag.startsWith("<?") || tag.startsWith("<!")) {
                if (this.depth === 0) consumed = i;
                continue;
            }
            if (/^<stream:stream\b/.test(tag)) {
                events.push({ type: "open", tag });
                consumed = i;
                continue;
            }
            if (/^<\/stream:stream\s*>/.test(tag)) {
                events.push({ type: "close" });
                consumed = i;
                continue;
            }

            const closing = tag.startsWith("</");
            const selfClosing = !closing && /\/\s*>$/.test(tag);
            if (this.depth === 0) this.stanzaStart = lt;
            if (closing) this.depth--;
            else if (!selfClosing) this.depth++;

            if (this.depth === 0) {
                events.push({ type: "stanza", text: this.buffer.slice(this.stanzaStart, i) });
                consumed = i;
                this.stanzaStart = -1;
            } else if (this.depth < 0) {
                throw new Error("unbalanced XML");
            }
        }

        // Keep only the unfinished part. A partly received stanza is kept whole and scanned again
        // from its start when more data arrives.
        const keepFrom = this.depth > 0 ? this.stanzaStart : consumed;
        this.buffer = this.buffer.slice(keepFrom);
        this.depth = 0;
        this.stanzaStart = -1;
        return events;
    }

    // Index of the '>' that ends the tag starting at `start`, skipping quoted attribute values.
    findTagEnd(start) {
        let quote = null;
        for (let j = start + 1; j < this.buffer.length; j++) {
            const c = this.buffer[j];
            if (quote) { if (c === quote) quote = null; }
            else if (c === '"' || c === "'") quote = c;
            else if (c === ">") return j;
        }
        return -1;
    }
}

function startLegacyXmpp() {
    const secureContext = loadSecureContext();

    const server = net.createServer(rawSocket => {
        let socket = rawSocket;
        let encrypted = false;
        let closed = false;
        const splitter = new StreamSplitter();
        let decoder = new StringDecoder("utf8");
        const pendingIds = { bind: null, session: null };
        const queue = [];
        let queuedBytes = 0;

        log("game connected");
        let loggedIn = false;
        const ws = new WebSocket(UPSTREAM, "xmpp");

        const close = reason => {
            if (closed) return;
            closed = true;
            if (reason) log(`connection closed (${reason})${loggedIn ? "" : " before the login finished"}`);
            try { socket.destroy(); } catch {}
            try { ws.terminate(); } catch {}
        };

        const toServer = text => {
            if (ws.readyState === WebSocket.OPEN) return ws.send(text);
            queuedBytes += Buffer.byteLength(text);
            if (queuedBytes > MAX_BUFFER) return close("upstream queue full");
            queue.push(text);
        };

        const toGame = text => {
            if (!closed && !socket.destroyed) socket.write(text);
        };

        let firstChunk = true;

        // implicit: the game started TLS straight away (no STARTTLS), so `pending` holds its hello.
        const startTls = (implicit = false, pending = null) => {
            if (!secureContext || encrypted) return close("unexpected starttls");
            socket.removeListener("data", onData);
            socket.pause();
            if (implicit) socket.unshift(pending);
            else toGame('<proceed xmlns="urn:ietf:params:xml:ns:xmpp-tls"/>');
            // Wrap immediately: the game sends its TLS hello right after <proceed/>.
            const secure = new tls.TLSSocket(rawSocket, { isServer: true, secureContext });
            socket = secure;
            decoder = new StringDecoder("utf8");
            secure.on("secure", () => { encrypted = true; log(`encrypted (${secure.getProtocol()})`); });
            secure.on("data", onData);
            secure.on("error", error => close(`TLS error: ${error.message}`));
            secure.on("close", () => close("game closed the TLS connection"));
        };

        const onStanza = text => {
            if (/^<starttls\b/.test(text)) return startTls();
            if (/^<auth\b/.test(text)) log(`login sent${encrypted ? "" : " WITHOUT encryption"}`);

            // Rewrite the bind/session request ids to the ones LawinServer expects, and remember the
            // game's ids so the replies can be mapped back.
            const idMatch = text.match(/^<iq\b[^>]*\bid=(["'])([^"']*)\1/);
            if (idMatch) {
                let kind = null;
                if (/<bind\b[^>]*urn:ietf:params:xml:ns:xmpp-bind/.test(text)) kind = "bind";
                else if (/<session\b[^>]*urn:ietf:params:xml:ns:xmpp-session/.test(text)) kind = "session";
                if (kind) {
                    pendingIds[kind] = idMatch[2];
                    text = text.replace(/^(<iq\b[^>]*\bid=)(["'])[^"']*\2/, `$1"${LAWIN_IDS[kind]}"`);
                }
            }
            toServer(text);
        };

        const onData = chunk => {
            if (firstChunk) {
                firstChunk = false;
                // 0x16 = TLS handshake record: the game wants encryption from the first byte.
                if (chunk[0] === 0x16) { log("game started TLS directly"); return startTls(true, chunk); }
            }
            let events;
            try { events = splitter.push(decoder.write(chunk)); }
            catch (error) { return close(error.message); }
            for (const event of events) {
                if (event.type === "open") toServer('<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" to="prod.ol.epicgames.com" version="1.0"/>');
                else if (event.type === "close") toServer('<close xmlns="urn:ietf:params:xml:ns:xmpp-framing"/>');
                else onStanza(event.text);
            }
        };

        socket.on("data", onData);
        socket.on("error", error => close(error.message));
        socket.on("close", () => close("game disconnected"));

        ws.on("open", () => {
            for (const message of queue) ws.send(message);
            queue.length = 0;
            queuedBytes = 0;
        });
        ws.on("error", error => close(`upstream error: ${error.message}`));
        ws.on("close", () => {
            if (!closed) toGame("</stream:stream>");
            close("upstream closed");
        });

        ws.on("message", data => {
            let text = data.toString().replace(/^<\?xml[^>]*\?>\s*/, "");

            if (/^<open\b/.test(text)) {
                // WebSocket framing -> classic stream header.
                text = "<?xml version='1.0'?>" + text
                    .replace(/^<open\b/, "<stream:stream")
                    .replace('xmlns="urn:ietf:params:xml:ns:xmpp-framing"', 'xmlns="jabber:client" xmlns:stream="http://etherx.jabber.org/streams"')
                    .replace(/\s*\/>\s*$/, ">");
                return toGame(text);
            }
            if (/^<close\b/.test(text)) return toGame("</stream:stream>");
            if (/^<success\b/.test(text)) { loggedIn = true; log("login accepted"); }
            if (/^<failure\b/.test(text)) log("login refused by the XMPP server");

            if (/^<stream:features\b/.test(text)) {
                // Offer STARTTLS only before the connection is encrypted (and only if we can do it).
                if (encrypted || !secureContext) text = text.replace(/<starttls\b[^>]*(?:\/>|>[\s\S]*?<\/starttls>)/g, "");
                // Compression is not supported by this bridge.
                text = text.replace(/<compression\b[^>]*(?:\/>|>[\s\S]*?<\/compression>)/g, "");
                // The WebSocket server declares the stream prefix on the element; harmless here.
            }

            // Map LawinServer's fixed bind/session ids back to the ids the game used.
            text = text.replace(/^(<iq\b[^>]*\bid=)(["'])(_xmpp_bind1|_xmpp_session1)\2/, (whole, before, quote, id) => {
                const kind = id === LAWIN_IDS.bind ? "bind" : "session";
                return pendingIds[kind] ? `${before}"${pendingIds[kind]}"` : whole;
            });

            toGame(text);
        });
    });

    server.on("error", error => log(`could not listen on 127.0.0.1:${PORT} (${error.code || error.message})`));
    server.listen(PORT, "127.0.0.1", () => log(`listening on 127.0.0.1:${PORT} for Fortnite 1.x chat and parties`));
    return server;
}

module.exports = { startLegacyXmpp, StreamSplitter };

// Joining a friend's server: the OG launcher runs this file on its own (node structure/legacyXmpp.js) with
// LEGACY_XMPP_UPSTREAM=ws://<host's address>:80, so this PC's game talks to the host's chat and parties.
if (require.main === module) {
    log(`joining a friend's server: chat and parties go to ${UPSTREAM}`);
    const server = startLegacyXmpp();
    server.on("error", () => process.exit(3));
}
