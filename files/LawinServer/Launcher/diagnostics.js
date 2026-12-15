const fs = require("fs");
const path = require("path");

function sanitizeLogText(value) {
  return String(value ?? "")
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, "$1 <redacted>")
    .replace(/\b(access[_-]?token|refresh[_-]?token|id[_-]?token|authorization[_-]?code|authorization|auth[_-]?password|password|exchange[_-]?code|client[_-]?secret|secret|token|ticket|set-cookie|cookie|code)([\s"']*[:=][\s"']*)[^\s"',&]+/gi, "$1$2<redacted>")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "<jwt-redacted>")
    .replace(/\?[^\s"'<>]*/g, "?<query-redacted>")
    .replace(/\baccount[_ ]?id\s*[:=]?\s*[A-Za-z0-9._-]+/gi, "account id <redacted>")
    .replace(/([A-Z]:\\Users\\)[^\\/\s]+/gi, "$1<user>")
    .replace(/[\r\n]+/g, " | ")
    .trim();
}

function appendLog(filePath, level, source, message) {
  const line = `${new Date().toISOString()} [${String(level).toUpperCase()}] [${sanitizeLogText(source)}] ${sanitizeLogText(message)}\r\n`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, line, "utf8");
  return line;
}

module.exports = { appendLog, sanitizeLogText };
