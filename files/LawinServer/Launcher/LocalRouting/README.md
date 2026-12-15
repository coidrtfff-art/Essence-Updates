# Local HTTPS proxy bundle

The mitmproxy subfolder contains the Windows x64 standalone tools from mitmproxy 12.3.1.

- Official archive: https://snapshots.mitmproxy.org/12.3.1/mitmproxy-12.3.1-windows-x86_64.zip
- SHA-256: 336c03e7215876af329f57c44b1b738cfb22cd29dc7cd4c0714f15c7648af829
- The launcher uses mitmdump.exe with addon.py; it does not run the interactive mitmproxy UI.

The launcher starts the proxy on loopback only for a Fortnite session, and removes the current-user CA trust it added after the game exits. It does not use mitmproxy's certificate-pin bypass options.
