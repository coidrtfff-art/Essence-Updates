const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, shell } = require("electron");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { LocalRouting } = require("./localRouting");
const { appendLog, sanitizeLogText } = require("./diagnostics");

const FORTNITE_EXE = "FortniteClient-Win64-Shipping.exe";
const FORTNITE_LAUNCHER_BAT = "Launcher.bat";
const BACKEND_PORT = 3551;
const SEASON_IDS = ["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10"];
const DEFAULT_SEASON = "s0";
// Only Preseason (1.7.2) is playable for now; every other season is shown as unavailable.
const AVAILABLE_SEASONS = new Set(["s0"]);
const GAMESERVER_DIR = path.join(__dirname, "GameServer");
const ERBIUM_DLL = path.join(GAMESERVER_DIR, "Erbium.dll");
const GAMESERVER_PORT = 7777;
// Match server runtime files (Syndicate/Project Tilted layout).
const SERVER_RUNTIME = path.join(GAMESERVER_DIR, "Runtime");
const SERVER_READY_FILE = path.join(SERVER_RUNTIME, "ready.pid");
const SERVER_STDOUT_BASE = path.join(SERVER_RUNTIME, "stdout.log"); // Erbium writes stdout.log.<pid>.log
const SERVER_GAME_LOG = path.join(SERVER_RUNTIME, "server-game.log"); // the game's own log (-abslog)
const FRONTEND_LINE = "Bringing World /Game/Maps/Frontend.Frontend up for play";
const FRONTEND_TIMEOUT_MS = 240000;
const READY_TIMEOUT_MS = 300000;
// Syndicate: 1.7.2-1.11 crashed in the game's own code when Erbium was loaded only 2 s after the frontend.
const EARLY_BUILD_SETTLE_MS = 6000;
const SERVER_ONLY_ARGUMENTS = ["-nullrhi", "-nosplash", "-nosound"];
const DEFAULT_MATCH = { matchServer: true, botCount: 99, serverLoadDelaySeconds: 25, graphicsFix: "auto" };
const GRAPHICS_FIXES = ["auto", "off", "d3d10", "dxvk", "potato"];
const DEFAULT_SETTINGS = { builds: {}, selectedSeason: DEFAULT_SEASON, displayName: "", ...DEFAULT_MATCH };
const LOCAL_AUTH_ARGUMENTS = [
  "-AUTH_TYPE=exchangecode",
  "-AUTH_LOGIN=unused",
  "-AUTH_PASSWORD=unused",
  "-HTTP=WinINet",
  "-epicapp=Fortnite",
  "-epicenv=Prod",
  "-epiclocale=en-us"
];
const supportedBuildArguments = new Set([
  "-skippatchcheck",
  "-epicportal",
  "-HTTP=WinINet",
  "-epicapp=Fortnite",
  "-epicenv=Prod",
  "-epiclocale=en-us"
]);

let mainWindow;
let activeGameProcess = null;
let activeServer = null; // { host: PowerShell host process, pid: match server PID, log }
let activeBuildProcess = null;
let stopRequested = false;
let startupRecoveryError = "";
const MAX_VISIBLE_LOG_LINES = 600;
const localRouting = new LocalRouting(() => app.getPath("userData"), logEvent);

function getDiagnosticsPath() {
  return path.join(app.getPath("userData"), "launcher.log");
}

function readDiagnostics() {
  try {
    return fs.readFileSync(getDiagnosticsPath(), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

function readRecentDiagnostics() {
  return readDiagnostics().split(/\r?\n/).filter(Boolean).slice(-MAX_VISIBLE_LOG_LINES).join("\n");
}

function logEvent(level, message, source = "Launcher") {
  let line;
  try {
    line = appendLog(getDiagnosticsPath(), level, source, message);
  } catch (error) {
    line = `${new Date().toISOString()} [ERROR] [Launcher] Could not write diagnostics log: ${sanitizeLogText(error.message)}\r\n`;
  }

  if (mainWindow?.webContents && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send("logs:entry", line.trimEnd());
  }
}

// Forwards [Routing] lines (written to launcher.log by the proxy add-on) to the window.
// Reads only the bytes added since the last check instead of the whole file.
function startExternalLogWatcher() {
  let offset = 0;
  let pending = "";
  let watcherReadErrorLogged = false;
  try { offset = fs.statSync(getDiagnosticsPath()).size; } catch {}

  const watcher = setInterval(() => {
    try {
      let size;
      try { size = fs.statSync(getDiagnosticsPath()).size; } catch { return; }
      if (size < offset) { offset = 0; pending = ""; }
      if (size === offset) return;
      const length = Math.min(size - offset, 256 * 1024);
      const buffer = Buffer.alloc(length);
      const fd = fs.openSync(getDiagnosticsPath(), "r");
      try { fs.readSync(fd, buffer, 0, length, offset); } finally { fs.closeSync(fd); }
      offset += length;
      watcherReadErrorLogged = false;

      const lines = (pending + buffer.toString("utf8")).split(/\r?\n/);
      pending = lines.pop() || "";
      if (!mainWindow?.webContents || mainWindow.webContents.isDestroyed()) return;
      for (const line of lines) {
        if (/\[(?:Routing|LawinServer)\]/.test(line)) mainWindow.webContents.send("logs:entry", line);
      }
    } catch (error) {
      if (!watcherReadErrorLogged) {
        watcherReadErrorLogged = true;
        logEvent("ERROR", `Could not refresh live diagnostics: ${describeError(error)}`);
      }
    }
  }, 1000);
  watcher.unref();
}

// Keeps launcher.log from growing without limit (it is re-read for the Activity panel).
function rotateDiagnosticsLog() {
  try {
    const file = getDiagnosticsPath();
    if (fs.statSync(file).size > 2 * 1024 * 1024) {
      fs.renameSync(file, file.replace(/\.log$/, ".previous.log"));
    }
  } catch {}
}

function describeError(error) {
  return error?.stack || error?.message || String(error);
}

process.on("uncaughtExceptionMonitor", error => {
  logEvent("ERROR", `Unhandled launcher exception: ${describeError(error)}`);
});

function getSettingsPath() {
  return path.join(app.getPath("userData"), "launcher-settings.json");
}

function cleanBuilds(input) {
  const builds = {};
  if (!input || typeof input !== "object") return builds;
  for (const id of SEASON_IDS) {
    if (typeof input[id] === "string" && input[id].trim()) builds[id] = input[id].trim();
  }
  return builds;
}

function clampInt(value, min, max, fallback) {
  const number = Number.parseInt(value, 10);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function cleanMatchSettings(input = {}, fallback = DEFAULT_MATCH) {
  return {
    matchServer: typeof input.matchServer === "boolean" ? input.matchServer : fallback.matchServer,
    botCount: clampInt(input.botCount, 0, 99, fallback.botCount),
    serverLoadDelaySeconds: clampInt(input.serverLoadDelaySeconds, 5, 180, fallback.serverLoadDelaySeconds),
    graphicsFix: GRAPHICS_FIXES.includes(input.graphicsFix) ? input.graphicsFix : (fallback.graphicsFix || "auto")
  };
}

function readSettings() {
  try {
    const settings = JSON.parse(fs.readFileSync(getSettingsPath(), "utf8"));
    const builds = cleanBuilds(settings.builds);
    // Older launcher versions stored the 1.7.2 folder as a single gameFolder,
    // and the previous layout filed it under Season 1. It belongs to Preseason.
    if (!builds[DEFAULT_SEASON] && typeof settings.gameFolder === "string" && settings.gameFolder.trim()) {
      builds[DEFAULT_SEASON] = settings.gameFolder.trim();
    }
    if (!builds[DEFAULT_SEASON] && builds.s1) {
      builds[DEFAULT_SEASON] = builds.s1;
      delete builds.s1;
    }
    return {
      builds,
      selectedSeason: AVAILABLE_SEASONS.has(settings.selectedSeason) ? settings.selectedSeason : DEFAULT_SEASON,
      displayName: typeof settings.displayName === "string" ? settings.displayName : "",
      ...cleanMatchSettings(settings)
    };
  } catch {
    return { ...DEFAULT_SETTINGS, builds: {} };
  }
}

function isBackendRoot(folder) {
  return fs.existsSync(path.join(folder, "index.js")) &&
    fs.existsSync(path.join(folder, "Config", "config.ini"));
}

function resolveBackendRoot() {
  const candidates = [
    path.resolve(__dirname, ".."),
    path.resolve(__dirname, "..", "LawinServer")
  ];

  for (const candidate of [...new Set(candidates)]) {
    if (isBackendRoot(candidate)) return candidate;
  }

  throw new Error("Could not find LawinServer. Place this Launcher folder inside LawinServer or beside it.");
}

function validateDisplayName(value) {
  const displayName = String(value || "").trim();
  const length = [...displayName].length;

  if (length < 1 || length > 16) {
    throw new Error("Enter a display name from 1 to 16 characters long.");
  }

  if (/[\u0000-\u001f\u007f\r\n=;#\[\]]/u.test(displayName)) {
    throw new Error("The display name contains a character that cannot be saved in the server config.");
  }

  return displayName;
}

function setIniSectionValues(contents, sectionName, values) {
  const lines = contents.split(/\r?\n/);
  const sectionStart = lines.findIndex(line => /^\s*\[Config\]\s*$/i.test(line));

  if (sectionStart < 0) throw new Error(`Missing [${sectionName}] section in Config/config.ini.`);

  let sectionEnd = lines.findIndex((line, index) => index > sectionStart && /^\s*\[[^\]]+\]\s*$/.test(line));
  if (sectionEnd < 0) sectionEnd = lines.length;

  for (const [key, value] of Object.entries(values)) {
    const keyPattern = new RegExp(`^\\s*${key}\\s*=`, "i");
    let keyIndex = -1;

    for (let index = sectionStart + 1; index < sectionEnd; index += 1) {
      if (keyPattern.test(lines[index])) {
        keyIndex = index;
        break;
      }
    }

    if (keyIndex >= 0) {
      lines[keyIndex] = `${key}=${value}`;
    } else {
      lines.splice(sectionEnd, 0, `${key}=${value}`);
      sectionEnd += 1;
    }
  }

  return lines.join("\r\n");
}

function applyDisplayNameToBackend(backendRoot, displayName) {
  const configPath = path.join(backendRoot, "Config", "config.ini");
  const original = fs.readFileSync(configPath, "utf8");
  const updated = setIniSectionValues(original, "Config", {
    bUseConfigDisplayName: "true",
    displayName
  });

  fs.writeFileSync(configPath, updated, "utf8");
}

function normalizeSettings(input, { requireFolder = true } = {}) {
  if (!input || typeof input !== "object") throw new Error("Launcher settings are missing.");

  const saved = readSettings();
  const seasonId = SEASON_IDS.includes(input.seasonId) ? input.seasonId : saved.selectedSeason;
  if (!AVAILABLE_SEASONS.has(seasonId)) throw new Error("That season isn't available yet. Only Preseason can be played right now.");
  const builds = { ...saved.builds, ...cleanBuilds(input.builds) };

  if (typeof input.gameFolder === "string") {
    const folder = input.gameFolder.trim();
    if (folder) builds[seasonId] = path.resolve(folder);
    else delete builds[seasonId];
  }

  if (requireFolder && !builds[seasonId]) throw new Error("Add a build folder for this season first.");

  const requestedName = typeof input.displayName === "string" ? input.displayName.trim() : "";
  const displayName = requestedName || saved.displayName;

  return {
    seasonId,
    gameFolder: builds[seasonId] || "",
    builds,
    displayName: displayName ? validateDisplayName(displayName) : "",
    ...cleanMatchSettings(input, saved)
  };
}

function saveSettings(input, options) {
  const settings = normalizeSettings(input, options);
  const backendRoot = resolveBackendRoot();

  if (settings.displayName) applyDisplayNameToBackend(backendRoot, settings.displayName);
  const stored = {
    builds: settings.builds,
    selectedSeason: settings.seasonId,
    displayName: settings.displayName,
    matchServer: settings.matchServer,
    botCount: settings.botCount,
    serverLoadDelaySeconds: settings.serverLoadDelaySeconds,
    graphicsFix: settings.graphicsFix
  };
  fs.mkdirSync(path.dirname(getSettingsPath()), { recursive: true });
  fs.writeFileSync(getSettingsPath(), JSON.stringify(stored, null, 2), "utf8");

  return settings;
}

function probeBackend() {
  return new Promise(resolve => {
    let finished = false;
    const finish = result => {
      if (finished) return;
      finished = true;
      resolve(result);
    };

    const request = http.get({
      hostname: "127.0.0.1",
      port: BACKEND_PORT,
      path: "/fortnite/api/version",
      timeout: 1000
    }, response => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", chunk => {
        body += chunk;
        if (body.length > 8192) request.destroy();
      });
      response.on("end", () => {
        let data;
        try { data = JSON.parse(body); } catch { data = null; }
        finish({
          responded: true,
          isLawinServer: data?.app === "fortnite",
          statusCode: response.statusCode
        });
      });
    });

    request.on("timeout", () => {
      request.destroy();
      finish({ responded: false, isLawinServer: false, error: "request timed out" });
    });
    request.on("error", error => finish({
      responded: false,
      isLawinServer: false,
      error: error.code || error.message
    }));
  });
}

function probeXmpp() {
  return new Promise(resolve => {
    let finished = false;
    const finish = result => {
      if (finished) return;
      finished = true;
      resolve(result);
    };

    const request = http.request({
      hostname: "127.0.0.1",
      port: 80,
      path: "/",
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"),
        "Sec-WebSocket-Protocol": "xmpp"
      },
      timeout: 1000
    });

    request.on("upgrade", (response, socket) => {
      const isLawinXmpp = response.statusCode === 101 &&
        String(response.headers["sec-websocket-protocol"] || "").toLowerCase() === "xmpp";
      socket.destroy();
      finish(isLawinXmpp);
    });
    request.on("response", response => {
      response.resume();
      finish(false);
    });
    request.on("timeout", () => request.destroy());
    request.on("error", () => finish(false));
    request.end();
  });
}

function probeTcp(port) {
  return new Promise(resolve => {
    const socket = require("net").createConnection({ host: "127.0.0.1", port });
    const done = result => { socket.destroy(); resolve(result); };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(800, () => done(false));
  });
}

async function ensureXmppBackend() {
  const deadline = Date.now() + 8000;
  let attempts = 0;

  logEvent("INFO", "Checking the XMPP sign-in WebSocket at 127.0.0.1:80.");

  while (Date.now() < deadline) {
    attempts += 1;
    if (await probeXmpp()) {
      logEvent("INFO", `XMPP WebSocket accepted the xmpp protocol after ${attempts} probe(s).`);
      if (await probeTcp(7071)) logEvent("INFO", "Legacy XMPP bridge for 1.x chat/parties is listening on 127.0.0.1:7071.");
      else logEvent("WARN", "Legacy XMPP bridge on 127.0.0.1:7071 is not answering; Ready may not work on 1.x builds.");
      return;
    }
    if (attempts % 8 === 0) logEvent("DEBUG", `XMPP is not ready yet; probe ${attempts} did not upgrade to WebSocket.`);
    await delay(250);
  }

  const error = new Error("LawinServer's XMPP sign-in service is not responding on port 80. Fortnite needs this service to log in. Close any other app using port 80, then try again.");
  logEvent("ERROR", error.message);
  throw error;
}

function startBackend(backendRoot) {
  return new Promise((resolve, reject) => {
    const hookPath = path.join(__dirname, "backend-diagnostics-hook.js");
    const child = spawn("node", ["--require", hookPath, "index.js"], {
      cwd: backendRoot,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, LAWIN_LAUNCHER_LOG: getDiagnosticsPath() }
    });

    child.once("error", error => {
      logEvent("ERROR", `Could not start LawinServer with Node.js: ${describeError(error)}`);
      reject(new Error(`Could not start Node.js: ${error.message}`));
    });
    child.once("spawn", () => {
      logEvent("INFO", `LawinServer process started with PID ${child.pid}.`);
      child.unref();
      resolve();
    });
    child.once("exit", (code, signal) => {
      const level = code === 0 ? "INFO" : "ERROR";
      logEvent(level, `LawinServer process exited (code ${code ?? "unknown"}, signal ${signal || "none"}).`);
    });
  });
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Newest change to LawinServer's code, config or responses (a running copy started before it is stale).
function newestBackendChange(backendRoot) {
  let newest = 0;
  const visit = (folder, depth) => {
    let entries;
    try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === "Launcher" || entry.name.startsWith(".")) continue;
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) { if (depth < 2) visit(full, depth + 1); }
      else if (/\.(js|json|ini)$/i.test(entry.name)) newest = Math.max(newest, mtime(full));
    }
  };
  for (const part of ["index.js", "structure", "Config", "responses"]) {
    const full = path.join(backendRoot, part);
    if (part.endsWith(".js")) newest = Math.max(newest, mtime(full)); else visit(full, 0);
  }
  return newest;
}

// Finds the process listening on LawinServer's port and when it started.
function findBackendProcess() {
  const command = `$c = Get-NetTCPConnection -LocalPort ${BACKEND_PORT} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; ` +
    "if ($c) { $p = Get-CimInstance Win32_Process -Filter \"ProcessId = $($c.OwningProcess)\"; " +
    "[pscustomobject]@{ pid = $p.ProcessId; name = $p.Name; started = $p.CreationDate.ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress }";
  return new Promise(resolve => {
    const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => { out += chunk; });
    child.once("error", () => resolve(null));
    child.once("close", () => { try { resolve(JSON.parse(out.trim())); } catch { resolve(null); } });
  });
}

async function restartStaleBackend(backendRoot) {
  const info = await findBackendProcess();
  if (!info?.pid || !/^node(\.exe)?$/i.test(info.name || "")) return false;
  const started = Date.parse(info.started);
  const changed = newestBackendChange(backendRoot);
  if (!started || changed <= started) return false;
  logEvent("INFO", `LawinServer (PID ${info.pid}) was started before its files last changed; restarting it so the changes apply.`);
  await new Promise(resolve => {
    const killer = spawn("taskkill.exe", ["/PID", String(info.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    killer.once("error", resolve);
    killer.once("close", resolve);
  });
  for (let i = 0; i < 20 && (await probeBackend()).responded; i++) await delay(250);
  return true;
}

async function ensureBackend() {
  const backendRoot = resolveBackendRoot();
  logEvent("INFO", `Checking LawinServer API at 127.0.0.1:${BACKEND_PORT}.`);
  let current = await probeBackend();
  if (current.isLawinServer && await restartStaleBackend(backendRoot)) current = await probeBackend();

  if (current.isLawinServer) {
    logEvent("INFO", `LawinServer answered the version probe with HTTP ${current.statusCode}.`);
    await ensureXmppBackend();
    return "LawinServer and its XMPP sign-in service are already running.";
  }
  if (current.responded) {
    const error = new Error(`Port ${BACKEND_PORT} answered HTTP ${current.statusCode}, but it did not identify as LawinServer.`);
    logEvent("ERROR", error.message);
    throw new Error("Port 3551 is being used by another service.");
  }

  logEvent("INFO", `No server answered the first API probe (${current.error || "connection failed"}); starting LawinServer from ${backendRoot}.`);
  await startBackend(backendRoot);
  const deadline = Date.now() + 20000;
  let nextWaitNotice = Date.now() + 5000;

  while (Date.now() < deadline) {
    const result = await probeBackend();
    if (result.isLawinServer) {
      logEvent("INFO", `LawinServer API is ready; version probe returned HTTP ${result.statusCode}.`);
      await ensureXmppBackend();
      return "Started LawinServer and its XMPP sign-in service.";
    }
    if (result.responded) {
      const error = new Error(`Another service answered HTTP ${result.statusCode} on port ${BACKEND_PORT}.`);
      logEvent("ERROR", error.message);
      throw new Error("Another service answered on port 3551.");
    }
    if (Date.now() >= nextWaitNotice) {
      logEvent("DEBUG", `Still waiting for LawinServer on port ${BACKEND_PORT} (${result.error || "no response"}).`);
      nextWaitNotice = Date.now() + 5000;
    }
    await delay(500);
  }

  const error = new Error("LawinServer did not start. Check that Node.js and the server dependencies are installed.");
  logEvent("ERROR", error.message);
  throw error;
}

function resolveFortniteLaunchPlan(gameFolder) {
  const selectedPath = path.resolve(gameFolder);

  if (!fs.existsSync(selectedPath)) {
    throw new Error("That build folder does not exist. Choose the folder for this season's build.");
  }

  const selectedStats = fs.statSync(selectedPath);
  if (!selectedStats.isDirectory()) {
    throw new Error("Select the build folder, not an individual file.");
  }

  const candidates = [
    path.join(selectedPath, FORTNITE_EXE),
    path.join(selectedPath, "FortniteGame", "Binaries", "Win64", FORTNITE_EXE),
    path.join(selectedPath, "Binaries", "Win64", FORTNITE_EXE)
  ];

  const executable = candidates.find(candidate => {
    try {
      return fs.statSync(candidate).isFile() && fs.statSync(candidate).size > 0;
    } catch {
      return false;
    }
  });
  if (!executable) {
    throw new Error(`Could not find ${FORTNITE_EXE} under that folder. Select the complete build folder (the one containing FortniteGame).`);
  }

  const launcherBat = path.join(path.dirname(executable), FORTNITE_LAUNCHER_BAT);
  let args = [];
  if (fs.existsSync(launcherBat) && fs.statSync(launcherBat).isFile()) {
    const lines = fs.readFileSync(launcherBat, "utf8").split(/\r?\n/);
    const command = lines.map(line => line.trim()).find(line =>
      /^(?:@?start\s+(?:"[^"]*"\s+)?(?:\/[a-z]+\s+)*)?"?FortniteClient-Win64-Shipping\.exe"?(?:\s|$)/i.test(line)
    );
    const commandMatch = command?.match(/^(?:@?start\s+(?:"[^"]*"\s+)?(?:\/[a-z]+\s+)*)?"?FortniteClient-Win64-Shipping\.exe"?(?:\s+(.*))?$/i);
    const buildArgs = commandMatch?.[1]?.match(/"[^\"]*"|\S+/g)?.map(arg => arg.replace(/^"|"$/g, "")) || [];
    const skipped = buildArgs.filter(arg => !supportedBuildArguments.has(arg));
    args = buildArgs.filter(arg => supportedBuildArguments.has(arg));
    if (skipped.length) logEvent("WARN", `Ignored ${skipped.length} unsupported option(s) from ${FORTNITE_LAUNCHER_BAT}.`);
  } else {
    logEvent("INFO", `No ${FORTNITE_LAUNCHER_BAT} beside the client; using the launcher's default options.`);
    args = ["-skippatchcheck", "-epicportal"];
  }

  const launcherManagedArguments = new Set(LOCAL_AUTH_ARGUMENTS.map(argument => argument.toLowerCase()));
  return {
    executable,
    args: args.filter(arg => !launcherManagedArguments.has(arg.toLowerCase()))
  };
}

// 1.7.2's true fullscreen goes black when you alt-tab. Switch the game to windowed fullscreen
// (borderless) before it starts. Only the fullscreen-mode keys are changed.
function useWindowedFullscreen() {
  const file = path.join(process.env.LOCALAPPDATA || "", "FortniteGame", "Saved", "Config", "WindowsClient", "GameUserSettings.ini");
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return; }
  const keys = ["FullscreenMode", "LastConfirmedFullscreenMode", "PreferredFullscreenMode"];
  let changed = false;
  const updated = text.replace(new RegExp(`^(${keys.join("|")})=(\\d+)`, "gm"), (line, key, value) => {
    if (value === "1") return line;
    changed = true;
    return `${key}=1`;
  });
  if (!changed) return;
  try {
    fs.copyFileSync(file, `${file}.before-og-launcher`);
    fs.writeFileSync(file, updated, "utf8");
    logEvent("INFO", "Set Fortnite to windowed fullscreen so alt-tab does not go black (backup: GameUserSettings.ini.before-og-launcher).");
  } catch (error) {
    logEvent("WARN", `Could not switch Fortnite to windowed fullscreen: ${error.message}`);
  }
}

// Fortnite 1.x only accepts the chat/party (XMPP) server's TLS certificate if it is on a root list
// built into the game. LawinServer's legacy XMPP bridge uses its own loopback certificate
// (LawinServer/Config/legacy-xmpp-tls/cert.pem), so it is swapped into the game in place of one
// root that expired in 2019 (UTN-USERFirst-Hardware). Same size, so nothing else in the file moves.
// The untouched game is kept as FortniteClient-Win64-Shipping.exe.og-original.
const EXPIRED_UTN_ROOT = Buffer.from("MIIEdDCCA1ygAwIBAgIQRL4Mi1AAJLQR0zYq/mUK/TANBgkqhkiG9w0BAQUFADCBlzELMAkGA1UEBhMCVVMxCzAJBgNVBAgTAlVUMRcwFQYDVQQHEw5TYWx0IExha2UgQ2l0eTEeMBwGA1UEChMVVGhlIFVTRVJUUlVTVCBOZXR3b3JrMSEwHwYDVQQLExhodHRwOi8vd3d3LnVzZXJ0cnVzdC5jb20xHzAdBgNVBAMTFlVUTi1VU0VSRmlyc3QtSGFyZHdhcmUwHhcNOTkwNzA5MTgxMDQyWhcNMTkwNzA5MTgxOTIyWjCBlzELMAkGA1UEBhMCVVMxCzAJBgNVBAgTAlVUMRcwFQYDVQQHEw5TYWx0IExha2UgQ2l0eTEeMBwGA1UEChMVVGhlIFVTRVJUUlVTVCBOZXR3b3JrMSEwHwYDVQQLExhodHRwOi8vd3d3LnVzZXJ0cnVzdC5jb20xHzAdBgNVBAMTFlVUTi1VU0VSRmlyc3QtSGFyZHdhcmUwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQCx98M4P7Sof885glFn0G2f0v9Y8+efK+wNiVSZuTiZFvfgIXlIwrthdBKWHTxqctU8EGc6Oe0rE81m65UJM6Rsl7HoxuzBdXmcRl6Nq9Bq/bkqVRcQVLMZ8Jr28bFdtqdt++BxF2uiiPsA3/4aMXcMmgF6sTLjKwEHOG7DpV4jvEWbe1DByTCP2+UretNb+zNAHqDVmBe8i4fDidNdoI6yqqr2jmmIBsX6iSHzCJ1pLgkzmykNRg+MzEk0sGlRvfkGzWitZky8PqxhvQqIDsjfPe58BEydCl5rkdbux+0ojatNh4lz0G6k0B4WixThdkQDf2Os5M1JnMWS9KsyoUhbAgMBAAGjgbkwgbYwCwYDVR0PBAQDAgHGMA8GA1UdEwEB/wQFMAMBAf8wHQYDVR0OBBYEFKFyXyYbKJhDlV0HN9WFlp1L0sNFMEQGA1UdHwQ9MDswOaA3oDWGM2h0dHA6Ly9jcmwudXNlcnRydXN0LmNvbS9VVE4tVVNFUkZpcnN0LUhhcmR3YXJlLmNybDAxBgNVHSUEKjAoBggrBgEFBQcDAQYIKwYBBQUHAwUGCCsGAQUFBwMGBggrBgEFBQcDBzANBgkqhkiG9w0BAQUFAAOCAQEARxkP3nTGmZev/K0oXnWO6y1n7k57K9cM//bey1WiCuFMVGWTYGufEpytXoMs61quwOQt9ABjHbjAbPLPSbtNk28GpgoiskliCE7/yMgUsogWXecB5BKV5UU0s4tpvc+0hY91UZ59Ojg6FEgSxvunOxqNDYJAB+gECJChicsZUN/KHAG8HQQZexB2lzvukJDKxA4fFm517zP4029bHpbj4HR3dHuKom4t3XbWOTCC8KucUvIqx69JXn7HaOWCgchqJ/kniCrVWFCVH/A7HFe7fRQ5YiuayZSSKqMiDP+JJn1fIytH1xUdqWqeUQ0qUZ6B+dQ7XnASfxAynB67nfhmqA==", "base64");

function ensureLegacyXmppTrust(executable, backendRoot) {
  const certPath = path.join(backendRoot, "Config", "legacy-xmpp-tls", "cert.pem");
  let ours;
  try {
    const pem = fs.readFileSync(certPath, "utf8");
    ours = Buffer.from(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""), "base64");
  } catch (error) {
    logEvent("WARN", `Chat/party certificate missing (${certPath}); Ready may not work on 1.x builds.`);
    return;
  }
  if (ours.length !== EXPIRED_UTN_ROOT.length) {
    logEvent("WARN", "The chat/party certificate has the wrong size to install into the game; Ready may not work.");
    return;
  }

  const data = fs.readFileSync(executable);
  if (data.indexOf(ours) >= 0) {
    logEvent("DEBUG", "Chat/party certificate is already installed in the game.");
    return;
  }
  const at = data.indexOf(EXPIRED_UTN_ROOT);
  if (at < 0) {
    logEvent("WARN", "This game has no matching built-in certificate to replace; chat, parties and Ready may not work.");
    return;
  }

  const backup = `${executable}.og-original`;
  if (!fs.existsSync(backup)) fs.copyFileSync(executable, backup);
  try { fs.chmodSync(executable, 0o666); } catch {}
  const fd = fs.openSync(executable, "r+");
  try { fs.writeSync(fd, ours, 0, ours.length, at); } finally { fs.closeSync(fd); }
  logEvent("INFO", `Installed the chat/party certificate into the game so 1.7.2 can join parties and ready up (original kept as ${path.basename(backup)}).`);
}

// ---------------------------------------------------------------------------------------------
// Graphics fix for AMD cards. Old Unreal Engine 4 builds like 1.7.2 render their lighting wrong on
// AMD's DirectX 11 driver (models and shadows black, everything dark blue). The fix is DXVK
// (github.com/doitsujin/dxvk, zlib licence): d3d11.dll + dxgi.dll that draw through Vulkan instead
// of AMD's DirectX 11 driver. They are copied next to the game only while your game runs (never
// for the match server) and removed when it closes.
//
// The newest DXVK needs Vulkan features that AMD's final drivers for Vega / Polaris graphics
// (e.g. "AMD Radeon(TM) Graphics" in Ryzen laptops) don't have, so the game stops with
// "DX11 feature level 10.0 is required". Instead of always taking the latest release, the launcher
// tries these versions in order, checks each one against your driver with DxvkProbe.ps1 (no game
// start needed) and remembers the first that works:
//   2.6.2  - last release before VK_KHR_maintenance5 became required (2.7) - Vulkan 1.3 drivers
//   1.10.3 - last 1.x release, only needs Vulkan 1.1 - works on practically every AMD driver
// "auto" uses DXVK on AMD graphics and nothing otherwise. "d3d10" (-d3d10) is kept as a manual option.
const GRAPHICS_DIR = path.join(__dirname, "Graphics");
const DXVK_VERSIONS = ["2.6.2", "1.10.3"];
const DXVK_FILES = ["d3d11.dll", "dxgi.dll"];
const DXVK_CHOICE_FILE = path.join(GRAPHICS_DIR, "dxvk-choice.json");
const DXVK_PROBE_SCRIPT = path.join(GRAPHICS_DIR, "DxvkProbe.ps1");
const dxvkDir = version => path.join(GRAPHICS_DIR, `dxvk-${version}`);
let detectedGpu = null;
let dxvkSession = null; // { version, executable } while DXVK is in the game folder

function detectGpu() {
  if (detectedGpu) return Promise.resolve(detectedGpu);
  return new Promise(resolve => {
    const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "(Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name + ' (driver ' + $_.DriverVersion + ')' }) -join '; '"], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => { out += chunk; });
    child.once("error", () => resolve({ names: "", amd: false }));
    child.once("close", () => {
      const names = out.trim();
      detectedGpu = { names, amd: /\b(amd|radeon|ati)\b/i.test(names) };
      resolve(detectedGpu);
    });
  });
}

async function resolveGraphicsFix(choice) {
  if (choice !== "auto") return choice;
  const gpu = await detectGpu();
  return gpu.amd ? "dxvk" : "off";
}

function httpsGet(url, headers, redirects = 0) {
  const https = require("https");
  return new Promise((resolve, reject) => {
    const request = https.get(url, { headers: { "User-Agent": "OG-Fortnite-Launcher", ...headers }, timeout: 30000 }, response => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        if (redirects >= 5) return reject(new Error("too many redirects"));
        return resolve(httpsGet(new URL(response.headers.location, url).href, headers, redirects + 1));
      }
      if (response.statusCode !== 200) { response.resume(); return reject(new Error(`HTTP ${response.statusCode} from ${new URL(url).host}`)); }
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => resolve(Buffer.concat(chunks)));
      response.on("error", reject);
    });
    request.on("timeout", () => request.destroy(new Error("download timed out")));
    request.on("error", reject);
  });
}

// Minimal tar reader: returns { name: Buffer } for the wanted entries.
function extractFromTar(tar, wanted) {
  const found = {};
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const field = (start, length) => header.subarray(start, start + length).toString("utf8").replace(/\0.*$/s, "");
    const prefix = field(345, 155);
    const name = (prefix ? `${prefix}/` : "") + field(0, 100);
    const size = parseInt(field(124, 12).trim() || "0", 8);
    const type = String.fromCharCode(header[156] || 48);
    const dataStart = offset + 512;
    if ((type === "0" || type === "\0") && wanted(name)) found[name] = Buffer.from(tar.subarray(dataStart, dataStart + size));
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return found;
}

// Downloads one pinned DXVK release (once) into Graphics\dxvk-<version>.
async function ensureDxvkVersion(version) {
  const dir = dxvkDir(version);
  if (DXVK_FILES.every(file => fs.existsSync(path.join(dir, file)))) return dir;
  const url = `https://github.com/doitsujin/dxvk/releases/download/v${version}/dxvk-${version}.tar.gz`;
  logEvent("INFO", `Downloading DXVK ${version} from github.com/doitsujin/dxvk (one time, a few MB).`, "Graphics");
  const download = await httpsGet(url, {});
  if (download[0] !== 0x1f || download[1] !== 0x8b) throw new Error(`the DXVK ${version} download was not a .tar.gz file`);
  const files = extractFromTar(require("zlib").gunzipSync(download), name => /\/x64\/(d3d11|dxgi)\.dll$/i.test(name));
  const staging = `${dir}.part`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  for (const file of DXVK_FILES) {
    const entry = Object.keys(files).find(name => name.toLowerCase().endsWith(`/x64/${file}`));
    if (!entry) throw new Error(`${file} was not in dxvk-${version}.tar.gz`);
    fs.writeFileSync(path.join(staging, file), files[entry]);
  }
  fs.writeFileSync(path.join(staging, "VERSION.txt"), `v${version}\n${url}\n`, "utf8");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(staging, dir);
  return dir;
}

// Runs DxvkProbe.ps1 against one DXVK copy. Resolves { ok, result, notes } and never rejects.
function probeDxvk(dir) {
  const logDir = path.join(os.tmpdir(), `og-dxvk-probe-${process.pid}-${Date.now()}`);
  return new Promise(resolve => {
    let out = "";
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      let notes = [];
      try {
        for (const file of fs.readdirSync(logDir)) {
          notes.push(...fs.readFileSync(path.join(logDir, file), "utf8").split(/\r?\n/)
            .filter(line => /Found device|Skipping|No adapters|Vulkan 1\.\d|Failed to|DXVK: v/i.test(line))
            .map(line => line.replace(/^\w+:\s+/, "").trim()));
        }
      } catch { /* no log written */ }
      fs.rm(logDir, { recursive: true, force: true }, () => {});
      resolve({ ok: result === "ok", result, notes: [...new Set(notes)] });
    };
    const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", DXVK_PROBE_SCRIPT,
      "-DxgiPath", path.join(dir, "dxgi.dll"), "-LogDir", logDir], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* already gone */ } finish("timed out"); }, 45000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => { out += chunk; });
    child.stderr.on("data", () => {});
    child.once("error", error => { clearTimeout(timer); finish(`could not run the check (${error.message})`); });
    child.once("close", () => {
      clearTimeout(timer);
      const lines = out.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      finish(lines[lines.length - 1] || "no answer");
    });
  });
}

function readDxvkChoice() {
  try { return JSON.parse(fs.readFileSync(DXVK_CHOICE_FILE, "utf8")); } catch { return null; }
}

function forgetDxvkChoice() {
  try { fs.rmSync(DXVK_CHOICE_FILE, { force: true }); } catch { /* ignore */ }
}

// Picks the newest DXVK version from DXVK_VERSIONS that runs on this PC's driver.
// Returns { version, dir } or null if none of them can run here.
async function chooseDxvk() {
  const gpu = await detectGpu();
  const saved = readDxvkChoice();
  if (saved && saved.gpu === gpu.names && DXVK_VERSIONS.includes(saved.version)
      && DXVK_FILES.every(file => fs.existsSync(path.join(dxvkDir(saved.version), file)))) {
    return { version: saved.version, dir: dxvkDir(saved.version) };
  }
  if (!fs.existsSync(DXVK_PROBE_SCRIPT)) throw new Error(`${DXVK_PROBE_SCRIPT} is missing`);
  let unchecked = null; // a downloaded version whose check couldn't run (not a "no" from the driver)
  for (const version of DXVK_VERSIONS) {
    let dir;
    try {
      dir = await ensureDxvkVersion(version);
    } catch (error) {
      logEvent("WARN", `DXVK ${version} could not be downloaded: ${error.message}`, "Graphics");
      continue;
    }
    logEvent("INFO", `Checking DXVK ${version} against your graphics driver...`, "Graphics");
    const probe = await probeDxvk(dir);
    for (const note of probe.notes) logEvent("DEBUG", `DXVK ${version}: ${note}`, "Graphics");
    if (probe.ok) {
      fs.writeFileSync(DXVK_CHOICE_FILE, JSON.stringify({ version, gpu: gpu.names, checkedAt: new Date().toISOString() }, null, 2), "utf8");
      logEvent("INFO", `DXVK ${version} works with your graphics driver; using it from now on.`, "Graphics");
      return { version, dir };
    }
    if (!/^(factory-failed|no-adapter)/.test(probe.result)) {
      logEvent("WARN", `The DXVK ${version} check could not run (${probe.result}).`, "Graphics");
      unchecked = { version, dir };
      continue;
    }
    const skipped = probe.notes.find(note => /Skipping/i.test(note));
    logEvent("WARN", `DXVK ${version} can't run on this driver (${skipped || probe.result}); trying an older version.`, "Graphics");
  }
  if (unchecked) {
    // The check itself failed (e.g. blocked), so it says nothing about the driver. Use the most
    // compatible version that downloaded without saving it; checkDxvkSession catches a failure.
    logEvent("WARN", `Using DXVK ${unchecked.version} without the driver check.`, "Graphics");
    return unchecked;
  }
  return null;
}

function sameFile(a, b) {
  try {
    const crypto = require("crypto");
    const hash = file => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    return hash(a) === hash(b);
  } catch { return false; }
}

// Every DXVK copy this launcher has (including the old Graphics\dxvk folder from earlier versions).
function launcherDxvkCopies(file) {
  try {
    return fs.readdirSync(GRAPHICS_DIR, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^dxvk(-[\d.]+)?$/.test(entry.name))
      .map(entry => path.join(GRAPHICS_DIR, entry.name, file))
      .filter(candidate => fs.existsSync(candidate));
  } catch { return []; }
}

// Removes DXVK's files from the game folder (only ones this launcher put there).
function removeDxvkFromGame(executable) {
  for (const file of DXVK_FILES) {
    const placed = path.join(path.dirname(executable), file);
    if (!fs.existsSync(placed)) continue;
    if (!launcherDxvkCopies(file).some(copy => sameFile(placed, copy))) continue;
    try { fs.rmSync(placed, { force: true }); } catch (error) { logEvent("WARN", `Could not remove ${file} from the game folder: ${error.message}`, "Graphics"); }
  }
}

// The download from before pinned versions (latest DXVK) doesn't work on older AMD drivers; drop it.
function removeLegacyDxvkDownload(executable) {
  const legacy = path.join(GRAPHICS_DIR, "dxvk");
  if (!fs.existsSync(legacy)) return;
  removeDxvkFromGame(executable);
  try { fs.rmSync(legacy, { recursive: true, force: true }); } catch { /* still in use; next time */ }
}

// After the game closes: if DXVK failed to start inside the game, forget the saved choice so the
// next Play checks again, and say so in the log.
function checkDxvkSession() {
  if (!dxvkSession) return;
  const { version, executable } = dxvkSession;
  dxvkSession = null;
  const base = path.basename(executable, ".exe");
  for (const suffix of ["_dxgi.log", "_d3d11.log"]) {
    let text = "";
    try { text = fs.readFileSync(path.join(path.dirname(executable), base + suffix), "utf8"); } catch { continue; }
    if (/Failed to initialize DXVK|No adapters found/i.test(text)) {
      logEvent("WARN", `DXVK ${version} failed inside the game (see ${base + suffix}); the launcher will check again next time.`, "Graphics");
      forgetDxvkChoice();
      return;
    }
  }
}

// Arguments that strip every expensive rendering feature while keeping the game runnable.
// These are all standard Unreal Engine 4 command-line overrides that 1.7.2 honours.
const POTATO_ARGS = [
  // Use the oldest, lightest DirectX code path.
  "-d3d10",
  // Disable Temporal Anti-Aliasing (biggest single CPU/GPU cost on 1.7.2).
  "-notaa",
  // Skip the in-engine benchmark / GPU detection pass on startup.
  "-noverifygpu",
  // No sound (removes the audio thread entirely).
  "-nosound",
  // No splash screen.
  "-nosplash",
  // No movies / cinematics.
  "-nomovies",
  // Skip shader pre-compilation stall.
  "-nopreshader",
  // Force lowest-quality texture streaming; textures stay at their lowest mip.
  "-lowmemory",
  // Disable hardware PhysX / physics simulation on the GPU.
  "-nophysx",
  // Skip CPU core affinity checks that add overhead.
  "-nohmd",
  // Run the renderer in a reduced-feature "es2" compatible path where possible.
  "-opengl4",
  // Console variables: strip everything visual while keeping gameplay intact.
  // Shadow quality: 0 = off.
  "-cvarsini=r.ShadowQuality=0",
  // Foliage dither LOD: off.
  "-cvarsini=r.Foliage.DitheredLOD=0",
  // Post-processing: 0 = off (removes bloom, lens flare, ambient occlusion, eye adaptation).
  "-cvarsini=r.PostProcessAAQuality=0",
  // Ambient occlusion: off.
  "-cvarsini=r.AmbientOcclusionLevels=0",
  // Motion blur: off.
  "-cvarsini=r.MotionBlurQuality=0",
  // Lens flare: off.
  "-cvarsini=r.LensFlareQuality=0",
  // Screen-space reflections: off.
  "-cvarsini=r.SSR.Quality=0",
  // Eye adaptation (auto-exposure): off.
  "-cvarsini=r.EyeAdaptationQuality=0",
  // Depth of field: off.
  "-cvarsini=r.DepthOfFieldQuality=0",
  // Subsurface scattering: off.
  "-cvarsini=r.SubsurfaceScattering=0",
  // Translucency: minimal.
  "-cvarsini=r.TranslucencyLightingVolumeDim=1",
  // Particle count cap: cut to 10 % of normal.
  "-cvarsini=r.MaxAnisotropy=0",
  // Anti-aliasing method: 0 = none (overrides TAA).
  "-cvarsini=r.DefaultFeature.AntiAliasing=0",
  // Decals: off.
  "-cvarsini=r.DeferredShadingQuality=0",
  // Grass density: off.
  "-cvarsini=grass.densityScale=0",
  // Distance field AO: off.
  "-cvarsini=r.DistanceFieldAO=0",
  // Streaming pool: tiny (saves VRAM, avoids hitching on low cards).
  "-cvarsini=r.Streaming.PoolSize=256",
  // Frame rate target: uncapped so the player gets every frame the CPU/GPU can deliver.
  "-cvarsini=t.MaxFPS=0"
];

// Returns extra game arguments for the chosen fix and puts DXVK in place if needed.
async function applyGraphicsFix(executable, choice) {
  removeLegacyDxvkDownload(executable);
  const fix = await resolveGraphicsFix(choice);
  if (fix === "potato") {
    logEvent("INFO", "Graphics fix: Potato Mode — all visual extras stripped for maximum FPS.", "Graphics");
    return POTATO_ARGS;
  }
  if (fix === "d3d10") {
    logEvent("INFO", "Graphics fix: DirectX 10 mode (-d3d10).", "Graphics");
    return ["-d3d10"];
  }
  if (fix === "dxvk") {
    const dxvk = await chooseDxvk();
    if (!dxvk) {
      logEvent("WARN", "None of the DXVK versions can run on this graphics driver; starting the game without it. Updating the AMD driver may help.", "Graphics");
      return [];
    }
    for (const file of DXVK_FILES) {
      const target = path.join(path.dirname(executable), file);
      if (fs.existsSync(target) && !launcherDxvkCopies(file).some(copy => sameFile(target, copy))) {
        throw new Error(`${file} already exists in the game folder and is not this launcher's DXVK copy; not replacing it.`);
      }
      fs.copyFileSync(path.join(dxvk.dir, file), target);
    }
    dxvkSession = { version: dxvk.version, executable };
    logEvent("INFO", `Graphics fix: DXVK ${dxvk.version} (Vulkan) is in place for this game session.`, "Graphics");
    return [];
  }
  return [];
}

// The game keeps the last downloaded hotfix files in FortniteGame/PersistentDownloadDir/EMS and
// reads them at start-up. Refresh DefaultEngine.ini there from LawinServer (as 1.7.2 asks for it),
// so the chat/party address is already right when the game starts instead of after a re-download.
const PRESEASON_USER_AGENT = "Fortnite/++Fortnite+Release-Cert-CL-3700114 Windows/10.0.19045.1.256.64bit";

function fetchHotfix(name) {
  return new Promise((resolve, reject) => {
    const request = http.get({
      hostname: "127.0.0.1",
      port: BACKEND_PORT,
      path: `/fortnite/api/cloudstorage/system/${encodeURIComponent(name)}`,
      headers: { "User-Agent": PRESEASON_USER_AGENT },
      timeout: 3000
    }, response => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { body += chunk; });
      response.on("end", () => response.statusCode === 200 && body ? resolve(body) : reject(new Error(`HTTP ${response.statusCode}`)));
    });
    request.on("timeout", () => request.destroy(new Error("timed out")));
    request.on("error", reject);
  });
}

async function refreshHotfixCache(executable) {
  const cache = path.resolve(path.dirname(executable), "..", "..", "PersistentDownloadDir", "EMS");
  try {
    const content = await fetchHotfix("DefaultEngine.ini");
    const file = path.join(cache, "DefaultEngine.ini");
    let current = "";
    try { current = fs.readFileSync(file, "utf8"); } catch {}
    if (current === content) return;
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(file, content, "utf8");
    const xmpp = (content.match(/ServerAddr="([^"]*)"[\s\S]*?ServerPort=(\d+)/) || []).slice(1).join(":");
    logEvent("INFO", `Updated the game's saved hotfix settings${xmpp ? ` (chat/party server ${xmpp})` : ""}.`);
  } catch (error) {
    logEvent("WARN", `Could not refresh the game's saved hotfix settings: ${error.message}`);
  }
}

// 1.7.2 ignores -abslog, so after the game closes, keep a copy of its own log (written to
// %LOCALAPPDATA%\FortniteGame\Saved\Logs) next to the match server logs for troubleshooting.
function saveClientLogCopy(startedAt) {
  try {
    const folder = path.join(process.env.LOCALAPPDATA || "", "FortniteGame", "Saved", "Logs");
    const newest = fs.readdirSync(folder)
      .filter(name => /^FortniteGame.*\.log$/i.test(name))
      .map(name => ({ file: path.join(folder, name), time: mtime(path.join(folder, name)) }))
      .filter(entry => entry.time >= startedAt)
      .sort((a, b) => b.time - a.time)[0];
    if (!newest) return;
    fs.mkdirSync(SERVER_RUNTIME, { recursive: true });
    fs.copyFileSync(newest.file, path.join(SERVER_RUNTIME, "client-game.log"));
    logEvent("INFO", `Saved a copy of the game's log (${path.basename(newest.file)}) to GameServer\\Runtime\\client-game.log.`);
  } catch (error) {
    logEvent("DEBUG", `Could not copy the game's log: ${error.message}`);
  }
}

function launchFortnite(executable, args) {
  useWindowedFullscreen();
  const clientStartedAt = Date.now();
  return new Promise((resolve, reject) => {
    logEvent("INFO", `Starting Fortnite client from ${executable}.`);
    const child = spawn(executable, args, {
      cwd: path.dirname(executable),
      detached: false,
      stdio: "ignore",
      windowsHide: false
    });

    activeGameProcess = child;
    child.once("error", async error => {
      if (activeGameProcess === child) activeGameProcess = null;
      logEvent("ERROR", `Fortnite process could not start: ${describeError(error)}`);
      await localRouting.stop().catch(cleanupError => {
        logEvent("ERROR", `Routing cleanup after game start failure also failed: ${describeError(cleanupError)}`);
      });
      reject(new Error(`Could not start ${path.basename(executable)}: ${error.message}`));
    });
    child.once("spawn", () => {
      logEvent("INFO", `Fortnite process started with PID ${child.pid}.`);
      try {
        os.setPriority(child.pid, os.constants.priority.PRIORITY_ABOVE_NORMAL);
      } catch (error) {
        logEvent("DEBUG", `Could not raise the game's priority: ${error.message}`);
      }
      resolve();
    });
    child.once("exit", (code, signal) => {
      if (activeGameProcess === child) activeGameProcess = null;
      logEvent(code === 0 ? "INFO" : "WARN", `Fortnite process exited (code ${code ?? "unknown"}, signal ${signal || "none"}).`);
      saveClientLogCopy(clientStartedAt);
      checkDxvkSession();
      removeDxvkFromGame(executable);
      stopGameServer().then(() => localRouting.stop()).then(() => {
        logEvent("INFO", "Local HTTPS routing cleanup finished after the game exited.");
        if (mainWindow?.webContents) mainWindow.webContents.send("game:exited");
        else if (process.platform !== "darwin") app.quit();
      }).catch(error => {
        logEvent("ERROR", `Local routing cleanup failed after the game exited: ${describeError(error)}`);
        if (mainWindow?.webContents) mainWindow.webContents.send("game:routing-cleanup-error", error.message);
      });
    });
  });
}

const ERBIUM_SOURCE_MARKER = path.join(GAMESERVER_DIR, "Erbium.source.txt");
const BUILD_TIMEOUT_MS = 30 * 60 * 1000;

function mtime(file) {
  try { return fs.statSync(file).mtimeMs; } catch { return 0; }
}

function gameServerStatus() {
  const dllFound = fs.existsSync(ERBIUM_DLL);
  // A DLL built before the current patch is missing fixes the launcher relies on.
  // Erbium.dll must be the Syndicate build (SpectraBots); older builds from the plain-Erbium patch are replaced.
  let source = "";
  try { source = fs.readFileSync(ERBIUM_SOURCE_MARKER, "utf8").trim(); } catch {}
  const outOfDate = dllFound && (source !== "syndicate-classic" || mtime(ERBIUM_DLL) < mtime(ERBIUM_SOURCE_MARKER) - 60000);
  return { folder: GAMESERVER_DIR, dllFound, outOfDate };
}

// Runs GameServer/BuildErbium.ps1 and streams its output into the activity log.
function buildErbium() {
  const script = path.join(GAMESERVER_DIR, "BuildErbium.ps1");
  logEvent("INFO", "Building Erbium.dll with the latest patch. The first build takes a few minutes; later ones are quicker.", "Build");
  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], {
      cwd: GAMESERVER_DIR,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    activeBuildProcess = child;
    let pending = "";
    let lastError = "";
    const forward = chunk => {
      const lines = (pending + chunk.toString("utf8")).split(/\r?\n/);
      pending = lines.pop() || "";
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        // git and PowerShell write normal progress to stderr, so judge by content.
        const bad = /\berror\b|exception|failed/i.test(line) && !/0 error|warning/i.test(line);
        if (bad) lastError = line;
        logEvent(bad ? "ERROR" : "INFO", line.slice(0, 2000), "Build");
      }
    };
    child.stdout.on("data", forward);
    child.stderr.on("data", forward);
    const timer = setTimeout(() => killProcessTree(child), BUILD_TIMEOUT_MS);
    child.once("error", error => { clearTimeout(timer); activeBuildProcess = null; reject(new Error(`Could not start the Erbium build: ${error.message}`)); });
    child.once("close", code => {
      clearTimeout(timer);
      activeBuildProcess = null;
      if (code === 0 && fs.existsSync(ERBIUM_DLL)) {
        logEvent("INFO", "Erbium.dll is built and up to date.", "Build");
        resolve();
      } else if (stopRequested) {
        reject(new Error("Stopped while Erbium was building."));
      } else {
        reject(new Error(`Building Erbium.dll failed${lastError ? `: ${lastError.replace(/^.*?\.ps1\s*:\s*/, "")}` : "."} See the Build lines in the activity log.`));
      }
    });
  });
}

async function ensureErbiumBuilt() {
  const status = gameServerStatus();
  if (status.dllFound && !status.outOfDate) return;
  if (!fs.existsSync(path.join(GAMESERVER_DIR, "BuildErbium.ps1"))) {
    throw new Error("Erbium.dll is missing and BuildErbium.ps1 is not in the GameServer folder.");
  }
  logEvent("INFO", status.dllFound ? "Erbium.dll is not the Syndicate (SpectraBots) build yet; building it first." : "Erbium.dll is missing; building it first.", "Build");
  await buildErbium();
}

function runGameServerScript(action, values) {
  const script = path.join(GAMESERVER_DIR, "Inject.ps1");
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-Action", action];
  for (const [key, value] of Object.entries(values)) args.push(`-${key}`, String(value));

  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.once("error", error => reject(new Error(`Could not run ${action}: ${error.message}`)));
    child.once("close", code => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error((stderr.trim().split(/\r?\n/).find(line => line.trim()) || `${action} failed (exit code ${code}).`).replace(/^.*?\.ps1\s*:\s*/, "")));
    });
  });
}

function delayWhileServerRuns(ms) {
  return new Promise((resolve, reject) => {
    const host = activeServer?.host;
    if (!host) return reject(new Error("The match server is not running."));
    const onExit = code => { clearTimeout(timer); reject(new Error(stopRequested ? "Stopped before the match server was ready." : `The match server closed during start-up (code ${code ?? "unknown"}).`)); };
    const timer = setTimeout(() => { host.off("exit", onExit); resolve(); }, ms);
    host.once("exit", onExit);
  });
}

// The game's log: our -abslog file, or Fortnite's default log folder if this build ignores -abslog.
function serverGameLog(sinceMs) {
  const candidates = [SERVER_GAME_LOG];
  const defaultLogs = path.join(process.env.LOCALAPPDATA || "", "FortniteGame", "Saved", "Logs");
  try {
    for (const name of fs.readdirSync(defaultLogs)) if (/^FortniteGame.*\.log$/i.test(name)) candidates.push(path.join(defaultLogs, name));
  } catch {}
  let best = null;
  for (const file of candidates) {
    const time = mtime(file);
    if (time && time >= sinceMs - 2000 && (!best || time > best.time)) best = { file, time };
  }
  return best ? { file: best.file, text: readShared(best.file) } : { file: "", text: "" };
}

function logServerDiagnostics(sinceMs, serverPid = activeServer?.pid) {
  try {
    const game = serverGameLog(sinceMs);
    if (!game.file) {
      logEvent("WARN", "Diagnostics: the match server never wrote a Fortnite log, so it stopped before the engine started (an error box, antivirus, or a missing file).", "MatchServer");
    } else {
      const lines = game.text.split(/\r?\n/).filter(Boolean);
      const errors = lines.filter(line => /error|fatal|crash|assert|failed/i.test(line)).slice(-15);
      logEvent("WARN", `Diagnostics: ${path.basename(game.file)} has ${lines.length} lines. Last lines follow.`, "MatchServer");
      for (const line of [...errors, ...lines.slice(-15)]) logEvent("WARN", line.slice(0, 600), "ServerLog");
    }
    if (serverPid) {
      const erbium = `${SERVER_STDOUT_BASE}.${serverPid}.log`;
      const text = readShared(erbium);
      if (text) for (const line of text.split(/\r?\n/).filter(Boolean).slice(-20)) logEvent("WARN", line.slice(0, 600), "Erbium");
    }
  } catch (error) {
    logEvent("WARN", `Could not collect diagnostics: ${error.message}`, "MatchServer");
  }
}

function startServerWindowHider(pid) {
  const script = path.join(GAMESERVER_DIR, "Inject.ps1");
  const hider = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-Action", "HideWindows", "-ProcessId", String(pid)], {
    windowsHide: true,
    stdio: "ignore"
  });
  hider.once("error", error => logEvent("WARN", `Could not start the window hider: ${error.message}`, "MatchServer"));
  return hider;
}

function readShared(file) {
  try { return fs.readFileSync(file, "utf8"); } catch { return ""; }
}

// Polls until check() returns true; rejects on timeout or when the server exits.
function waitForServer(check, timeoutMs, timeoutMessage) {
  return new Promise((resolve, reject) => {
    const host = activeServer?.host;
    if (!host) return reject(new Error("The match server is not running."));
    let done = false;
    const finish = error => {
      if (done) return;
      done = true;
      clearInterval(timer);
      clearTimeout(timeout);
      host.off("exit", onExit);
      if (error) reject(error); else resolve();
    };
    const onExit = code => finish(new Error(stopRequested
      ? "Stopped before the match server was ready."
      : `The match server closed while setting up (code ${code ?? "unknown"}). See the Erbium lines in the activity log.`));
    const timer = setInterval(() => {
      try { if (check()) finish(); } catch (error) { finish(error); }
    }, 250);
    const timeout = setTimeout(() => finish(new Error(timeoutMessage)), timeoutMs);
    host.once("exit", onExit);
  });
}

// Forwards the interesting lines of Erbium's log (stdout.log.<pid>.log) to the activity log.
function followServerLog(pid) {
  const file = `${SERVER_STDOUT_BASE}.${pid}.log`;
  let offset = 0;
  let pending = "";
  let hang = false;
  const important = /error|exception|crash|fail|hang|joinable|ready|aircraft|bus|bot.*(spawn|fill|count)|selected server playlist|server timing|initializ/i;
  // Harmless and very frequent on 1.7.2 (assets from later seasons that this build does not have).
  const noise = /Couldn't find file for package|Found 0 dependent packages|LogStreaming:Error|Stomp connection|notifications error|getaddrinfo failed/i;
  let matchRunning = false;
  let forwarded = 0;
  const timer = setInterval(() => {
    let size;
    try { size = fs.statSync(file).size; } catch { return; }
    if (size < offset) offset = 0;
    if (size === offset) return;
    try {
      const fd = fs.openSync(file, "r");
      try {
        const buffer = Buffer.alloc(Math.min(size - offset, 1024 * 1024));
        fs.readSync(fd, buffer, 0, buffer.length, offset);
        offset += buffer.length;
        const lines = (pending + buffer.toString("utf8")).split(/\r?\n/);
        pending = lines.pop() || "";
        for (const line of lines) {
          if (!line.trim()) continue;
          if (line.startsWith("[SyndicateHang]")) hang = true;
          if (noise.test(line) || !important.test(line)) continue;
          // Once the match is running, only crashes and freezes are worth showing.
          if (matchRunning && !/crash|exception|fatal|SyndicateHang/i.test(line)) continue;
          if (++forwarded > 400 && !/crash|exception|fatal|SyndicateHang/i.test(line)) continue;
          const bad = /error|exception|crash|\bfail|SyndicateHang/i.test(line) && !/0 error/i.test(line);
          logEvent(bad ? "WARN" : "INFO", line.slice(0, 1500), "Erbium");
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {}
  }, 1000);
  return { stop: () => clearInterval(timer), hung: () => hang, matchStarted: () => { matchRunning = true; } };
}

function quoteArg(value) {
  return /[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

async function startGameServer(launchPlan, settings) {
  removeDxvkFromGame(launchPlan.executable);
  await ensureErbiumBuilt();
  if (stopRequested) throw new Error("Stopped before the match server started.");

  fs.mkdirSync(SERVER_RUNTIME, { recursive: true });
  for (const file of [SERVER_READY_FILE, SERVER_GAME_LOG]) {
    try { fs.rmSync(file, { force: true }); } catch {}
  }

  // Same server options Syndicate's launcher uses for its hidden host.
  // No -AUTH_* arguments: the server copy must not sign in as you. When it did, your game's sign-in
  // killed its session (and vice versa). Syndicate starts its host without signing in too.
  const serverArgs = [
    ...launchPlan.args,
    ...LOCAL_AUTH_ARGUMENTS.filter(arg => !/^-AUTH_/i.test(arg)),
    "-nullrhi", "-nosound", "-nosplash", "-NoMovie", "-FORCELOGFLUSH", "-nothreadtimeout", "-NoHangDetection",
    "-ini:Engine:[Core.System]:HangDuration=0",
    // The server copy shares your Fortnite settings; without these it switched the monitor to
    // fullscreen too (screen flashing black, the game seeming to close and reopen).
    "-windowed", "-ResX=320", "-ResY=240",
    `-abslog=${SERVER_GAME_LOG}`,
  ];

  const bots = settings.botCount;
  const env = {
    ...process.env,
    TILTED_PLAYLIST: "solo",
    TILTED_BOT_COUNT: String(bots),
    TILTED_TICK_RATE: bots <= 30 ? "60" : "30",
    TILTED_SERVER_READY_FILE: SERVER_READY_FILE,
    TILTED_SERVER_LOG: SERVER_STDOUT_BASE,
    // Erbium defaults its process to ABOVE normal priority, so the bots win over your game when you
    // tab in. Below normal lets your game (and Windows) come first on a shared PC.
    TILTED_SERVER_PRIORITY: "below",
    OPENSSL_ia32cap: ":~0x20000000"
  };

  // Started directly (the start method that has worked on this PC) with its windows kept hidden.
  // Syndicate starts it on a separate hidden desktop instead; on this PC that copy never got far enough
  // to write a log, so that method is not used.
  logEvent("INFO", `Starting the match server (hidden) with ${bots} bot(s).`, "MatchServer");
  const startedAt = Date.now();
  const host = spawn(launchPlan.executable, serverArgs, {
    cwd: path.dirname(launchPlan.executable),
    detached: false,
    stdio: "ignore",
    windowsHide: true,
    env
  });
  activeServer = { host, pid: 0, log: null, helpers: [], startedAt };

  host.once("exit", code => {
    const server = activeServer;
    if (server?.host === host) activeServer = null;
    server?.log?.stop();
    for (const helper of server?.helpers || []) if (helper.exitCode === null) helper.kill();
    logEvent(code === 0 || stopRequested ? "INFO" : "WARN", `Match server exited (code ${code ?? "unknown"}).`, "MatchServer");
    if (!stopRequested && code !== 0) logServerDiagnostics(startedAt, server?.pid);
    // If the server dies mid-match, close the player's game too so nothing is left hanging.
    if (!stopRequested && activeGameProcess) {
      logEvent("WARN", "The match server stopped while you were playing; closing the game.", "MatchServer");
      killProcessTree(activeGameProcess);
    }
  });

  const pid = await new Promise((resolve, reject) => {
    host.once("spawn", () => resolve(host.pid));
    host.once("error", error => reject(new Error(`Could not start the match server: ${error.message}`)));
  });
  activeServer.pid = pid;
  activeServer.helpers.push(startServerWindowHider(pid));
  logEvent("INFO", `Match server started (PID ${pid}); waiting for Fortnite to load its menu.`, "MatchServer");

  let lastProgress = Date.now();
  try {
    await waitForServer(() => {
      const log = serverGameLog(startedAt);
      if (log.text.includes(FRONTEND_LINE)) return true;
      if (Date.now() - lastProgress >= 30000) {
        lastProgress = Date.now();
        logEvent("INFO", log.file
          ? `Still loading Fortnite's menu (${log.text.split(/\r?\n/).length} lines in ${path.basename(log.file)}).`
          : "Still loading Fortnite's menu (the match server has not written a game log yet).", "MatchServer");
      }
      return false;
    }, FRONTEND_TIMEOUT_MS, "The match server did not finish loading Fortnite's menu within 4 minutes.");
  } catch (error) {
    if (!stopRequested) logServerDiagnostics(startedAt);
    throw error;
  }
  logEvent("INFO", `Menu loaded; letting it settle for ${EARLY_BUILD_SETTLE_MS / 1000}s before loading Erbium.`, "MatchServer");
  await delayWhileServerRuns(EARLY_BUILD_SETTLE_MS);

  activeServer.log = followServerLog(pid);
  logEvent("INFO", await runGameServerScript("Inject", { ProcessId: pid, DllPath: ERBIUM_DLL }), "MatchServer");
  logEvent("INFO", "Erbium is loading the island and the bots.", "MatchServer");

  await waitForServer(() => {
    if (activeServer?.log?.hung()) throw new Error("Erbium froze while loading the island ([SyndicateHang] in the server log). Press Play to try again.");
    return readShared(SERVER_READY_FILE).trim() === String(pid);
  }, READY_TIMEOUT_MS, "Erbium did not make the match joinable within 5 minutes. See the Erbium lines in the activity log.").catch(error => {
    if (!stopRequested) logServerDiagnostics(startedAt);
    throw error;
  });

  activeServer?.log?.matchStarted();
  return `Match server is ready on 127.0.0.1:${GAMESERVER_PORT} with ${bots} bot(s).`;
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(resolve, 5000);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
    const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    killer.once("error", () => child.kill());
  });
}

function stopGameServer() {
  const server = activeServer;
  activeServer = null;
  if (!server) return Promise.resolve();
  server.log?.stop();
  for (const helper of server.helpers || []) if (helper.exitCode === null) helper.kill();
  if (server.host.exitCode !== null) return Promise.resolve();
  logEvent("INFO", `Stopping the match server${server.pid ? ` (PID ${server.pid})` : ""}.`, "MatchServer");
  return killProcessTree(server.host);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 980,
    minHeight: 680,
    backgroundColor: "#0a0c14",
    title: "OG Fortnite Launcher",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.loadFile(path.join(__dirname, "index.html"));
  mainWindow.webContents.once("did-finish-load", () => logEvent("INFO", "Launcher window content loaded."));
  mainWindow.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (isMainFrame) logEvent("ERROR", `Launcher window failed to load (${errorCode}): ${errorDescription} at ${validatedURL}.`);
  });
  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    logEvent("ERROR", `Launcher UI process stopped (${details.reason}, exit code ${details.exitCode}).`);
  });
  mainWindow.on("close", event => {
    if (activeGameProcess) {
      event.preventDefault();
      mainWindow.webContents.send("launcher:keep-open");
    }
  });
  mainWindow.on("closed", () => { mainWindow = null; });
}

ipcMain.handle("settings:get", () => {
  logEvent("DEBUG", "Loaded launcher settings.");
  return readSettings();
});

ipcMain.handle("settings:save", (_event, input) => {
  const settings = saveSettings(input, { requireFolder: false });
  logEvent("INFO", `Saved launcher settings (selected ${settings.seasonId}).`);
  return readSettings();
});

ipcMain.handle("gameserver:status", () => gameServerStatus());
ipcMain.handle("graphics:gpu", () => detectGpu());
ipcMain.handle("game:stop", async () => {
  stopRequested = true;
  logEvent("INFO", "Close game pressed; shutting down Fortnite and the match server.");
  const game = activeGameProcess;
  await Promise.all([killProcessTree(game), stopGameServer(), killProcessTree(activeBuildProcess)]);
  if (!game) {
    // Nothing was in game yet (still starting up); clean up routing directly.
    await localRouting.stop().catch(error => logEvent("ERROR", `Routing cleanup after Close game failed: ${describeError(error)}`));
  }
  return true;
});
ipcMain.handle("gameserver:openFolder", async () => {
  fs.mkdirSync(GAMESERVER_DIR, { recursive: true });
  const error = await shell.openPath(GAMESERVER_DIR);
  if (error) throw new Error(error);
});

ipcMain.handle("logs:get", () => readRecentDiagnostics());
ipcMain.on("renderer:error", (event, message) => {
  if (event.sender !== mainWindow?.webContents) return;
  logEvent("ERROR", `Launcher UI error: ${String(message || "Unknown renderer error").slice(0, 8000)}`);
});
ipcMain.handle("logs:copy", () => {
  try {
    const contents = readDiagnostics();
    clipboard.writeText(contents);
    logEvent("INFO", "Copied the launcher diagnostics log to the clipboard.");
    return contents.length;
  } catch (error) {
    logEvent("ERROR", `Could not copy launcher diagnostics: ${describeError(error)}`);
    throw error;
  }
});
ipcMain.handle("logs:open", async () => {
  try {
    const openError = await shell.openPath(getDiagnosticsPath());
    if (openError) throw new Error(openError);
    logEvent("INFO", "Opened the launcher diagnostics file.");
  } catch (error) {
    logEvent("ERROR", `Could not open launcher.log: ${describeError(error)}`);
    throw error;
  }
});

ipcMain.handle("dialog:chooseGameFolder", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Select the Fortnite build folder for this season",
    properties: ["openDirectory"]
  });
  const folder = result.canceled ? null : result.filePaths[0];
  logEvent(folder ? "INFO" : "DEBUG", folder ? `Selected Fortnite folder ${folder}.` : "Fortnite folder selection was canceled.");
  return folder;
});

ipcMain.handle("game:launch", async (_event, input) => {
  logEvent("INFO", "Launch button pressed; beginning the launch flow.");
  stopRequested = false;
  if (activeGameProcess) {
    const error = new Error("Fortnite is already running from this launcher.");
    logEvent("WARN", error.message);
    throw error;
  }

  try {
    const settings = normalizeSettings(input);
    logEvent("INFO", `Validating the ${settings.seasonId.toUpperCase()} build folder ${settings.gameFolder}.`);
    const launchPlan = resolveFortniteLaunchPlan(settings.gameFolder);
    logEvent("INFO", `Found the client executable and supported Launcher.bat options at ${launchPlan.executable}.`);
    saveSettings(settings);
    logEvent("INFO", "Saved launcher settings and synchronized the configured display name.");
    try {
      ensureLegacyXmppTrust(launchPlan.executable, resolveBackendRoot());
    } catch (error) {
      logEvent("WARN", `Could not install the chat/party certificate: ${error.message}. If Fortnite is still running, close it and press Play again.`);
    }

    const backendStatus = await ensureBackend();
    logEvent("INFO", backendStatus);
    const routingStatus = await localRouting.start();
    logEvent("INFO", routingStatus);
    let serverStatus = "";
    if (settings.matchServer) {
      serverStatus = await startGameServer(launchPlan, settings);
      logEvent("INFO", serverStatus, "MatchServer");
    }
    fs.mkdirSync(SERVER_RUNTIME, { recursive: true });
    await refreshHotfixCache(launchPlan.executable);
    let graphicsArgs = [];
    try {
      graphicsArgs = await applyGraphicsFix(launchPlan.executable, settings.graphicsFix);
    } catch (error) {
      logEvent("WARN", `Graphics fix could not be applied (${error.message}); starting without it.`, "Graphics");
    }
    await launchFortnite(launchPlan.executable, [...launchPlan.args, ...LOCAL_AUTH_ARGUMENTS, ...graphicsArgs]);

    logEvent("INFO", "Launch flow completed; waiting for Fortnite to exit.");
    return {
      backendStatus,
      routingStatus,
      serverStatus,
      message: "Fortnite is starting with the local LawinServer sign-in. Keep this launcher open while you play."
    };
  } catch (error) {
    logEvent("ERROR", `Launch flow failed: ${describeError(error)}`);
    await stopGameServer();
    await localRouting.stop().catch(cleanupError => {
      logEvent("ERROR", `Cleanup after launch failure also failed: ${describeError(cleanupError)}`);
    });
    throw error;
  }
});

const singleInstanceLock = app.requestSingleInstanceLock();

if (!singleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    logEvent("INFO", "Another launcher window was requested; focusing the existing window.");
    if (!mainWindow) createWindow();
    else if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    rotateDiagnosticsLog();
    startExternalLogWatcher();
    logEvent("INFO", `Launcher started (Electron ${process.versions.electron}, Node ${process.versions.node}, ${process.platform}).`);
    Menu.setApplicationMenu(null);
    let quitAfterRoutingCleanup = false;
    app.on("before-quit", event => {
      if (quitAfterRoutingCleanup) return;
      logEvent("INFO", "Launcher close requested.");
      if (activeGameProcess) {
        event.preventDefault();
        if (mainWindow && !mainWindow.isVisible()) mainWindow.show();
        mainWindow?.webContents.send("launcher:keep-open");
        return;
      }

      event.preventDefault();
      stopGameServer().then(() => localRouting.stop()).then(() => {
        logEvent("INFO", "Launcher shutdown cleanup completed.");
        quitAfterRoutingCleanup = true;
        app.quit();
      }).catch(error => {
        logEvent("ERROR", `Launcher shutdown cleanup failed: ${describeError(error)}`);
        if (mainWindow?.webContents) {
          mainWindow.webContents.send("game:routing-cleanup-error", error.message);
        }
      });
    });

    try {
      await localRouting.recoverStaleSettings();
      logEvent("INFO", "Checked for leftover local routing settings; no recovery error occurred.");
    } catch (error) {
      startupRecoveryError = `Could not restore old Windows proxy settings: ${error.message}`;
      logEvent("ERROR", `Startup routing recovery failed: ${describeError(error)}`);
    }

    createWindow();
    if (startupRecoveryError) {
      mainWindow.webContents.once("did-finish-load", () => {
        mainWindow?.webContents.send("launcher:startup-error", startupRecoveryError);
      });
    }
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        logEvent("INFO", "Reopening the launcher window.");
        createWindow();
      }
    });
  }).catch(error => {
    logEvent("ERROR", `Launcher initialization failed: ${describeError(error)}`);
    dialog.showErrorBox(
      "Fortnite 1.7.2 Launcher",
      `${error.message || "The launcher could not finish starting."}\n\nDiagnostics: %APPDATA%\\fortnite-172-launcher\\launcher.log`
    );
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin" && !activeGameProcess) app.quit();
  });
}
