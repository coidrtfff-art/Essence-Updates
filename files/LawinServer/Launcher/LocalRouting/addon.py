"""Send the local Fortnite build's Epic service API calls to LawinServer."""

from datetime import datetime, timezone
import os
import re

from mitmproxy import http

LOG_PATH = os.environ.get("LAWINSERVER_ROUTING_LOG")
# Where LawinServer runs: this PC, or a friend's PC when joining their server (OG launcher, Play with friends).
TARGET_HOST = (os.environ.get("LAWINSERVER_TARGET_HOST") or "127.0.0.1").strip() or "127.0.0.1"
TARGET_PORT = 3551
AUTH_DOMAINS = (
    "epicgames.com",
    "fortnite.com",
    "unrealengine.com",
    "unrealtournament.com",
    "api.epicgames.dev",
)
ROUTABLE_API_PREFIXES = (
    "/account/",
    "/auth/",
    "/epic/",
    "/fortnite/",
    "/eulatracking/",
    "/sdk/",
    "/launcher/",
)
AUTH_PATHS = (
    "/account/api/oauth/",
    "/account/api/public/account",
    "/account/api/epicdomains/",
    "/auth/v1/oauth/",
    "/epic/oauth/v2/",
    "/epic/id/v2/sdk/accounts",
    "/fortnite/api/version",
    # Matchmaking steps (Ready): logged so a stuck queue shows which step was reached.
    "/fortnite/api/matchmaking/",
    "/fortnite/api/game/v2/matchmaking",
    # Hotfix downloads (chat/party settings come from DefaultEngine.ini).
    "/fortnite/api/cloudstorage/system",
)


def log_line(message: str, level: str = "INFO") -> None:
    if not LOG_PATH:
        return
    try:
        timestamp = datetime.now(timezone.utc).isoformat()
        with open(LOG_PATH, "a", encoding="utf-8") as log_file:
            log_file.write(f"{timestamp} [{level}] [Routing] {message}\n")
    except OSError:
        pass


def safe_path(path: str) -> str:
    path = path.partition("?")[0]
    return re.sub(r"/[A-Za-z0-9._~-]{24,}(?=/|$)", "/<redacted>", path)


def safe_error(message: str) -> str:
    message = re.sub(r"\bBearer\s+[^\s,;]+", "Bearer <redacted>", message, flags=re.IGNORECASE)
    message = re.sub(r"[\"']?(?:access[_-]?token|refresh[_-]?token|authorization|password|secret|token|ticket|code)[\"']?\s*[:=]\s*[\"']?[^\"'\s,;]+", "credential=<redacted>", message, flags=re.IGNORECASE)
    message = re.sub(r"\baccount[_ ]?id\s*[:=]?\s*[A-Za-z0-9._-]+", "account id <redacted>", message, flags=re.IGNORECASE)
    message = re.sub(r"\?[^\s]+", "?<query-redacted>", message)
    message = re.sub(r"\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", "<jwt-redacted>", message)
    return message.replace("\r", " ").replace("\n", " ")

def request(flow: http.HTTPFlow) -> None:
    host = flow.request.pretty_host.lower().rstrip(".")
    matching_domain = next(
        (domain for domain in AUTH_DOMAINS if host == domain or host.endswith("." + domain)),
        None,
    )
    if matching_domain is None:
        return

    path = safe_path(flow.request.path)
    method = flow.request.method
    is_epic_domain = matching_domain == "epicgames.com"
    if not is_epic_domain and not any(path.startswith(prefix) for prefix in ROUTABLE_API_PREFIXES):
        return

    is_auth_request = any(path.startswith(prefix) for prefix in AUTH_PATHS)
    if is_auth_request:
        flow.metadata["lawin_route_log"] = (method, host, path)
        log_line(f"REQUEST {method} {host}{path}")

    # Keep the catalog endpoint on its normal service, matching the
    # LawinServer README's FiddlerScript example.
    if is_epic_domain and "/v1/item/" in flow.request.path:
        return

    flow.request.scheme = "http"
    flow.request.host = TARGET_HOST
    flow.request.port = TARGET_PORT
    flow.request.headers["Host"] = f"{TARGET_HOST}:{TARGET_PORT}"


def response(flow: http.HTTPFlow) -> None:
    route_log = flow.metadata.get("lawin_route_log")
    if route_log:
        method, host, path = route_log
        log_line(f"RESPONSE {method} {host}{path} {flow.response.status_code}")


def error(flow: http.HTTPFlow) -> None:
    route_log = flow.metadata.get("lawin_route_log")
    if route_log:
        method, host, path = route_log
        detail = safe_error(str(getattr(flow.error, "msg", "request failed"))) if flow.error else "request failed"
        log_line(f"{method} {host}{path}: {detail}", "ERROR")
