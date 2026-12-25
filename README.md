<p align="center">
  <img src="https://raw.githubusercontent.com/Ai-Lampy/homebridge-octopus-energy-live/main/assets/plugin-icon.png" width="112" alt="Octopus Energy Live">
</p>

<h1 align="center">Octopus Energy Live for Homebridge</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/homebridge-octopus-energy-live"><img alt="npm version" src="https://img.shields.io/npm/v/homebridge-octopus-energy-live?logo=npm"></a>
  <a href="https://www.npmjs.com/package/homebridge-octopus-energy-live"><img alt="Total npm downloads" src="https://img.shields.io/npm/dt/homebridge-octopus-energy-live?label=downloads&amp;color=brightgreen"></a>
  <a href="https://github.com/homebridge/homebridge/wiki/Verified-Plugins"><img alt="Verified by Homebridge" src="https://img.shields.io/badge/homebridge-verified-491F59?logo=homebridge&amp;logoColor=white"></a>
</p>

See how much electricity your home is using in Apple Home. Octopus Energy Live reads your Octopus Energy account through Homebridge and presents each electricity meter as a read-only Matter outlet.

**Live watts require an Octopus Home Mini or compatible telemetry source.** Without one, the plugin can still retrieve half-hourly consumption, but it won't present those readings as live power in Apple Home.

[Installation](#installation) · [Configuration](#configuration) · [Troubleshooting](#troubleshooting) · [Release notes](https://github.com/Ai-Lampy/homebridge-octopus-energy-live/blob/main/CHANGELOG.md)

## Features

- **Electricity:** View live import power in W or kW, with a separate optional outlet for electricity exported to the grid.
- **Gas:** Track half-hourly usage and today's total in kWh. Apple Home display options are experimental.
- **Diagnostics:** Test your account and meter access, check when readings last arrived and see which data source each meter uses.
- **Tariffs:** Look up published electricity and gas prices, including standing charges, from the plugin settings.

## Requirements

- An Octopus Energy API key, electricity **MPAN** and electricity meter serial number. Find these in your [Octopus account](https://octopus.energy/dashboard/new/accounts/personal-details/api-access/) and on your bill.
- Your Octopus account number for automatic Home Mini discovery and tariff lookups.
- **For Apple Home energy readings:** Homebridge 2.2.1 or later in the 2.x series, Matter enabled, iOS 27 and a Matter-capable Apple home hub.
- **For classic HomeKit only:** Homebridge 1.8 or later in the 1.x series also supports the outlet and Eve characteristics, but not Matter energy readings.
- The plugin supports Node.js 22.12+ (22.x), 24.x or 26.x. Choose a version supported by both your bridge and the plugin. **Homebridge 2.6.0 requires Node.js 22.20+ (22.x), 24.x or 26.x.** For older HomeKit-only installations, use a compatible 1.x release such as Homebridge 1.11.4 on Node.js 24.

## Installation

1. In **Homebridge UI → Plugins**, search for `homebridge-octopus-energy-live` and select **Install**.
2. Open **Octopus Energy Live → Settings**. Complete **Account Info** and **Electricity** using the table below. Gas and export are optional.
3. Click **Test connection**, check the results, then save your settings.
4. Enable **Matter** on the bridge running the plugin. A dedicated child bridge is recommended. Restart that bridge.
5. If the bridge isn't already paired, open **Apple Home → Add Accessory** and scan its Matter QR code. One code pairs the whole bridge, including its meter outlets.
6. Once polling starts, open **Refresh reading status** in the plugin settings. Check that electricity reports **Home Mini telemetry** if you expect live watts.

Already installed? Update through Homebridge UI. Keep your existing settings and pairing. You don't need to clear accessory caches for a routine update.

## Configuration

| Settings tab | What to enter |
| --- | --- |
| **Account Info** | API key and account number. For prices, enable optional tariff information and select your payment method. |
| **Electricity** | The import MPAN and meter serial. If you export electricity, expand **Export Meter (Optional)** and enter the export MPAN and corresponding serial. |
| **Gas** | The gas **MPRN** and gas meter serial. Leave **Consumption Unit** on Automatic when using account discovery. |

For multiple installations, select the configuration you want to edit before making changes. Treat your API key like a password.

<details>
<summary>Example JSON for manual configuration</summary>

Add this object to the Homebridge `platforms` array. Replace the placeholders and omit the entire `gas` or `export` object if you don't use that meter. The required electricity meter uses the key `import`.

```json
{
  "platform": "OctopusEnergyLive",
  "name": "Octopus Energy Live",
  "apiKey": "YOUR_API_KEY",
  "accountNumber": "A-12345678",
  "pollSeconds": 35,
  "import": {
    "name": "Electricity Meter",
    "mpan": "YOUR_IMPORT_MPAN",
    "meterSerial": "IMPORT_SERIAL"
  },
  "gas": {
    "name": "Gas Meter",
    "mprn": "YOUR_GAS_MPRN",
    "meterSerial": "GAS_SERIAL",
    "unit": "auto",
    "exposeToMatter": false,
    "exposeDailyUsageToMatter": false,
    "exposeDailyUsageAccessory": false,
    "useLiveTelemetry": false,
    "pollMinutes": 5
  },
  "export": {
    "name": "Octopus Export",
    "mpan": "YOUR_EXPORT_MPAN",
    "meterSerial": "EXPORT_SERIAL"
  }
}
```

</details>

### Home Mini and polling

The plugin uses Octopus's cloud API, not a direct connection to the Home Mini. It normally discovers the meter automatically. Only use **Live Data Settings** to override the device ID if discovery fails. The EUI64 identifies the physical meter, not the Home Mini, MPAN or printed serial number. It consists of eight hexadecimal byte pairs. Gas has its own override under **Gas Data Settings**.

| Source | Default behaviour |
| --- | --- |
| Home Mini electricity | Checks at least 35 seconds apart, or 60 seconds with experimental gas telemetry. Older 30-second settings still work and are adjusted automatically. |
| Electricity without live telemetry | Uses delayed half-hourly consumption. Matter live power is unavailable until fresh telemetry arrives. |
| Gas consumption API | Checks every 5 minutes for newly published half-hourly intervals. The refresh interval can be set to 5–30 minutes. |
| Experimental Home Mini Gas Telemetry | Refreshes the UK daily total every 30 minutes and falls back to the consumption API if needed. This is not instantaneous gas flow. |

The plugin limits telemetry requests to 110 per rolling hour per instance. It honours HTTP Retry-After when throttled, with a one-hour default for telemetry. Other integrations using the same account can also consume the provider's allowance.

**0.6.6 beta:** During a brief interruption Apple Home can show the last electricity reading for up to five minutes from the sample time. Repeated samples do not extend this. The plugin then clears Matter power until fresh data arrives. Reading status still reports the actual data source. A single missed live poll is logged at debug level; the second consecutive miss triggers a warning. Diagnostics distinguish API failures, rate limits and missing samples.

During the first 90 minutes after UK midnight, waiting for two gas samples is informational. The plugin still tries REST. Insufficient samples after that window trigger a warning.

Gas Used Today resets at UK midnight, even if Octopus is unavailable. Zero after the reset is a starting value, not a confirmed reading. If Home Mini gas readings are invalid or more than 75 minutes old, the plugin tries delayed REST data. An older interval will not replace a positive Home Mini total for the same day. Check reading status for the source and timestamp.

## Apple Home and Matter

Electricity meters appear as **read-only outlets**. They cannot switch your supply on or off. Apple Home may report a command error if you try to turn one off. The plugin clears cached live power on restart and preserves confirmed lifetime electricity readings during fallback.

The outlet can show current watts even if Apple Home doesn't list it separately in the Energy summary. Export power may remain at zero if the meter does not provide live export data.

### Gas display options

For one gas tile, open **Gas → Apple Home** and enable **Show Gas Used Today in Apple Home**. This shows the total since UK midnight and works without the original Gas Meter outlet.

Upgrading keeps both tiles if you enabled both. To remove the extra socket that only shows **On**, open **Gas → Advanced: Gas Meter Outlet (Experimental)**. Turn off both options below, save once and restart the child bridge. Check any automations that use the original outlet first.

- **Show Gas Meter outlet** exposes cumulative energy on a Matter outlet, not a native gas meter.
- **Add daily energy to the Gas Meter outlet** adds periodic energy to that outlet. Apple Home may not show it. Changing this option can replace the original outlet.

Upgrading from v0.6.2? **Separate Gas Used Today Accessory (Beta)** is now **Show Gas Used Today in Apple Home**. Your selection carries over automatically.

> **Important:** If you use the separate daily outlet, **1.62 kWh used today appears as 1.62 kW**. This is a display workaround, not a live power measurement. Apple Home may count it towards electrical power totals. Leave it off if you rely on those totals.

For the actual daily kWh value in a compatible third-party HomeKit app, enable **HAP** on the child bridge, save, restart and pair the HomeKit bridge separately. Apple Home normally hides the custom **Gas Consumption Today** characteristic.

## Diagnostics and tariffs

Open the plugin settings and select the configuration you want to check.

- **Test connection** checks account and meter access over REST using your current edits. It masks meter identifiers. It does not test live telemetry or Apple Home delivery.
- **Refresh reading status** shows the running plugin's last attempt, last successful fetch, source reading time and source for each meter. A recent fetch can contain an older reading. Save and restart to apply changes to the running plugin.
- **Show current tariffs** retrieves VAT-inclusive unit rates in p/kWh and standing charges in p/day on demand. It uses the active agreements and selected payment method. Economy 7 shows both rates, not which register is active. Prices are snapshots, not bill estimates, and may exclude individual discounts or Intelligent charging adjustments.

Connection and tariff checks each have a 60-second cooldown within the settings session. See [Octopus's account, consumption and pricing documentation](https://developer.oegb-kraken.energy/guides/rest/api-endpoints/).

## Troubleshooting

The settings page includes a **Gas troubleshooting** checklist below the diagnostic buttons. It does not change settings automatically.

**Matter verified** means the daily gas power and energy values matched Homebridge's local Matter state, not that Apple Home displayed them. Older bridges may report **readback unavailable**. The plugin checks each gas outlet independently and retries failed updates on the next poll. Enable debug logging to see unchanged gas readings.

The plugin checks Octopus half-hourly data from UK midnight through the latest published interval. Missing, duplicate or inconsistent intervals can delay the total until Octopus supplies a consistent set. After rate limiting or server errors the affected API pauses until its cooldown expires; polling resumes on the next scheduled check.

| Symptom | What to check |
| --- | --- |
| Electricity Meter shows On but no watts | Check **Refresh reading status**. If it shows delayed REST data, verify Home Mini access and remove any incorrect device ID override. |
| Gas Used Today shows On but no reading | If Homebridge shows a non-zero reading, [recreate the daily gas accessory](#recreate-the-daily-gas-accessory). |
| Gas usage differs from the Octopus app | Compare the same UK day and latest available interval. SMETS2 readings normally arrive in m³, SMETS1 in kWh. The plugin uses 39.2 MJ/m³ for conversion; billed values can vary. |
| A meter is missing from Apple Home | Check Matter is enabled on the correct bridge, then check the bridge's accessories in Apple Home. New outlets share the existing bridge pairing. |
| Matter discovery is unreliable | If your network supports IPv6, try **Disable IPv4 (Matter)** in the child-bridge settings and restart. Revert the setting if discovery gets worse. |
| No runtime status appears | Save, restart the plugin's bridge and wait for the first poll. Check the Homebridge logs for discovery or authentication errors. |

### Recreate the daily gas accessory

If Apple Home shows only **On**, check **Gas Used Today → Service Information → Electrical Power Measurement → Active Power** in Homebridge. If the value is zero, check today's gas usage and the latest reading time first.

If **Active Power** is above zero, try these steps without clearing the cache or removing the bridge from Apple Home. Note the tile's room, scenes and automations before you start.

1. Open the Octopus Energy Live plugin settings in Homebridge and go to **Gas → Apple Home**.
2. Turn off **Show Gas Used Today in Apple Home**, save and restart the Octopus child bridge.
3. Wait until **Gas Used Today** disappears from Apple Home.
4. Turn the same setting back on, save and restart the child bridge again.
5. When the tile returns, check the reading and restore its room, scenes or automations if needed.

Apple Home displays the daily total as power: **8.66 kWh** of gas appears as **8.66 kW**, not live gas demand.

## Support and donations

[Report an issue](https://github.com/Ai-Lampy/homebridge-octopus-energy-live/issues/new) with the plugin, Homebridge, Homebridge UI and Node.js versions, the affected meter and a short log excerpt. Remove API keys, account details, full meter identifiers and pairing codes first.

If you'd like to support development, [donate via PayPal](https://paypal.me/lxmitch).

## Changelog and development

See the [changelog](https://github.com/Ai-Lampy/homebridge-octopus-energy-live/blob/main/CHANGELOG.md) for version-specific changes and [GitHub Releases](https://github.com/Ai-Lampy/homebridge-octopus-energy-live/releases) for published versions.

For local checks, run `npm ci`, `npm run lint`, `npm test` and `npm pack --dry-run --ignore-scripts`. GitHub Actions checks Node.js 22, 24 and 26. Publishing is manual. See [Contributing](https://github.com/Ai-Lampy/homebridge-octopus-energy-live/blob/main/CONTRIBUTING.md).

## Attribution and licence

Octopus Energy Live is an independent community project maintained by [Ai-Lampy](https://github.com/Ai-Lampy) (npm: `lxmitch`). It is not affiliated with or endorsed by Octopus Energy, Apple or Homebridge.

Based on [icebondx/homebridge-octopus-energy](https://github.com/icebondx/homebridge-octopus-energy). Distributed under the [MIT licence](https://github.com/Ai-Lampy/homebridge-octopus-energy-live/blob/main/LICENSE).
