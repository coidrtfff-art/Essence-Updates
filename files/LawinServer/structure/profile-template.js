// What a new player's profile looks like on this server: a copy of the host's profile file (so everyone has the
// same items the host's server gives out), without what belongs to the host: equipped items, styles and favorites,
// quest progress, play counters, gifts and recent choices. Used by profiles.js for players who join a server, and
// by the launcher's Make Share Copy so a copy you send someone starts fresh instead of with your profile.
// No requires on purpose: Make Share Copy loads this file on its own.

const LOCKER_DEFAULTS = {
    Character: [""],
    Backpack: [""],
    SkyDiveContrail: [""],
    LoadingScreen: [""],
    Pickaxe: ["AthenaPickaxe:DefaultPickaxe"],
    Glider: ["AthenaGlider:DefaultGlider"],
    Dance: ["AthenaDance:eid_dancemoves", "", "", "", "", ""],
    ItemWrap: ["", "", "", "", "", "", ""]
};

const ATHENA_DEFAULTS = {
    favorite_character: "",
    favorite_backpack: "",
    favorite_pickaxe: "AthenaPickaxe:DefaultPickaxe",
    favorite_glider: "AthenaGlider:DefaultGlider",
    favorite_skydivecontrail: "",
    favorite_loadingscreen: "",
    favorite_musicpack: "",
    favorite_victorypose: "",
    favorite_consumableemote: "",
    favorite_callingcard: "",
    favorite_hat: "",
    favorite_battlebus: "",
    favorite_mapmarker: "",
    favorite_vehicledeco: "",
    favorite_dance: ["", "", "", "", "", ""],
    favorite_itemwraps: ["", "", "", "", "", "", ""],
    favorite_spray: [],
    banner_icon: "StandardBanner1",
    banner_color: "DefaultColor1",
    xp: 0,
    past_seasons: [],
    daily_rewards: {},
    party_assist_quest: "",
    pinned_quest: "",
    purchased_bp_offers: [],
    quest_manager: { dailyLoginInterval: "0001-01-01T00:00:00.000Z", dailyQuestRerolls: 1 }
};

function resetLocker(item) {
    const slots = item.attributes?.locker_slots_data?.slots;
    if (!slots || typeof slots !== "object") return;
    for (const [name, slot] of Object.entries(slots)) {
        if (!slot || typeof slot !== "object" || !Array.isArray(slot.items)) continue;
        if (LOCKER_DEFAULTS[name]) slot.items = LOCKER_DEFAULTS[name].slice();
        if (Array.isArray(slot.activeVariants)) slot.activeVariants = slot.activeVariants.map(() => null);
    }
    item.attributes.banner_icon_template = "StandardBanner1";
    item.attributes.banner_color_template = "DefaultColor1";
    item.attributes.use_count = 0;
}

function resetQuest(item) {
    const a = item.attributes;
    for (const key of Object.keys(a)) if (key.startsWith("completion_")) a[key] = 0;
    if (a.quest_state && a.quest_state !== "Active") a.quest_state = "Active";
}

// profileId: "athena", "common_core", ...; source: the host's profile (parsed JSON). Returns a new object.
function freshProfile(profileId, source) {
    const profile = JSON.parse(JSON.stringify(source));
    const now = new Date().toISOString();
    profile.created = now;
    profile.updated = now;
    profile.rvn = 1;
    profile.commandRevision = 0;
    if (!profile.items || typeof profile.items !== "object") profile.items = {};
    if (!profile.stats || typeof profile.stats !== "object") profile.stats = {};
    if (!profile.stats.attributes || typeof profile.stats.attributes !== "object") profile.stats.attributes = {};
    const attrs = profile.stats.attributes;

    for (const [id, item] of Object.entries(profile.items)) {
        const template = String(item?.templateId || "");
        if (/^GiftBox:/i.test(template)) { delete profile.items[id]; continue; }
        if (!item.attributes || typeof item.attributes !== "object") continue;
        if (item.attributes.favorite === true) item.attributes.favorite = false;
        if (/^CosmeticLocker:/i.test(template)) resetLocker(item);
        else if (/^Quest:/i.test(template)) resetQuest(item);
    }

    if ("named_counters" in attrs) attrs.named_counters = {};
    if (profileId === "athena") {
        for (const [key, value] of Object.entries(ATHENA_DEFAULTS)) {
            if (key in attrs) attrs[key] = JSON.parse(JSON.stringify(value));
        }
    }
    if (profileId === "common_core") {
        delete attrs.gift_history;
        if (attrs.mtx_purchase_history && Array.isArray(attrs.mtx_purchase_history.purchases)) {
            // Lawin's sample purchases stay (the game expects some history); purchases made on this server go.
            attrs.mtx_purchase_history.purchases = attrs.mtx_purchase_history.purchases
                .filter(p => String(p?.purchaseDate || "").startsWith("9999-"));
        }
    }
    return profile;
}

module.exports = { freshProfile };
