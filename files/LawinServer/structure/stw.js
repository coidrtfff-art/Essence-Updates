// Save the World for the OG launcher (Fortnite 1.7.2).
//
//  1. A fresh start. LawinServer ships a maxed-out Save the World account (everything unlocked, level 10,
//     10,000,000 V-Bucks). The first time this version runs, the Save the World profiles are replaced with a
//     brand-new player's (level 1, one starter hero, starter pistol and rifle, the tutorial quest) and the
//     V-Bucks are set to 0. The old files are kept in profiles/backup-maxed-<date>/.
//     The recipe is Syndicate's (backend/src/Utils/syndicateStwDev.js, version 6): Pre-season keeps Save the
//     World in profile0, needs Token:campaignaccess there, and starts a new player on Quest:homebaseonboarding.
//  2. 100 V-Bucks for every finished mission. The match server writes Runtime/progression-queue/stw-mission-*.json
//     when a mission's match ends; each file pays out once (remembered in profiles/stw-rewards.json).
//  3. The tutorial session. 1.7.2 asks matchmaking for an EMPTY dedicated server (GAMEMODE_s FORTEMPTY) and then
//     reserves it through a beacon. The local match server (started in Save the World mode) is offered as that
//     server; its sessions get the 32-byte key the match server's beacon uses.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PROFILES = path.join(__dirname, "..", "profiles");
const TEMPLATE_PROFILE0 = path.join(__dirname, "..", "responses", "OGStw", "profile0.json");
const QUEUE_DIR = path.join(__dirname, "..", "Launcher", "GameServer", "Runtime", "progression-queue");
const REWARDS_FILE = path.join(PROFILES, "stw-rewards.json");

// Save the World is closed for now: Battle Royale only, like a free player in Pre-season (Save the World shows in the
// mode select but can't be entered). The access tokens are taken off the account and kept in
// profiles/stw-closed-access.json; set this to true to open it again and they are put back.
const SAVE_THE_WORLD_OPEN = false;
const ACCESS_TOKEN = /^Token:(campaignaccess|founderspack_\d+)$/i;
const CLOSED_ACCESS_FILE = path.join(PROFILES, "stw-closed-access.json");

const FRESH_VERSION = 1;          // bump to reset everyone to a fresh Save the World account again
const MISSION_REWARD = 100;       // V-Bucks per finished mission
const STW_PROFILES = ["campaign", "theater0", "outpost0", "metadata", "collection_book_people0",
    "collection_book_schematics0", "collections", "common_public"];
const KEEP = /^(HomebaseBannerColor|HomebaseBannerIcon):/i; // the account's banners
const STARTER_HERO = "HID_Commando_GrenadeGun_UC_T03";
const STARTER_WEAPONS = ["WID_Pistol_SemiAuto_C_Ore_T00", "WID_Assault_Auto_C_Ore_T00"];
const STARTER_AMMO = ["AmmoDataBulletsLight", "AmmoDataBulletsMedium", "AmmoDataShells", "AmmoDataBulletsHeavy", "AmmoDataEnergyCell"];
// The same 32 bytes the match server's beacon uses (Misc.cpp SyndicateWelcomeHook).
const BEACON_KEY = Buffer.from("SyndicateStwDevKey0123456789ABCD").toString("base64");

// ---- profile files ------------------------------------------------------------------------------------------
// mcp.js loads profiles with require() and writes back the same object, so edits go through require() too
// (otherwise the running server would keep serving its cached copy and overwrite ours).
function profilePath(id) { return path.join(PROFILES, `${id}.json`); }
function loadProfile(id) {
    try { return require(profilePath(id)); } catch { return null; }
}
function writeProfile(id, profile) {
    fs.writeFileSync(profilePath(id), JSON.stringify(profile, null, 2));
}
// Replace a cached profile's contents in place (keeps the object mcp.js already holds).
function replaceProfile(id, fresh) {
    const cached = loadProfile(id);
    if (cached) {
        for (const key of Object.keys(cached)) delete cached[key];
        Object.assign(cached, fresh);
        writeProfile(id, cached);
        return cached;
    }
    writeProfile(id, fresh);
    return fresh;
}

function stamp(fresh, old, id) {
    fresh.profileId = id;
    fresh.accountId = old?.accountId || "LawinServer";
    if (old?._id) fresh._id = old._id;
    fresh.created = old?.created || new Date().toISOString();
    fresh.updated = new Date().toISOString();
    fresh.wipeNumber = old?.wipeNumber || 1;
    fresh.version = old?.version || "no_version";
    // Revisions only move forward, so the game never thinks it has a newer copy.
    fresh.rvn = Math.max(Number(old?.rvn) || 0, Number(fresh.rvn) || 0) + 1;
    fresh.commandRevision = Math.max(Number(old?.commandRevision) || 0, Number(fresh.commandRevision) || 0) + 1;
    return fresh;
}

function emptyProfile(id) {
    return { created: "", updated: "", rvn: 0, wipeNumber: 1, accountId: "", profileId: id, version: "no_version",
        items: {}, stats: { attributes: { inventory_limit_bonus: 0 } }, commandRevision: 0 };
}

const tokenItem = templateId => ({ templateId, attributes: { max_level_bonus: 0, level: 1, item_seen: true, xp: 0, favorite: false }, quantity: 1 });

function freshProfile0(old) {
    const fresh = JSON.parse(fs.readFileSync(TEMPLATE_PROFILE0, "utf8"));
    const items = {};
    for (const [key, item] of Object.entries(old?.items || fresh.items || {}))
        if (KEEP.test(item?.templateId || "")) items[key] = item;
    // V-Bucks start at 0 (1.7.2 reads them from profile0).
    items["Currency:MtxPurchased"] = { templateId: "Currency:MtxPurchased", attributes: { platform: "Shared" }, quantity: 0 };
    items["og-stw-campaignaccess"] = tokenItem("Token:campaignaccess");
    items["og-stw-founderspack_1"] = tokenItem("Token:founderspack_1");
    // A new player's first quest: the tutorial mission, the satellite cinematic and naming the Homebase.
    items["og-stw-homebaseonboarding"] = { templateId: "Quest:homebaseonboarding", attributes: {
        quest_state: "Active", last_state_change_time: new Date().toISOString(), max_level_bonus: 0, level: -1, xp: 0,
        completion_hbonboarding_completezone: 0, completion_hbonboarding_watchsatellitecine: 0, completion_hbonboarding_namehomebase: 0,
        item_seen: false, sent_new_notification: false, favorite: false }, quantity: 1 };
    // The starting hero, as commander (without a hero the player's character was invisible in the zone).
    items["og-stw-starter-hero"] = { templateId: `Hero:${STARTER_HERO}`, attributes: {
        equipped_cosmetics: ["", "", "", "", "", "", "", ""], gender: 0, level: 1, item_seen: true,
        squad_slot_idx: 0, portrait: "", hero_name: "DefaultHeroName", max_level_bonus: 0,
        squad_id: "Squad_Combat_AdventureSquadOne", mode_loadouts: [], xp: 0, slotted_building_id: "",
        building_slot_used: -1, favorite: false }, quantity: 1 };
    for (const id of STARTER_WEAPONS)
        items[`og-stw-${id.toLowerCase()}`] = { templateId: `Schematic:${id.replace(/^WID_/, "SID_")}`, attributes: {
            level: 1, item_seen: true, xp: 0, max_level_bonus: 0, favorite: false, alterations: [], refundable: false }, quantity: 1 };
    fresh.items = items;
    Object.assign(fresh.stats.attributes, {
        level: 1, xp: 0, packs_granted: 0, node_costs: {}, gameplay_stats: [], default_hero_squad_id: "",
        collection_book: { pages: [], maxBookXpLevelAchieved: 0 },
        quest_manager: { dailyLoginInterval: "0001-01-01T00:00:00.000Z", dailyQuestRerolls: 1 },
        named_counters: { SubGameSelectCount_Campaign: { current_count: 0, last_incremented_time: "" },
            SubGameSelectCount_Athena: { current_count: 0, last_incremented_time: "" } },
        homebase: { townName: "", bannerIconId: "StandardBanner1", bannerColorId: "DefaultColor1", flagPattern: -1, flagColor: -1 },
        og_stw_fresh: FRESH_VERSION
    });
    // Use a banner the account owns (the template's default may not be one of them).
    const owned = new Set(Object.values(items).map(i => String(i.templateId).toLowerCase()));
    const home = fresh.stats.attributes.homebase;
    if (!owned.has(`homebasebannericon:${home.bannerIconId.toLowerCase()}`)) {
        const icon = Object.values(items).find(i => /^HomebaseBannerIcon:/i.test(i.templateId));
        if (icon) home.bannerIconId = icon.templateId.split(":")[1];
    }
    if (!owned.has(`homebasebannercolor:${home.bannerColorId.toLowerCase()}`)) {
        const color = Object.values(items).find(i => /^HomebaseBannerColor:/i.test(i.templateId));
        if (color) home.bannerColorId = color.templateId.split(":")[1];
    }
    return stamp(fresh, old, "profile0");
}

// A new player's backpack: edit tool, build pieces, ammo, the starter pistol and rifle. No materials (the
// tutorial has the player harvest them).
function freshTheater0(old) {
    const fresh = emptyProfile("theater0");
    const tool = { clipSizeScale: 0, loadedAmmo: 0, inventory_overflow_date: false, level: 0, alterationDefinitions: [],
        baseClipSize: 0, durability: 1, itemSource: "" };
    const items = {};
    for (const id of ["EditTool", "BuildingItemData_Wall", "BuildingItemData_Floor", "BuildingItemData_Stair_W", "BuildingItemData_RoofS"])
        items[`og-stw-${id.toLowerCase()}`] = { templateId: `Weapon:${id}`, attributes: { ...tool }, quantity: 1 };
    for (const id of STARTER_AMMO)
        items[`og-stw-${id.toLowerCase()}`] = { templateId: `Ammo:${id}`, attributes: { level: 0, durability: 1 }, quantity: 120 };
    for (const id of STARTER_WEAPONS)
        items[`og-stw-${id.toLowerCase()}`] = { templateId: `Weapon:${id}`, attributes: { ...tool, level: 1, loadedAmmo: 0 }, quantity: 1 };
    fresh.items = items;
    const slots = n => Array.from({ length: n }, () => ({ items: [] }));
    const primary = slots(9);
    STARTER_WEAPONS.forEach((id, i) => { primary[i + 1].items = [`og-stw-${id.toLowerCase()}`]; });
    fresh.stats.attributes = {
        player_loadout: { bPlayerIsNew: true, pinnedSchematicInstances: [], primaryQuickBarRecord: { slots: primary },
            secondaryQuickBarRecord: { slots: slots(7) }, zonesCompleted: 0 },
        theater_unique_id: "", past_lifetime_zones_completed: 0, last_event_instance_key: "", last_zones_completed: 0,
        inventory_limit_bonus: 100
    };
    return stamp(fresh, old, "theater0");
}

function backupFolder() {
    const day = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    return path.join(PROFILES, `backup-maxed-${day}`);
}

// Runs once at start-up, before any request.
function ensureFreshSaveTheWorld() {
    const old0 = loadProfile("profile0");
    if (Number(old0?.stats?.attributes?.og_stw_fresh) >= FRESH_VERSION) return false;

    const backup = backupFolder();
    fs.mkdirSync(backup, { recursive: true });
    for (const id of ["profile0", "common_core", ...STW_PROFILES]) {
        try { fs.copyFileSync(profilePath(id), path.join(backup, `${id}.json`)); } catch {}
    }

    replaceProfile("profile0", freshProfile0(old0));
    replaceProfile("theater0", freshTheater0(loadProfile("theater0")));
    for (const id of STW_PROFILES) {
        if (id === "theater0") continue;
        const old = loadProfile(id);
        const fresh = stamp(emptyProfile(id), old, id);
        if (id === "common_public") fresh.stats.attributes = { banner_color: "DefaultColor1", homebase_name: "", banner_icon: "StandardBanner1" };
        replaceProfile(id, fresh);
    }

    // V-Bucks are shared with Battle Royale: 0 there too.
    const core = loadProfile("common_core");
    if (core?.items) {
        for (const item of Object.values(core.items))
            if (/^Currency:Mtx/i.test(item?.templateId || "")) item.quantity = 0;
        core.rvn = (Number(core.rvn) || 0) + 1;
        core.commandRevision = (Number(core.commandRevision) || 0) + 1;
        writeProfile("common_core", core);
    }
    console.log(`[OG STW] Save the World reset to a new player's account, V-Bucks set to 0 (old files: ${path.basename(backup)}).`);
    return true;
}

// ---- mission rewards ----------------------------------------------------------------------------------------
function readRewards() {
    try { const r = JSON.parse(fs.readFileSync(REWARDS_FILE, "utf8")); if (r && typeof r.paid === "object") return r; } catch {}
    return { paid: {}, total: 0 };
}

function addVbucks(amount) {
    for (const id of ["profile0", "common_core"]) {
        const profile = loadProfile(id);
        if (!profile?.items) continue;
        let wallet = Object.values(profile.items).find(item => item?.templateId === "Currency:MtxPurchased");
        if (!wallet) {
            wallet = { templateId: "Currency:MtxPurchased", attributes: { platform: "Shared" }, quantity: 0 };
            profile.items["Currency:MtxPurchased"] = wallet;
        }
        wallet.quantity = (Number(wallet.quantity) || 0) + amount;
        profile.rvn = (Number(profile.rvn) || 0) + 1;
        profile.commandRevision = (Number(profile.commandRevision) || 0) + 1;
        writeProfile(id, profile);
    }
}

function payMissionRewards() {
    let files;
    try { files = fs.readdirSync(QUEUE_DIR).filter(name => /^stw-mission-.*\.json$/i.test(name)); } catch { return; }
    if (!files.length) return;
    const rewards = readRewards();
    let paid = 0;
    for (const name of files) {
        if (rewards.paid[name]) continue;
        let event;
        try { event = JSON.parse(fs.readFileSync(path.join(QUEUE_DIR, name), "utf8")); } catch { continue; }
        if (event?.kind !== "stw_mission") continue;
        rewards.paid[name] = { at: new Date().toISOString(), zone: event.zone || "" };
        paid += MISSION_REWARD;
    }
    if (!paid) return;
    addVbucks(paid);
    rewards.total = (Number(rewards.total) || 0) + paid;
    fs.writeFileSync(REWARDS_FILE, JSON.stringify(rewards, null, 1));
    console.log(`[OG STW] Mission finished: +${paid} V-Bucks.`);
}

// ---- tutorial session ---------------------------------------------------------------------------------------
const stwSessions = new Map(); // session id -> session

function emptyServerSession(body, serverAddress, serverPort) {
    const region = (body?.criteria || []).find(c => c?.key === "REGION_s")?.value || "NA";
    const session = {
        // Plain 32-character hex ids; a prefixed id made the client reject the session.
        id: crypto.randomUUID().replace(/-/g, ""),
        ownerId: crypto.randomUUID().replace(/-/g, ""),
        ownerName: "[DS]og-stw-local",
        serverName: "[DS]og-stw-local",
        serverAddress,
        serverPort,
        maxPublicPlayers: 4,
        openPublicPlayers: 4,
        maxPrivatePlayers: 0,
        openPrivatePlayers: 0,
        attributes: {
            REGION_s: region,
            GAMEMODE_s: "FORTEMPTY",
            ALLOWBROADCASTING_b: true,
            SUBREGION_s: region,
            DCID_s: "OG-STW-LOCAL",
            tenant_s: "Fortnite",
            MATCHMAKINGPOOL_s: "Any",
            STORMSHIELDDEFENSETYPE_i: 0,
            HOTFIXVERSION_i: 0,
            // No SESSIONKEY_s: with one, the beacon asks for an encryption token the host cannot answer.
            TENANT_s: "Fortnite",
            BEACONPORT_i: 15009,
            ADDRESS_s: serverAddress
        },
        publicPlayers: [],
        privatePlayers: [],
        totalPlayers: 0,
        allowJoinInProgress: false,
        shouldAdvertise: false,
        isDedicated: true,
        usesStats: false,
        allowInvites: false,
        usesPresence: false,
        allowJoinViaPresence: true,
        allowJoinViaPresenceFriendsOnly: false,
        buildUniqueId: String(body?.buildUniqueId || "0"),
        lastUpdated: new Date().toISOString(),
        started: false
    };
    stwSessions.set(session.id, session);
    if (stwSessions.size > 50) stwSessions.delete(stwSessions.keys().next().value);
    return session;
}

const wantsEmptyServer = body => (body?.criteria || []).some(c => c?.key === "GAMEMODE_s" && c?.value === "FORTEMPTY");

// Mission alert categories 1.7.2 does not have (Halloween came in a later update, Horde in 2018). The game
// refused to read the whole record when one was there ("Unable import enum EFortMissionAlertCategory").
const UNKNOWN_ALERT_CATEGORIES = ["Halloween", "Horde"];
function sanitizeProfile0() {
    const profile = loadProfile("profile0");
    const map = profile?.stats?.attributes?.mission_alert_redemption_record?.lastClaimTimesMap;
    if (!map) return;
    let changed = false;
    for (const key of UNKNOWN_ALERT_CATEGORIES) if (key in map) { delete map[key]; changed = true; }
    if (!changed) return;
    profile.rvn = (Number(profile.rvn) || 0) + 1;
    profile.commandRevision = (Number(profile.commandRevision) || 0) + 1;
    writeProfile("profile0", profile);
    console.log("[OG STW] Removed mission alert categories 1.7.2 does not know from profile0.");
}

// Takes Save the World's access tokens off profile0 and common_core (closed) or puts them back (open).
function setSaveTheWorldAccess(open) {
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(CLOSED_ACCESS_FILE, "utf8")) || {}; } catch {}
    let changed = false;
    for (const id of ["profile0", "common_core"]) {
        const profile = loadProfile(id);
        if (!profile?.items) continue;
        let touched = false;
        if (!open) {
            for (const [key, item] of Object.entries(profile.items)) {
                if (!ACCESS_TOKEN.test(item?.templateId || "")) continue;
                if (!saved[id]) saved[id] = {};
                saved[id][key] = item;
                delete profile.items[key];
                touched = true;
            }
        } else if (saved[id]) {
            for (const [key, item] of Object.entries(saved[id])) {
                if (!profile.items[key]) { profile.items[key] = item; touched = true; }
            }
            delete saved[id];
        }
        if (!touched) continue;
        profile.rvn = (Number(profile.rvn) || 0) + 1;
        profile.commandRevision = (Number(profile.commandRevision) || 0) + 1;
        writeProfile(id, profile);
        changed = true;
    }
    if (!changed) return;
    if (Object.keys(saved).length) fs.writeFileSync(CLOSED_ACCESS_FILE, JSON.stringify(saved, null, 1));
    else fs.rmSync(CLOSED_ACCESS_FILE, { force: true });
    console.log(open ? "[OG STW] Save the World is open again (access put back)." : "[OG STW] Save the World is closed for now (Battle Royale only).");
}

function start() {
    try { ensureFreshSaveTheWorld(); } catch (err) { console.log("[OG STW] Could not set up the fresh Save the World account:", err.message); }
    try { setSaveTheWorldAccess(SAVE_THE_WORLD_OPEN); } catch (err) { console.log("[OG STW] Could not change Save the World access:", err.message); }
    try { sanitizeProfile0(); } catch (err) { console.log("[OG STW] Could not tidy profile0:", err.message); }
    try { payMissionRewards(); } catch {}
    setInterval(() => { try { payMissionRewards(); } catch (err) { console.log("[OG STW] Reward check failed:", err.message); } }, 5000).unref();
}

module.exports = {
    start,
    ensureFreshSaveTheWorld,
    payMissionRewards,
    emptyServerSession,
    wantsEmptyServer,
    stwSession: id => stwSessions.get(id) || null,
    isOpen: () => SAVE_THE_WORLD_OPEN,
    BEACON_KEY,
    MISSION_REWARD
};
