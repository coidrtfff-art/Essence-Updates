const Express = require("express");
const express = Express.Router();
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const functions = require("./functions.js");
const accounts = require("./accounts.js");

// Settings (key binds, sensitivity, graphics) are kept per player. LawinServer kept one ClientSettings file for
// everyone, so a friend who joined the host's server got the host's key binds, and their changes overwrote the
// host's. The host (the name in Config/config.ini) keeps the file it always had; every other player gets their own
// folder: ClientSettings/<account>/ClientSettings-<build>.Sav.
function settingsDir() {
    return process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "LawinServer", "ClientSettings") : path.join(__dirname, "..", "ClientSettings");
}

function settingsFile(accountId, memory) {
    const id = String(accountId || "").split("@")[0].replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64);
    const host = accounts.idForName(accounts.configName());
    const name = `ClientSettings-${memory.CL}.Sav`;
    if (!id || id.toLowerCase() === String(host).toLowerCase()) return path.join(settingsDir(), name);
    return path.join(settingsDir(), id, name);
}

express.use((req, res, next) => {
    // Get raw body in encoding latin1 for ClientSettings
    if (req.originalUrl.toLowerCase().startsWith("/fortnite/api/cloudstorage/user/") && req.method == "PUT") {
        req.rawBody = "";
        req.setEncoding("latin1");

        req.on("data", (chunk) => req.rawBody += chunk);
        req.on("end", () => next());
    }
    else return next();
})

// Fortnite 1.x (Pre-season 1.7.2 to 1.11) uses the old libjingle XMPP client: plain TCP + STARTTLS,
// no WebSockets. The ws:// address below is useless to it, so those builds are pointed at the
// legacy XMPP bridge (structure/legacyXmpp.js) on 127.0.0.1:7071 instead. Without XMPP there is no
// party and Ready never starts matchmaking.
const LEGACY_XMPP_PORT = Number(process.env.LEGACY_XMPP_PORT || 7071);

// 1.x builds: by version when the user agent has one ("Release-1.8.2-CL-..."), otherwise by
// changelist. Pre-season 1.7.2 identifies as "++Fortnite+Release-Cert-CL-3700114" (no version
// number), which GetVersionInfo reads as Season 2. 1.x changelists are all below 3,820,000
// (1.7.2 = 3700114, 1.8.2 = 3741772, 1.11 = 3807424); 2.x starts above it.
function usesLegacyXmpp(memory) {
    const changelist = Number(memory.CL);
    if (Number.isFinite(changelist) && changelist > 0) return changelist < 3820000;
    return memory.build > 0 && memory.build < 2;
}

function systemFileContent(name, memory) {
    let content = fs.readFileSync(path.join(__dirname, "..", "CloudStorage", name), "utf-8");

    if (name === "DefaultEngine.ini" && usesLegacyXmpp(memory)) {
        // bUseSSL=true makes 1.x upgrade the connection with STARTTLS. With it off the game refuses to
        // send its login over a plain connection ("XMPP log-in credentials not valid (6)").
        content = content
            .replace(/ServerAddr="ws:\/\/127\.0\.0\.1(?::\d+)?"/g, 'ServerAddr="127.0.0.1"')
            .replace(/^ServerPort=\d+/gm, `ServerPort=${LEGACY_XMPP_PORT}`)
            .replace(/^bUseSSL=false/gm, "bUseSSL=true");
    }

    // Fixes kicks ingame on higher versions
    if (name === "DefaultEngine.ini" && memory.season >= 23) {
        content += "\n[ConsoleVariables]\nnet.AllowEncryption=0\n";
    }

    // This hotfix on versions > 19.30 would cause player to be unable to go back to BR from STW
    if (name === "DefaultRuntimeOptions.ini" && 17.50 <= memory.build && memory.build <= 19.30) {
        content += "\nbLoadDirectlyIntoLobby=false\n";
    }

    return content;
}

express.get("/fortnite/api/cloudstorage/system", async (req, res) => {
    const memory = functions.GetVersionInfo(req);

    if (memory.build >= 9.40 && memory.build <= 10.40) {
        return res.status(404).end();
    }

    const dir = path.join(__dirname, "..", "CloudStorage")
    var CloudFiles = [];

    fs.readdirSync(dir).forEach(name => {
        if (name.toLowerCase().endsWith(".ini")) {
            // Same content the file route sends, so the hashes match what the game downloads.
            const ParsedFile = systemFileContent(name, memory);
            const ParsedStats = fs.statSync(path.join(dir, name));

            CloudFiles.push({
                "uniqueFilename": name,
                "filename": name,
                "hash": crypto.createHash('sha1').update(ParsedFile).digest('hex'),
                "hash256": crypto.createHash('sha256').update(ParsedFile).digest('hex'),
                "length": ParsedFile.length,
                "contentType": "application/octet-stream",
                "uploaded": ParsedStats.mtime,
                "storageType": "S3",
                "storageIds": {},
                "doNotCache": true
            })
        }
    });

    res.json(CloudFiles)
})

express.get("/fortnite/api/cloudstorage/system/:file", async (req, res) => {
    const memory = functions.GetVersionInfo(req);
    const file = path.join(__dirname, "..", "CloudStorage", req.params.file);

    if (fs.existsSync(file) && path.dirname(file) === path.join(__dirname, "..", "CloudStorage")) {
        const ParsedFile = systemFileContent(req.params.file, memory);
        return res.status(200).send(ParsedFile).end();
    } else {
        res.status(200);
        res.end();
    }
})

express.get("/fortnite/api/cloudstorage/user/*/:file", async (req, res) => {
    res.set("Content-Type", "application/octet-stream")

    if (req.params.file.toLowerCase() != "clientsettings.sav") {
        return res.status(404).json({
            "error": "file not found"
        });
    }

    const memory = functions.GetVersionInfo(req);
    const file = settingsFile(req.params[0], memory);

    if (fs.existsSync(file)) {
        const ParsedFile = fs.readFileSync(file);

        return res.status(200).send(ParsedFile).end();
    } else {
        res.status(200);
        res.end();
    }
})

express.get("/fortnite/api/cloudstorage/user/:accountId", async (req, res) => {
    res.set("Content-Type", "application/json")

    const memory = functions.GetVersionInfo(req);
    const file = settingsFile(req.params.accountId, memory);

    if (fs.existsSync(file)) {
        // The file's own bytes: hashing and measuring it as text (UTF-8) gave a wrong size and hash for every
        // settings file with bytes above 127, which all of them have.
        const ParsedFile = fs.readFileSync(file);
        const ParsedStats = fs.statSync(file);

        return res.json([{
            "uniqueFilename": "ClientSettings.Sav",
            "filename": "ClientSettings.Sav",
            "hash": crypto.createHash('sha1').update(ParsedFile).digest('hex'),
            "hash256": crypto.createHash('sha256').update(ParsedFile).digest('hex'),
            "length": ParsedFile.length,
            "contentType": "application/octet-stream",
            "uploaded": ParsedStats.mtime,
            "storageType": "S3",
            "storageIds": {},
            "accountId": req.params.accountId,
            "doNotCache": true
        }]);
    } else {
        return res.json([]);
    }
})

express.put("/fortnite/api/cloudstorage/user/*/:file", async (req, res) => {
    if (req.params.file.toLowerCase() != "clientsettings.sav") {
        return res.status(404).json({
            "error": "file not found"
        });
    }

    const memory = functions.GetVersionInfo(req);
    const file = settingsFile(req.params[0], memory);

    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, req.rawBody || "", 'latin1');
    } catch (err) {
        console.log(`[Settings] could not save settings for ${req.params[0]}: ${err.message}`);
    }
    res.status(204).end();
})

module.exports = express;
