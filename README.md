<div align="center">

<img src="assets/brand/logo-round.svg" alt="" width="88" height="88">

# Pulse Mobile

**Recovery, strain and sleep from your Fitbit, scored on your Android phone.**

No server, no account, no cloud: Pulse reads your Fitbit data from Health Connect and keeps every byte of it on the phone.
Your health data stays on your phone unless you turn on **Send to my agent** (it then goes only to the address you type)
or use the AI coach (its questions go to the AI provider you pick).
It sends short error reports (never health data) so failures get fixed; Settings › App › Privacy turns them off ([what is sent](docs/telemetry.md)).

[![License](https://img.shields.io/badge/license-PolyForm%20Noncommercial-blue)](LICENSE)

</div>

## About this fork

This is a fork of [adityaongit/pulse-mobile](https://github.com/adityaongit/pulse-mobile) — recovery, strain and sleep
from your Fitbit, scored on your phone. The app, its design and almost all of its code are the original author's.

What the fork adds: **Send to my agent**, a setting that posts the last 14 days of daily scores as JSON to a small
receiver *you* run, after each background sync. Nothing is hard-coded: you type the receiver's address and its token
inside the app, so the data goes to your machine and no one else's. The `receiver/` folder holds that receiver (Python
standard library only), with a README, a service template and a synthetic sample payload.

Other differences from upstream:

- its own Android package id (`in.portlabs.pulse.agent`), so it installs beside the original app;
- the in-app self-updater is off: an APK from a fork should not install another fork's releases over itself;
- no analytics of its own — the fork adds none, and upstream's (health-data-free) error reports keep their switch in
  Settings › App › Privacy.

Licensed under [PolyForm Noncommercial 1.0.0](LICENSE), like upstream: free to use, change and share for personal and
other noncommercial purposes; selling it or a product built on it is not allowed. If you redistribute it, keep the
licence and credit the original author.

<div align="center">

<a href="../../releases/latest"><img src="assets/badges/android.svg" alt="Available on Android" height="56"></a>

Download the newest APK from the [Releases page of this repository](../../releases/latest) — this fork publishes nothing
anywhere else. Sideloading asks you to allow "Install unknown apps" for whichever app you download it with.

Want it on a server instead, for the browser and several people? See [Pulse](https://github.com/adityaongit/pulse).

</div>

## What you get

- **Sleep, Recovery and Strain** every morning, with a Strain Target for the day
- **Pulse Age**, **Stress** and **Energy Bank** through the day
- **Health Monitor**, **Journal**, **Trends**, **Reports** and **My Dashboard**

Every score is explained on the [metrics pages](https://pulse.portlabs.in/metrics/).

## How it works

```mermaid
flowchart LR
  F[Fitbit band] --> G[Google Health app]
  G --> HC[(Health Connect)]
  HC -->|read permissions| S[Import on the phone]
  S --> DB[(SQLite: expo-sqlite, async)]
  DB --> P[Pipeline: stage 1, stage 2, scoring v19]
  P --> DB
  DB --> Q[View models]
  Q --> UI[Screens: Expo Router, Skia charts]
```

On first open, allow every Health Connect permission, including past data: Pulse imports the last 180 days and only ever reads.

## Build from source

Build the fork from your own copy of this repository (the release builds in `dist/` come from `scripts/build-release-apk.sh`):

```sh
git clone <the address of this repository>   # the URL in this page's address bar, plus .git
cd <the folder git made>
pnpm install
pnpm android          # a development build on a USB phone
```

Expo SDK 57 with a development build (Health Connect is a native module, so not Expo Go). [CONTRIBUTING.md](CONTRIBUTING.md) and
[AGENTS.md](AGENTS.md) have the rest; releases are in [docs/releases.md](docs/releases.md).

## License

[PolyForm Noncommercial 1.0.0](LICENSE) · [Security](SECURITY.md) · [Code of Conduct](CODE_OF_CONDUCT.md)

<sub>Pulse Mobile is an independent project, not affiliated with or endorsed by Fitbit, Google, WHOOP, Bevel, Garmin or any other
wearable maker. The code names other products only to cite what they publish.</sub>
