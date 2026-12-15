const util = require("util");
const { appendLog, sanitizeLogText } = require("./diagnostics");

const logPath = process.env.LAWIN_LAUNCHER_LOG;

function write(level, values) {
  if (!logPath) return;
  try {
    const message = sanitizeLogText(util.format(...values));
    const outputLevel = level === "INFO" && /\b(ERROR|FAILED|EXCEPTION)\b/i.test(message) ? "ERROR" : level;
    appendLog(logPath, outputLevel, "LawinServer", message);
  } catch {}
}

for (const [method, level] of [["log", "INFO"], ["info", "INFO"], ["warn", "WARN"], ["error", "ERROR"], ["debug", "DEBUG"]]) {
  console[method] = (...values) => write(level, values);
}

process.on("uncaughtExceptionMonitor", error => write("ERROR", [error?.stack || error]));
