// Each player's own profiles (locker, loadouts, quests, V-Bucks) on this server.
//
// The player whose PC this is (the display name in Config\config.ini, set from the launcher's Name box) keeps
// LawinServer\profiles\<profile>.json, as before. Everyone else who signs in to this server (friends who join)
// gets LawinServer\profiles\players\<account>\<profile>.json, made the first time it's needed from the host's
// file without the host's own choices and progress (profile-template.js).
//
// mcp.js asks this module for "the athena profile" and gets the file of whoever made the request: bind() runs
// first on every profile request and remembers that request's account for everything it does.
// Files are loaded with require() like LawinServer always did (stw.js edits the host's files the same way), so
// every part of the server shares one copy of each profile in memory.

const fs = require("fs");
const path = require("path");
const { AsyncLocalStorage } = require("async_hooks");
const accounts = require("./accounts.js");
const { freshProfile } = require("./profile-template.js");

const ROOT = path.join(__dirname, "..", "profiles");
const PLAYERS = path.join(ROOT, "players");
const context = new AsyncLocalStorage();

function bind(req, res, next) {
    context.run({ account: accounts.normId(accounts.accountFromRequest(req)) }, next);
}

function hostAccount() {
    return accounts.normId(accounts.idForName(accounts.configName()));
}

function currentAccount() {
    return context.getStore()?.account || hostAccount();
}

function cleanProfileId(profileId) {
    const id = String(profileId ?? "").replace(/\.json$/i, "");
    if (!/^[A-Za-z0-9_]{1,64}$/.test(id)) throw new Error(`Unknown profile "${id}".`);
    return id;
}

// A folder name for an account: account ids are short, lower-case names (accounts.js idForName).
function folderFor(account) {
    return /^[a-z0-9_-][a-z0-9_.-]{0,39}$/.test(account) ? account : "og" + Buffer.from(account, "utf8").toString("hex").slice(0, 40);
}

function fileFor(profileId, account = currentAccount()) {
    const id = cleanProfileId(profileId);
    if (account === hostAccount()) return path.join(ROOT, `${id}.json`);
    return path.join(PLAYERS, folderFor(account), `${id}.json`);
}

function createFor(id, account, file) {
    // The host's file is the starting point; a profile the host doesn't have fails just like it always did.
    const source = JSON.parse(fs.readFileSync(path.join(ROOT, `${id}.json`), "utf8"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(freshProfile(id, source), null, 2));
    if (id === "athena") accounts.log(`${accounts.displayNameFor(account)} has their own locker and profile on this server now`);
}

function load(profileId) {
    const account = currentAccount();
    const file = fileFor(profileId, account);
    if (!fs.existsSync(file)) createFor(cleanProfileId(profileId), account, file);
    return require(file);
}

function save(profileId, profile) {
    fs.writeFileSync(fileFor(profileId), JSON.stringify(profile, null, 2));
}

// The host's profile files (the MCP profiles in LawinServer\profiles, not the server's other files kept there:
// stats-store.json, stw-rewards.json, stw-closed-access.json).
const profileCheck = new Map();
function profileFiles() {
    let names = [];
    try { names = fs.readdirSync(ROOT).filter(name => name.toLowerCase().endsWith(".json")); } catch { return []; }
    return names.filter(name => {
        if (!profileCheck.has(name)) {
            let isProfile = false;
            try {
                const fd = fs.openSync(path.join(ROOT, name), "r");
                const head = Buffer.alloc(600);
                const read = fs.readSync(fd, head, 0, head.length, 0);
                fs.closeSync(fd);
                isProfile = /"profileId"\s*:/.test(head.toString("utf8", 0, read));
            } catch {}
            profileCheck.set(name, isProfile);
        }
        return profileCheck.get(name);
    });
}

module.exports = { bind, load, save, fileFor, currentAccount, hostAccount, profileFiles };
