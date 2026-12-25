# Changelog

All notable changes to Octopus Energy Live are documented here.

The project follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.6.6-beta.1] - 2026-12-25

### Changed

- Keep the last valid electricity power through brief telemetry gaps. Clear Matter power five minutes after the sample timestamp, even when REST fails or a poll is delayed.
- Log isolated electricity misses at debug level. Warn on the second consecutive miss and report recovery once.
- Treat insufficient gas samples during the first 90 minutes after UK midnight as informational. REST fallback continues.
- Distinguish missing samples, stale data, rate limiting, local request limits and API failures without logging raw telemetry errors.

## [0.6.5] - 2026-12-21

### Fixed

- Verify meter readings against Homebridge's Matter state where supported. This checks the bridge, not what Apple Home displays.
- Update the two gas outlets independently and show recovery instructions in settings for a Gas Used Today tile that only shows On.
- Check half-hour readings for gaps and duplicates, preserve live electricity watts when a daily total is unavailable, and reduce repeated log messages.
- Honour Octopus retry delays and keep REST available when GraphQL requests are rate limited.

### Changed

- Update the development and test environment to Homebridge 2.6.0 and add automated checks for older Homebridge APIs and Homebridge UI 5.31.0.
- No runtime changes from beta.1. Existing settings and accessory IDs are unchanged. Homebridge 2.6.0 requires Node.js 22.20+ on the 22.x line, or Node.js 24 or 26.

## [0.6.5-beta.1] - 2026-12-20

### Changed

- Check Matter power and energy readings against Homebridge where supported. This checks the bridge, not the Apple Home display.
- Update Gas Meter and Gas Used Today independently. A failed outlet retries on the next poll without stopping the other outlet or HAP.
- Added a guided recovery checklist in settings for a Gas Used Today tile showing only On. No accessory is removed automatically by the checklist.
- Respect Octopus Retry-After responses and pause requests after server errors. Keep REST available during GraphQL throttling.
- Move repeated unchanged gas summaries and repeated electricity fallback warnings to debug logging.
- Check half-hour readings for gaps, duplicates and inconsistent totals. Preserve live electricity watts when daily consumption is unavailable.

## [0.6.4] - 2026-12-20

### Fixed

- Reset daily gas usage at UK midnight, reject invalid or stale gas readings and preserve the cumulative register during a daily reset.
- Keep electricity polling within the telemetry budget. A 30-second setting now runs every 35 seconds, or every 60 seconds with Home Mini gas telemetry.
- Limit response sizes and apply timeouts while reading Octopus responses.

### Upgrade notes

- Node.js 22 users need 22.12 or newer. Node.js 24 and 26 remain supported.
- No settings changes are needed from v0.6.3. This release retains beta.4's original Gas Used Today display. If a tile shows only On despite a positive reading, see the README recovery steps.

## [0.6.4-beta.4] - 2026-12-16

### Changed

- Removed experimental gas naming because Apple Home could keep showing yesterday's reading.
- If you enabled dynamic names in beta.2 or beta.3, the original **Gas Used Today** outlet replaces the experimental tile. Check its room, scenes and automations. Apple Home may include the displayed value in electricity totals. Turn off **Show Gas Used Today in Apple Home** if you rely on those totals.
- Kept beta.1's gas reading checks, UK midnight reset, polling limits and Octopus API safeguards. No settings changes are needed for v0.6.3 users.

## [0.6.4-beta.3] - 2026-12-16

### Fixed

- Experimental gas names now update both the registered Homebridge name and the Matter label at startup, on reading changes and at UK midnight.
- Shortened names to **Gas 13.17 kWh**. The plugin checks the Matter label and retries once if needed. Apple Home may still retain a previous name.
- Existing beta.2 users can leave the option enabled. The default power display is unchanged.

## [0.6.4-beta.2] - 2026-12-15

### Added

- Optional **Show kWh in the accessory name** under Gas → Apple Home. The daily outlet can now report a label such as **Gas Today 13.17 kWh** without sending electrical power or energy measurements.
- Existing installations keep the power display unless you opt in. Switching modes replaces the daily outlet, so check its room and automations. The electricity meter is unchanged.
- Apple Home may cache the label. Leave the accessory name unedited and check it after gas usage changes and at UK midnight. Disable the experiment to return to the previous display.

## [0.6.4-beta.1] - 2026-12-15

### Fixed

- Reject missing, blank, negative or out-of-date gas register readings. Fall back to REST when Home Mini data is insufficient and label delayed readings in settings.
- Reset daily gas usage at UK midnight, including after a restart or failed poll. Preserve cumulative energy and existing accessory IDs.
- Prevent the default electricity schedule from exhausting the hourly telemetry budget. Existing 30-second settings now run at 35 seconds, or 60 seconds when gas telemetry is enabled.
- Bound Octopus response sizes and keep timeouts active while reading response bodies.

### Changed

- Require Node.js 22.12 or later on the 22.x line. Node.js 24 and 26 remain supported.
- Updated three development dependencies to address npm advisories.

## [0.6.3] - 2026-12-15

### Changed

- Find **Show Gas Used Today in Apple Home** directly on the Gas tab. The original Gas Meter outlet and its daily energy setting are now under Advanced.
- Your settings and accessory IDs stay the same. To keep just the daily gas tile, leave Gas Used Today enabled, turn off both Advanced gas outlet options, save and restart the child bridge.
- Gas Used Today displays daily kWh in Apple Home's kW field. This is not live power and may affect electricity totals.

The plugin code and configuration schema are unchanged from v0.6.3-beta.1.

## [0.6.3-beta.1] - 2026-12-14

### Changed

- Gas Used Today now has its own visible Apple Home section on the Gas tab. The original Gas Meter outlet and its periodic energy option are under Advanced.
- Existing settings and accessory IDs stay unchanged. To remove the extra socket that only shows On, keep Gas Used Today enabled, turn off both Advanced gas outlet options, save and restart the child bridge.
- Gas Used Today still displays daily kWh using Apple Home's power field. This is not live power and can affect electricity totals.

## [0.6.2] - 2026-11-30

### Added

- Promoted the tested configuration-page connection diagnostics, per-meter reading status and opt-in current tariff prices from the 0.6.2 betas to stable.
- Connection results mask meter identifiers and hide raw provider errors. Status distinguishes successful fetch time from source reading time and Home Mini from delayed REST data.
- Tariff information covers current account agreements, VAT-inclusive rates and standing charges, payment methods and separate Economy 7 day/night prices. Tariff checks are on demand and do not change accessory data.

### Fixed

- Explicitly clear cached live power after Matter registration and reassert the read-only meter's On state. Preserve lifetime energy registers and the opt-in daily-gas display proxy.
- Reject Matter Off/Toggle commands with an appropriate status instead of trying to undo them inside a handler that Homebridge subsequently overrides. Apple Home may report a command error when users try to switch off a meter; readings continue normally.
- Retain beta safeguards: reject invalid/stale electricity telemetry, preserve lifetime electricity energy through REST fallback and mark fallback power unavailable rather than labelling interval averages as live demand.

### Compatibility

- Development and regression checks target Homebridge 2.5.1. Existing accessory IDs, meter settings, tabs and child-bridge configuration remain unchanged; no cache clearing or re-pairing is required.
- The beta was reported stable in the maintainer's Homebridge/Apple Home setup for over 24 hours. This does not replace checking the new restart and read-only command fixes on installation.
- Requests use the documented Kraken API host with the existing telemetry budget and throttling backoff. Experimental gas telemetry and daily-gas power-display proxies remain opt-in; gas calculations are unchanged.

## [0.6.2-beta.2] - 2026-11-28

### Added

- Configuration-page REST connection tests with masked meter identifiers and sanitised diagnostics. Live telemetry and Apple Home delivery are not inferred from REST success.
- Per-meter runtime status: last successful fetch, source reading timestamp, last attempt, and Home Mini or REST source. Old polling status is identified separately from delayed source readings.
- Opt-in, on-demand current tariff prices from active Octopus account agreements, including import/export electricity and gas, VAT-inclusive standing charges, and separate Economy 7 rates. Prices remain informational and do not alter accessory data.
- Custom UI preserving the existing tabbed schema, multiple configurations, hidden settings and bridge identity.

### Notes

- Beta only. Existing meter IDs, polling cadence and gas calculations are unchanged. No cache clearing or re-pairing is required.
- Connection and tariff checks have a 60-second per-action cooldown within the settings session. They do not request Home Mini telemetry.
- Requires on-device testing after deployment. This release does not promise Apple Home delivery from successful API diagnostics.

## [0.6.2-beta.1] - 2026-11-28

### Changed

- Migrated REST and GraphQL requests to the documented api.oegb-kraken.energy host. Existing credentials and configuration keys are retained.
- Limited combined electricity/gas telemetry to 110 requests per rolling hour per plugin instance, including retries. Rate-limit responses pause telemetry for one hour while REST fallback remains available.
- Matter active power is unavailable during REST fallback, on failed refreshes, and at startup until fresh live telemetry arrives. REST interval averages are not presented as live power.

### Fixed

- Reject electricity telemetry with invalid timestamps, timestamps more than one minute in the future, or readings older than five minutes.
- Validate and normalise smart-meter EUI64 overrides and reject null/empty numeric telemetry rather than treating it as zero.
- Preserve the last confirmed lifetime electricity register through fallback. Daily REST totals no longer replace Matter cumulative energy. Until a lifetime register is available, cumulative energy remains at its initial value.
- Log the actual electricity source and avoid reporting successful daily-gas Matter publication after a failed update.

### Notes

- Beta only. Accessory UUIDs and configuration paths are unchanged. No cache clearing or re-pairing is intended.
- Gas calculations remain experimental and unchanged pending representative API samples. Daily gas power-display proxies remain opt-in, not real gas power.
- The request budget cannot account for Home Assistant or other apps sharing the same Octopus user. Backoff responds to provider throttling.
- Requires live beta testing of authentication, fallback/recovery, and a full UK-day gas comparison before stable release.

## [0.6.1] - 2026-09-15

### Added

- Added a branded Homebridge configuration header using the plugin logo, Octopus-pink title text, and a dark-purple background.

### Changed

- Reorganised the configuration screen into **Account Info**, **Electricity**, and **Gas** tabs.
- Kept required electricity and gas meter details visible while placing live-data overrides, optional export configuration, and experimental Matter options in expandable sections.
- Updated the development and compatibility-test baseline to Homebridge 2.4.0, Homebridge UI 5.29.0, and Node.js 24.21.0.
- Updated the Node.js type definitions and migrated the lint toolchain to the current ESLint flat-config format.

### Fixed

- Explicitly bound MPAN, MPRN, meter-serial, credential, polling, and optional-setting controls to their existing configuration paths so the tabbed UI retains current values.
- Retained the original network error as the cause of an Octopus API timeout, improving diagnostics without changing retry or polling behaviour.

### Compatibility

- Existing configuration keys, values, accessory UUIDs, cached accessories, Matter endpoint identities, polling intervals, and HomeKit services remain unchanged.
- Electricity remains required. Gas and electricity export remain optional and retain their previous defaults.
- Revalidated the Octopus REST consumption endpoints, Kraken authentication, Home Mini `smartMeterTelemetry` query, ESME/GSME identifiers, and telemetry rate limit against the current Octopus API documentation.

## [0.6.0-beta.2] - 2026-09-15

### Changed

- Kept required electricity and gas meter details visible while placing live-data overrides, export configuration, and experimental Matter options in expandable sections.
- Added a branded configuration header using the plugin logo, Octopus-pink title text, and a dark-purple background.

### Fixed

- Explicitly declared the nested MPAN, MPRN, and meter-serial controls so Homebridge UI renders and retains every existing meter value in the tabbed configuration screen.

### Compatibility

- Uses the existing configuration paths without migration. API credentials, account number, meter identifiers, accessory names, polling settings, and enabled options remain unchanged.

## [0.6.0-beta.1] - 2026-09-15

### Changed

- Reorganised the Homebridge configuration screen into **Account Info**, **Electricity**, and **Gas** tabs.
- Kept electricity import and export controls together, with optional gas settings isolated on their own tab.
- Updated the development and compatibility-test baseline to Homebridge 2.4.0.
- Updated the Node.js type definitions and lint toolchain used by contributors and GitHub Actions.
- Migrated lint configuration to the current ESLint flat-config format.

### Fixed

- Retained the original network error as the cause of an Octopus API timeout, improving diagnostics without changing retry or polling behaviour.

### Compatibility

- The tabbed configuration screen changes layout only. Existing configuration keys, values, accessory UUIDs, cached accessories, and Matter endpoint identities remain unchanged.
- Electricity remains required. Gas and electricity export remain optional and retain their previous defaults.
- Verified the plugin with Homebridge 2.4.0, Homebridge UI 5.29.0, and Node.js 24.21.0.
- Revalidated the REST consumption endpoints, Kraken authentication, Home Mini `smartMeterTelemetry` query, ESME/GSME identifiers, and the documented 125-request-per-user hourly telemetry limit against the current Octopus Energy API documentation.
- Polling intervals and HomeKit services remain unchanged.

## [0.5.0] - 2026-08-24

### Added

- Added optional gas-meter support using an MPRN and meter serial, with automatic SMETS1 kWh or SMETS2 cubic-metre detection and conversion to kWh.
- Added opt-in Home Mini GSME telemetry for gas, including automatic device discovery, REST fallback, and a current UK-day consumption total.
- Added opt-in experimental Matter gas endpoints, standards-based periodic energy for today's gas usage, and a separate **Gas Used Today** display accessory.
- Added configurable REST gas polling, bounded Octopus API requests, shared authentication and telemetry requests, and expanded Node.js 22, 24, and 26 validation.

### Changed

- Renamed the settings section to **Electricity Meter** while retaining the existing `import` configuration key and accessory identities.
- Updated the development baseline to Homebridge 2.3.1 and `@types/node` 26.2.0; Homebridge remains a development-only dependency.
- Updated the continuous-integration and publishing workflows to the current `actions/checkout` and `actions/setup-node` v7 releases.
- Electricity import, optional export, and enabled gas endpoints use bridged Matter outlet profiles with electrical measurement clusters.
- GitHub publishing now uses the stable `latest` npm tag for this release and creates complete GitHub release notes from this changelog section.

### Fixed

- Preserved valid Matter energy timestamps and monotonic cumulative gas energy across delayed intervals and midnight resets.
- Prevented duplicate custom services, stale electricity/export accessories after configuration changes, and overlapping polling requests.
- Isolated Matter registration and state-update failures so HAP accessories and Octopus polling continue operating.
- Correctly includes usage reported in the first Home Mini gas telemetry sample of a UK day, including across daylight-saving changes.
- Cancels delayed polling startup during shutdown and bounds invalid or negative energy values before publishing them.

### Compatibility

- Existing `0.4.x` and `0.5.0-beta.x` configurations, HAP accessory UUIDs, current Matter profile identities, and cached cumulative readings remain compatible. Enabling or disabling an experimental gas profile intentionally replaces only that gas Matter endpoint.
- All gas-to-Matter options remain disabled by default because Matter does not define a native gas-meter device type. Existing users only receive new gas endpoints when they explicitly enable those settings.
- The **Gas Used Today** active-power display remains an explicitly labelled opt-in proxy; it is not instantaneous gas demand and Apple Home may include it in electrical summaries.

## [0.5.0-beta.7] - 2026-08-14

### Fixed

- Include usage reported by the first Home Mini gas telemetry sample of the UK day when calculating **Gas Used Today**. This fixes a `0.000 kWh` total when the first returned sample already contains the day's first gas interval.
- Use UK local midnight consistently for the REST gas-reading period and its Matter daily-energy timestamps, including during British Summer Time.

### Compatibility

- Existing configuration, cached accessories, Matter endpoint identities, and cumulative gas tracking remain unchanged.
- The latest gas interval may still be zero when no gas was used in the most recent five-minute sample; the separate daily total now retains earlier usage correctly.

## [0.5.0-beta.6] - 2026-08-14

### Added

- Added an opt-in separate Matter accessory named **Gas Used Today**. It publishes the current UK-day gas total through Matter periodic energy and updates on each successful gas refresh.
- Added an explicit Apple Home display proxy on that accessory: the daily kWh number is mapped to active kW so `1.62 kWh` appears as `1.62 kW`. The setting warns that this is not instantaneous gas demand and may affect electrical summaries.

### Compatibility

- The new accessory is disabled by default and uses its own stable UUID, so existing electricity and gas endpoints are unchanged.
- Lifetime gas energy remains monotonic; only the standards-based periodic value resets at UK midnight.

## [0.5.0-beta.5] - 2026-08-14

### Fixed

- Abort Octopus GraphQL, authentication, and REST requests after 20 seconds so a stalled network request cannot silently stop gas updates forever.
- Coalesce concurrent Kraken token requests from electricity and gas polling instead of starting duplicate authentication requests.

### Added

- Log when meter polling starts and explicitly report the 30-minute Home Mini gas refresh schedule, making it possible to distinguish a timer problem from a network request problem.

## [0.5.0-beta.4] - 2026-08-13

### Fixed

- Stop presenting a delayed five-minute gas interval as if it were instantaneous power. The gas outlet retains its power-measurement capability for Apple Home classification but reports power as unavailable.

### Changed

- Refresh Home Mini gas telemetry every 30 minutes and publish the current daily consumption through Matter's periodic energy measurement.

### Notes

- Apple Home controls whether it displays Matter periodic energy on an accessory screen. The plugin does not mislabel daily kWh as watts to force it into the outlet subtitle.

## [0.5.0-beta.3] - 2026-08-13

### Changed

- Telemetry-enabled gas outlets now publish `ElectricalPowerMeasurement.activePower` alongside cumulative and periodic energy. This gives Apple Home the complete power-plus-energy outlet profile used by energy-monitoring accessories.
- Give the telemetry-enabled gas profile a new Matter endpoint identity so an existing cached energy-only endpoint cannot prevent Homebridge from installing the power measurement cluster.

### Fixed

- Preserve an already-converted Home Mini daily gas value when restoring Matter state instead of converting it from cubic metres a second time.

### Notes

- Gas used so far today remains published as the standards-based `ElectricalEnergyMeasurement.periodicEnergyImported` value. Apple Home ultimately controls whether and where it displays that value.

## [0.5.0-beta.2] - 2026-08-13

### Added

- Added opt-in Home Mini gas telemetry using the GSME device ID discovered from the Octopus GraphQL account data.
- Added an optional GSME EUI64 override for accounts where automatic gas-device discovery is unavailable.

### Changed

- Calculate today's experimental gas value from the Home Mini's cumulative telemetry register, while retaining the official half-hourly REST API as an automatic fallback.
- Cache live telemetry separately for each physical meter and limit electricity polling to 60 seconds when gas telemetry is enabled, keeping combined requests within Octopus's documented user rate limit.

### Notes

- Home Mini gas telemetry remains opt-in while it is validated across SMETS1 and SMETS2 installations. Existing configurations continue using REST without any behaviour change.

## [0.5.0-beta.1] - 2026-08-13

### Fixed

- Calculate gas used today from UK local midnight rather than UTC midnight, including the first BST hour of the day.
- Refresh the Matter periodic daily gas measurement on every successful gas check, even when Octopus has not changed the latest interval timestamp.

## [0.5.0-beta.0] - 2026-08-13

### Added

- Added an opt-in **Show Today's Usage in Matter (Beta)** gas setting. It publishes today's gas consumption using Matter's standards-based `PeriodicEnergyImported` measurement while retaining the monotonic cumulative reading.
- Added a configurable gas refresh interval from 5 to 30 minutes, defaulting to 5 minutes, so newly published half-hour readings are discovered sooner.

### Changed

- Gas Matter state is updated only when Octopus publishes a newer interval, avoiding duplicate energy events during the more frequent checks.
- Beta package versions are published with npm's `beta` distribution tag and marked as GitHub prereleases, leaving the stable `latest` release untouched.

### Notes

- Apple Home controls how Matter periodic energy is presented and may not surface today's gas value in its interface.
- Enabling the daily Matter option creates a new gas endpoint profile so existing stable endpoints and caches are not mutated in place.

## [0.4.3] - 2026-08-11

### Added

- Added a Matter profile diagnostic at registration showing the outlet and electrical-sensor device types, measurement cluster IDs, and energy direction without logging meter credentials.
- Added the maintainer's PayPal funding metadata so Homebridge can display its donation heart.

### Documentation

- Documented **Disable IPv4 (Matter)** as an optional child bridge stability setting, including when to revert it.
- Clarified that Homebridge assigns bridged endpoint numbers and adds Power Topology (`0x009C`) with Tree Topology during registration.

## [0.4.2] - 2026-08-09

### Added

- Added Node.js 26 to the supported runtime range and continuous-integration test matrix.

### Changed

- Updated the development and test baseline to Homebridge 2.3.0.
- Declared Homebridge only as a development dependency, as required by the Homebridge plugin verification checks.
- GitHub Releases now contain the matching version's complete changelog section, so Homebridge displays the actual release notes during updates.
- Prevented Dependabot from combining incompatible major versions of TypeScript, ESLint, and TypeScript ESLint in automated dependency updates.

## [0.4.1] - 2026-08-03

### Fixed

- Restored cached custom electricity and gas meter services by UUID instead of treating their UUID as a display name, preventing duplicate-service failures after the first v0.4.0 restart.

## [0.4.0] - 2026-08-03

### Added

- Added an opt-in **Experimental Matter Outlet** setting for gas. It is disabled by default because Matter and Homebridge do not currently expose a native gas-meter device type.
- Added normal-level gas refresh messages showing the latest interval, today's total, and the locally tracked cumulative total.

### Changed

- Track gas energy monotonically across newly published half-hour intervals before sending it to Matter, instead of using a daily total that resets at midnight.
- Moved electricity and gas compatibility characteristics onto dedicated custom HomeKit meter services.
- Documented that one setup code commissions the complete Matter child bridge and that Apple Home's Energy Summary is not populated automatically from arbitrary Matter measurement clusters.

### Fixed

- Removed Homebridge warnings caused by adding custom electricity and gas characteristics directly to an Outlet service.
- Removed a duplicated classic HomeKit accessory registration call.
- Stopped presenting the experimental gas outlet as native gas support.

## [0.3.2] - 2026-08-01

### Fixed

- Re-registered cached Matter outlets on every Homebridge startup instead of attempting to update endpoints that were not registered in the current session.
- Submitted all meter outlets in one Matter registration batch, preventing concurrent parts-list notifications from competing for the same Matter state lock.

## [0.3.1] - 2026-08-01

### Fixed

- Registered electricity import, electricity export, and gas as Matter outlets so Apple Home presents them consistently.
- Migrated electricity meters to new Matter outlet identities instead of retaining the cached electrical-sensor device type.
- Allowed the gas outlet to register when Octopus unit auto-detection fails, using SMETS2 cubic metres as a documented fallback.

## [0.3.0] - 2026-08-01

### Added

- Published the optional gas meter to Matter as an outlet with cumulative energy usage for Apple Home.

### Changed

- Gas consumption is now exposed in kWh. Native cubic-metre readings are converted using the standard UK volume correction and calorific-value formula.

### Fixed

- Included `CHANGELOG.md` in the published npm package so Homebridge can display release notes.

## [0.2.0] - 2026-07-31

### Added

- Optional gas meter support using the official MPRN and meter serial REST endpoint.
- Automatic gas unit detection from authenticated Octopus account data, with a manual unit override.
- Latest half-hour gas consumption and the current day's total through classic HomeKit custom characteristics.

### Changed

- Renamed the Import Meter settings section to Electricity Meter without changing its internal config key or cached accessory identity.
- Gas polling is fixed at 30 minutes to match the source data interval.

### Fixed

- Prevented Matter validation failures when REST fallback data is delayed and its latest interval predates the current daily total period.

## [0.1.0] - 2026-07-31

### Added

- Live electricity demand from compatible Octopus Home Mini telemetry.
- Automatic Home Mini electricity meter discovery through the Octopus GraphQL API.
- Matter electrical power and cumulative energy sensors for Apple Home.
- Import and optional export meter support.
- Half-hourly REST consumption fallback when live telemetry is unavailable.
- Eve power and total-consumption characteristics for classic HomeKit apps.
- Homebridge Settings GUI configuration schema.
- Node.js 22 and 24 continuous integration and unit tests.

[0.1.0]: https://github.com/Ai-Lampy/homebridge-octopus-energy-live/releases/tag/v0.1.0
[0.2.0]: https://github.com/Ai-Lampy/homebridge-octopus-energy-live/compare/v0.1.0...v0.2.0
[0.3.0]: https://github.com/Ai-Lampy/homebridge-octopus-energy-live/compare/v0.2.0...v0.3.0
[0.3.1]: https://github.com/Ai-Lampy/homebridge-octopus-energy-live/compare/v0.3.0...v0.3.1
[0.3.2]: https://github.com/Ai-Lampy/homebridge-octopus-energy-live/compare/v0.3.1...v0.3.2
[0.4.0]: https://github.com/Ai-Lampy/homebridge-octopus-energy-live/compare/v0.3.2...v0.4.0
[0.4.1]: https://github.com/Ai-Lampy/homebridge-octopus-energy-live/compare/v0.4.0...v0.4.1
[0.4.2]: https://github.com/Ai-Lampy/homebridge-octopus-energy-live/compare/v0.4.1...v0.4.2
[0.4.3]: https://github.com/Ai-Lampy/homebridge-octopus-energy-live/compare/v0.4.2...v0.4.3
[0.5.0]: https://github.com/Ai-Lampy/homebridge-octopus-energy-live/compare/v0.4.3...v0.5.0
[0.6.0-beta.1]: https://github.com/Ai-Lampy/homebridge-octopus-energy-live/compare/v0.5.0...v0.6.0-beta.1
[0.6.0-beta.2]: https://github.com/Ai-Lampy/homebridge-octopus-energy-live/compare/v0.6.0-beta.1...v0.6.0-beta.2
[0.6.1]: https://github.com/Ai-Lampy/homebridge-octopus-energy-live/compare/v0.5.0...v0.6.1
[0.5.0-beta.0]: https://github.com/Ai-Lampy/homebridge-octopus-energy-live/compare/v0.4.3...v0.5.0-beta.0
[0.5.0-beta.1]: https://github.com/Ai-Lampy/homebridge-octopus-energy-live/compare/v0.5.0-beta.0...v0.5.0-beta.1
[0.5.0-beta.2]: https://github.com/Ai-Lampy/homebridge-octopus-energy-live/compare/v0.5.0-beta.1...v0.5.0-beta.2
[0.5.0-beta.3]: https://github.com/Ai-Lampy/homebridge-octopus-energy-live/compare/v0.5.0-beta.2...v0.5.0-beta.3
[0.5.0-beta.4]: https://github.com/Ai-Lampy/homebridge-octopus-energy-live/compare/v0.5.0-beta.3...v0.5.0-beta.4
[0.5.0-beta.5]: https://github.com/Ai-Lampy/homebridge-octopus-energy-live/compare/v0.5.0-beta.4...v0.5.0-beta.5
[0.5.0-beta.6]: https://github.com/Ai-Lampy/homebridge-octopus-energy-live/compare/v0.5.0-beta.5...v0.5.0-beta.6
[0.5.0-beta.7]: https://github.com/Ai-Lampy/homebridge-octopus-energy-live/compare/v0.5.0-beta.6...v0.5.0-beta.7
