# AdGuard VPN CLI v1.8.3 output

What the CLI printed on a Steam Deck (SteamOS 3, 2026-12-06), run as the plugin
runs it (`LANG=C.UTF-8`, `TERM=dumb`, `NO_COLOR=1`), for `tests/test_cli_output.py`.
The tests clean each file as `run_cli` does (colour codes and carriage returns
removed) before parsing it.

| File | Command | Exit code | Source |
|---|---|---|---|
| `status-connected.txt` | `status` | 0 | captured, connected to Seoul in TUN mode |
| `status-disconnected.txt` | `status` | 0 | captured |
| `status-logged-out.txt` | `status` | 11 | captured with an empty data folder |
| `license-premium.txt` | `license` | 0 | captured |
| `license-free.txt` | `license` | 0 | **made**: `license-premium.txt` with `FREE` and without the device and subscription lines; no free account was at hand |
| `license-logged-out.txt` | `license` | 11 | captured with an empty data folder |
| `list-locations.txt` | `list-locations` | 0 | captured |
| `list-locations-logged-out.txt` | `list-locations` | 11 | captured with an empty data folder |

Changed from what was captured:

- The account email is `user@example.com`. The capture's redaction also took the
  `ESC[1m` (bold) in front of it, which is put back as the CLI prints it around
  the tier.
- The subscription end date is `2030-01-01`.
- The CLI's path in the logged-out files is the plugin's copy,
  `/run/decky-adguard-vpn/adguardvpn-cli`.
