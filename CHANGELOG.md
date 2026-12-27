# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [3.7.0] - 2026-12-27

### Added

- Give manually pinned applications an opt-in `pin_continuity` policy. Use `rename` to keep existing bindings when only positive name filters fail for the same node ID, or `verified` for eligible AnyTLS hostname replacements. Strict defaults are unchanged. See the [routing diagram and recovery guide](docs/jobs.md#subscription-updates-and-strict-bindings).
- Show binding reasons in the dashboard and APIs. Add a command palette, settings section navigation, reading progress and a back-to-top control.

### Changed

- Simplify the WebUI layout, add clearer status colors and replace native dropdowns, checkboxes and number spinners with keyboard-accessible controls.

### Fixed

- Keep subscription sources and refresh schedules in sync, handle additional subscription formats and protect existing listeners when a reload fails.
- Recheck target measurements before committing automatic failover and respect adaptive probe budgets across time boundaries.
- Protect settings drafts during partial load and save failures, clear stale status data and improve validation, navigation and mobile save controls.

## [3.6.1] - 2026-10-29

### Security

- Pin official builds to Go 1.26.10, including the `crypto/x509` GO-2026-6809 intermediate-certificate distrust fix. Rebuild existing binaries to receive the fix; Node.js and transport dependencies are unchanged.

### Fixed

- Persist opt-in application failover only after the alternate TCP connection succeeds. Failed alternates preserve the original binding, expiry, migration history and cooldown; strict bindings still never migrate automatically.
- Reserve alternate account capacity before dialing, share reservations across concurrent attempts for one binding, and fence late commits against manual migration, release/reacquire, bans and runtime handoffs. Close successful sockets whose commit is rejected; reservations are not persisted.
- Keep `/acquire` observational for existing bindings. Recoverable paused access includes `failover_available` and the existing proxy URL; update API clients that previously rejected every paused response. The bundled Python client accepts this hint while retaining explicit recovery on observed identity changes. Ordinary proxy clients require no changes.

## [3.5.0] - 2026-10-16

### Added

- Application-specific proxy access on the shared primary port: a unique application password selects the application and the proxy username identifies the account. Dedicated application Endpoints remain optional, and password rotation preserves existing account bindings.
- Permanent account bindings by default (`session_ttl: "0"`), durable restart recovery, per-application node capacity limits, and explicit binding migration/release controls. `max_accounts_per_node: 1` reserves one account per node within an application; exhausted capacity fails closed instead of reusing a full node.
- Application configuration and account-binding management in the refreshed WebUI, including shared-port credentials, optional dedicated access, permanent/paused status, capacity feedback and manual migration.

### Fixed

- Keep manual bans and unexpired cooldowns authoritative across healthy probes, successful existing connections, candidate preflight results and `fail_open`. A subsequent automatic blacklist no longer erases an active cooldown, and fail-open releases only automatic failure blacklists.
- Reject probe results started before a manual ban or release, including transaction-local candidate probes. Serialize administrative routing/monitor updates and mark manually banned nodes unavailable without changing permanent account bindings or enabling automatic migration.
- Preserve Clash VMess/Trojan `grpc-opts.grpc-service-name` through URI conversion into the outbound transport, including escaped characters. Existing cached imports need a subscription refresh or re-import. A corrected service name changes that node's stable identity; any binding to the old identity remains paused until explicitly migrated, never automatically reassigned.

### Changed

- Align compatible Go dependencies with upstream v3.2.0, including `x/net` v0.60.0, `x/crypto` v0.57.0, gRPC v1.83.2 and protobuf v1.36.11. Keep sing-box, gVisor and uTLS at their existing versions. Go 1.26.9 is intentional: Go 1.27 selects a new HTTP/2 implementation incompatible with sing-box v1.12.12's private transport reset hook.
- Pin official local, Docker and CI builds to Go 1.26.9 and Node.js 22.23.3, verify compiler versions in binary metadata and native runtime output, and record both toolchains in the build manifest. Add macOS arm64/amd64 targets to the unified build command without changing the Windows/Linux release asset names.

## [3.4.0] - 2026-09-22

### Added

- Scraping Jobs with pooled connections or durable pinned sessions, manual Profile selection or target-specific automatic benchmarking, and complete WebUI configuration and session management. Pinned sessions can use ordinary HTTP/SOCKS5 clients with a session ID in the proxy username.
- Optional Python Job client with isolated cookies, concurrency limits, timeouts, and explicit session recovery.
- Built-in Shadowsocks `obfs-http` and `obfs-tls` support, including simple-obfs/SIP003 aliases and Clash subscription options.
- Unified `npm run build` and `npm run build:release` commands shared by local builds, GitHub releases, and Docker, with full protocol capabilities, version metadata, checksums, and a build manifest.

### Fixed

- Honor per-node certificate verification settings for AnyTLS without an explicit `security=tls` parameter, and preserve explicit settings when importing subscriptions.
- Add `skip_cert_verify_mode`: `default` lets explicit node settings override the global default; `override` enforces the global setting. Both modes are configurable in the WebUI.
- Harden Job session persistence, selection caches, benchmark scheduling, settings validation, and recovery from failed or conflicting WebUI saves. Existing pinned sessions never silently move to another node.
- Replace historical node examples with reserved example domains and dummy credentials; exclude local environment and session files from build contexts.

## [3.3.2] - 2026-09-13

### Fixed

- Strip source-specific headers and referrers after cross-origin subscription redirects; reject HTTPS-to-HTTP redirects. Providers requiring headers at another origin should be configured with that destination URL directly.
- Preserve SSE flushing through authorization and audit middleware for batch probes.
- Preserve non-default ports and IPv6 brackets in both pool and candidate-preflight HTTP probes.
- Enforce subscription aggregate limits across source caches, selected refreshes, startup fallback, and final commits; bound concurrent result retention and stream restart-cache reads.
- Persist the entire Docker data directory so atomic config/cache replacement and runtime sidecars survive container replacement. Existing single-file mounts require the [documented migration](docs/docker-deployment.md).
- Make `start.sh` executable, build before replacing a running container, use private data permissions, and reject mistaken mounts without deleting data or generating an insecure fallback.

## [3.3.0] - 2026-08-04

### Changed
- Made adaptive probing the default for omitted `management.probe_mode` values, with bounded hourly and daily active-probe budgets

## [3.2.1] - 2026-08-03

### Fixed
- Made the traffic-log relative-path test platform-independent so the official Linux release runner validates the Windows binary build correctly

## [3.2.0] - 2026-08-03

### Added
- **Endpoint Manager**: Multiple named HTTP/SOCKS5 pool listeners with per-endpoint enablement, Profile binding, live status, and validated reloads
- **Composable Profile rules**: `ANY`, `MUST`, and `MUST_NOT` tag filters with match previews and rule-level diagnostics
- **Named subscription sources**: Independent enablement, refresh intervals, status, fallback reporting, masked URLs, and per-source refresh controls
- **Structured traffic history**: Optional asynchronous SQLite traffic log with connection latency, TTFB, transfer totals, retries, retention, and destination redaction
- **Secure first run**: Fresh starts generate a cryptographically random administrator password, persist it with the new loopback-only config, and print it once with a change warning
- **Named pool Profiles**: Precomputed region/protocol/source/name views with dynamic quality thresholds, selected through `base@profile` authentication
- **Access Assistant**: Administrator-only HTTP/SOCKS5 URI and curl generation with one-click copy controls
- **SQLite runtime state**: WAL-backed transactional health, blacklist/cooldown, monitor, and bounded target-latency persistence with one-time legacy YAML migration
- **Target-aware passive latency**: Successful real traffic feeds per-domain EWMA scheduling without additional probe traffic
- **Modular WebUI build**: Vite/TypeScript source modules and reproducible production assets embedded into the single executable
- **Log Rotation**: Configurable log file rotation with size limits, backup count, and compression
  - New `log` section in config with `output`, `file`, `max_size`, `max_backups`, `max_age`, `compress` options
  - Uses lumberjack for automatic log rotation
  - Defaults: 50MB max size, 3 backups, 7 days retention
- **WebUI Console**: Real-time log streaming in the dashboard
  - In-memory ring buffer captures last 1000 log lines
  - WebSocket-based live log streaming to browser
  - Console tab in WebUI for instant log viewing
- **AnyTLS Protocol**: Support for AnyTLS outbound protocol
  - Parse `anytls://` URIs from subscriptions
  - Full TLS configuration support
- **TUIC Protocol**: Support for TUIC outbound protocol
  - Parse `tuic://` URIs with UUID and password authentication
  - Congestion control and UDP relay mode configuration
  - Full TLS/ALPN support
- **Clash API Integration**: Embedded Clash API controller
  - Internal controller at `127.0.0.1:9092`
  - Enables Clash-compatible tooling integration

### Changed
- **Complete ProxyFleet identity migration**: Go module, command path, Docker service/image/paths, executable, Release asset, documentation, and local defaults now consistently use ProxyFleet
- **WebUI branding**: Snowman favicon and sidebar mark share one cache-versioned asset, with ProxyFleet application metadata in the embedded UI
- **Subscription Parsing**: Improved Clash YAML format detection
  - User-Agent changed to `clash-verge/v2.2.3` for better compatibility
  - YAML detection sample size increased from 200 to 16384 characters
  - Better support for modern proxy types (AnyTLS, TUIC) in Clash format
- **Docker Entrypoint**: Fixed bind-mount permission issues
  - Uses gosu for privilege dropping
  - Ensures proper file ownership for nodes.txt and logs

### Fixed
- Stale local executables serving the former Easy Proxies title and icon
- Mixed shell-script line endings that prevented the Docker entrypoint from parsing on Linux
- Docker nodes.txt permission denied on bind-mount
- VMess node name extraction from base64 payload
- Cross-platform file locking for Windows support

## [2.0.0] - 2025-01-XX

### Added
- SOCKS5 inbound protocol support via Mixed type
- Cross-platform file locking for Windows support
- GeoIP database auto-download and hot-reload
- Hysteria2 (hy2://) protocol support
- Comprehensive security and performance improvements

### Changed
- Major protocol, performance and UI overhaul
- Improved subscription parsing with better error handling
- Enhanced dashboard with real-time statistics

## [1.1.0] - 2024-12-XX

### Added
- GeoIP region routing and dashboard statistics
- Global skip_cert_verify option
- Node port assignment persistence across reloads
- ARM64 support for Docker image

### Fixed
- Hybrid mode export credentials
- Settings save permission issues
- Health check timing after node registration

## [1.0.0] - 2024-11-XX

### Added
- Initial release
- Pool, multi-port, and hybrid runtime modes
- Support for vmess, vless, trojan, ss, hysteria2, socks5, http protocols
- Subscription support (Base64/plain text/Clash YAML)
- Web dashboard with node management
- Automatic health checks and blacklist recovery
- Configurable DNS resolver
