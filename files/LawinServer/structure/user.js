const Express = require("express");
const express = Express.Router();
const fs = require("fs");
const path = require("path");
const iniparser = require("ini");
const configPath = path.join(__dirname, "..", "Config", "config.ini");
const config = iniparser.parse(fs.readFileSync(configPath).toString());
const accounts = require("./accounts.js");
// Every player has their own account (see accounts.js); the account comes from the request's token.
const accountOf = req => accounts.accountFromRequest(req);

function getCurrentConfig() {
    try {
        return iniparser.parse(fs.readFileSync(configPath).toString()).Config;
    } catch (err) {
        return config.Config;
    }
}

express.get("/account/api/public/account", async (req, res) => {
    var response = [];

    if (typeof req.query.accountId == "string") {
        var accountId = req.query.accountId;
        if (accountId.includes("@")) accountId = accountId.split("@")[0];

        response.push({
            "id": accountId,
            "displayName": accounts.displayNameFor(accountId),
            "externalAuths": {}
        })
    }

    if (Array.isArray(req.query.accountId)) {
        for (var x in req.query.accountId) {
            var accountId = req.query.accountId[x];
            if (accountId.includes("@")) accountId = accountId.split("@")[0];

            response.push({
                "id": accountId,
                "displayName": accounts.displayNameFor(accountId),
                "externalAuths": {}
            })
        }
    }

    res.json(response)
})

// Finding a player by name (Add Friend in the game's social panel).
function lookupResponse(res, name) {
    const found = accounts.findByDisplayName(name);
    if (!found) {
        res.set({ "X-Epic-Error-Name": "errors.com.epicgames.account.account_not_found", "X-Epic-Error-Code": 18007 });
        return res.status(404).json({
            "errorCode": "errors.com.epicgames.account.account_not_found",
            "errorMessage": `Sorry, we couldn't find an account for ${name}`,
            "messageVars": [name],
            "numericErrorCode": 18007,
            "originatingService": "com.epicgames.account.public",
            "intent": "prod"
        });
    }
    res.json({ "id": found.id, "displayName": found.displayName, "externalAuths": {} });
}

express.get("/account/api/public/account/displayName/:displayName", async (req, res) => {
    accounts.log(`${accounts.displayNameFor(accountOf(req))} looked up the player "${req.params.displayName}"`);
    lookupResponse(res, req.params.displayName);
})

express.get("/account/api/public/account/email/:email", async (req, res) => {
    lookupResponse(res, String(req.params.email).split("@")[0]);
})

express.get("/persona/api/public/account/lookup", async (req, res) => {
    lookupResponse(res, String(req.query.q || ""));
})

express.get("/account/api/public/account/:accountId", async (req, res) => {
    var accountId = String(req.params.accountId).split("@")[0];
    var displayName = accounts.displayNameFor(accountId);

    res.json({
        "id": accountId,
        "displayName": displayName,
        "name": "Lawin",
        "email": accountId + "@lawin.com",
        "failedLoginAttempts": 0,
        "lastLogin": new Date().toISOString(),
        "numberOfDisplayNameChanges": 0,
        "ageGroup": "UNKNOWN",
        "headless": false,
        "country": "US",
        "lastName": "Server",
        "preferredLanguage": "en",
        "canUpdateDisplayName": false,
        "tfaEnabled": false,
        "emailVerified": true,
        "minorVerified": false,
        "minorExpected": false,
        "minorStatus": "NOT_MINOR",
        "cabinedMode": false,
        "hasHashedEmail": false
    })
})

express.get("/sdk/v1/*", async (req, res) => {
    const sdk = require("./../responses/sdkv1.json");
    res.json(sdk)
})

express.post("/auth/v1/oauth/token", async (req, res) => {
    res.json({
        "access_token": "lawinstokenlol",
        "token_type": "bearer",
        "expires_in": 28800,
        "expires_at": "9999-12-31T23:59:59.999Z",
        "nonce": "lawinserver",
        "features": ["AntiCheat", "CommerceService", "Connect", "ContentService", "Ecom", "EpicConnect", "Inventories", "LockerService", "MagpieService", "Matchmaking Service", "PCBService", "QuestService", "Stats"],
        "deployment_id": "lawinsdeploymentidlol",
        "organization_id": "lawinsorganizationidlol",
        "organization_user_id": "lawinsorganisationuseridlol",
        "product_id": "prod-fn",
        "product_user_id": "lawinsproductuseridlol",
        "product_user_id_created": false,
        "id_token": "lawinsidtokenlol",
        "sandbox_id": "fn"
    })
})

express.get("/epic/id/v2/sdk/accounts", async (req, res) => {
    var Memory_CurrentAccountID = accountOf(req);
    res.json([{
        "accountId": Memory_CurrentAccountID,
        "displayName": accounts.displayNameFor(Memory_CurrentAccountID),
        "preferredLanguage": "en",
        "cabinedMode": false,
        "empty": false
    }])
})

express.post("/epic/oauth/v2/token", async (req, res) => {
    var Memory_CurrentAccountID = accountOf(req);
    res.json({
        "scope": "basic_profile friends_list openid presence",
        "token_type": "bearer",
        "access_token": "lawinstokenlol",
        "expires_in": 28800,
        "expires_at": "9999-12-31T23:59:59.999Z",
        "refresh_token": "lawinstokenlol",
        "refresh_expires_in": 86400,
        "refresh_expires_at": "9999-12-31T23:59:59.999Z",
        "account_id": Memory_CurrentAccountID,
        "client_id": "lawinsclientidlol",
        "application_id": "lawinsapplicationidlol",
        "selected_account_id": Memory_CurrentAccountID,
        "id_token": "lawinstokenlol"
    })
})

express.post("/epic/oauth/v2/tokenInfo", async (req, res) => {
    var Memory_CurrentAccountID = accountOf(req);
    res.json({
        "active": true,
        "scope": "basic_profile friends_list openid offline_access presence",
        "token_type": "bearer",
        "expires_in": 28800,
        "expires_at": "9999-12-31T23:59:59.999Z",
        "account_id": Memory_CurrentAccountID,
        "client_id": "lawinsclientidlol",
        "application_id": "lawinsapplicationidlol"
    })
})

express.get("/account/api/public/account/*/externalAuths", async (req, res) => {
    res.json([])
})

express.delete("/account/api/oauth/sessions/kill", async (req, res) => {
    res.status(204);
    res.end();
})

express.delete("/account/api/oauth/sessions/kill/*", async (req, res) => {
    res.status(204);
    res.end();
})

express.get("/account/api/oauth/verify", async (req, res) => {
    var Memory_CurrentAccountID = accountOf(req);
    res.json({
        "token": String(req.headers.authorization || "").replace(/^bearer\s+/i, "") || "lawinstokenlol",
        "session_id": "3c3662bcb661d6de679c636744c66b62",
        "token_type": "bearer",
        "client_id": "lawinsclientidlol",
        "internal_client": true,
        "client_service": "fortnite",
        "account_id": Memory_CurrentAccountID,
        "expires_in": 28800,
        "expires_at": "9999-12-02T01:12:01.100Z",
        "auth_method": "exchange_code",
        "display_name": accounts.displayNameFor(Memory_CurrentAccountID),
        "app": "fortnite",
        "in_app_id": Memory_CurrentAccountID,
        "device_id": "lawinsdeviceidlol"
    })
})

express.post("/account/api/oauth/token", async (req, res) => {
    // The launcher signs each player in with their own name (-AUTH_PASSWORD=og-<name>); older launchers
    // passed "unused", which signs in as the name in config.ini like before.
    const address = accounts.cleanAddress(req.socket.remoteAddress);
    const login = accounts.accountForLogin(req.body || {}, address);
    var Memory_CurrentAccountID = login.accountId;
    var token = login.client ? "lawinstokenlol" : accounts.tokenFor(Memory_CurrentAccountID);
    if (!login.client && req.body?.grant_type !== "refresh_token") {
        accounts.log(`${accounts.displayNameFor(Memory_CurrentAccountID)} signed in${accounts.isLoopback(address) ? "" : ` from ${address}`}`);
    }

    res.json({
        "access_token": token,
        "expires_in": 28800,
        "expires_at": "9999-12-02T01:12:01.100Z",
        "token_type": "bearer",
        "refresh_token": token,
        "refresh_expires": 86400,
        "refresh_expires_at": "9999-12-02T01:12:01.100Z",
        "account_id": Memory_CurrentAccountID,
        "client_id": "lawinsclientidlol",
        "internal_client": true,
        "client_service": "fortnite",
        "displayName": accounts.displayNameFor(Memory_CurrentAccountID),
        "app": "fortnite",
        "in_app_id": Memory_CurrentAccountID,
        "device_id": "lawinsdeviceidlol"
    })
})

express.post("/account/api/oauth/exchange", async (req, res) => {
    res.json({})
})

express.get("/account/api/epicdomains/ssodomains", async (req, res) => {
    res.json([
        "unrealengine.com",
        "unrealtournament.com",
        "fortnite.com",
        "epicgames.com"
    ])
})

express.post("/fortnite/api/game/v2/tryPlayOnPlatform/account/*", async (req, res) => {
    res.setHeader("Content-Type", "text/plain");
    res.send(true);
})

module.exports = express;
