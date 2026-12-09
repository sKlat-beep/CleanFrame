# Deployment and whole-house expansion

How CleanFrame is deployed to a TV, how to roll it out to more TVs, and what it takes
to put the **same look and feel** on TVs from other brands. This is the operational
companion to [the staged setup guide](agent-tv-setup-guide.md), which explains the
Samsung developer flow in detail.

Private, per-home values (TV addresses, device IDs, which rooms have which TVs,
signing profiles) never live in this file. They live in the git-ignored `.local/`
folder. See [Where private data lives](#where-private-data-lives).

## The one idea that makes expansion possible

CleanFrame's interface is **platform-neutral**. The whole UI (`app/main.js`,
`app/style.css`, the markup in `app/index.html`) is plain HTML, CSS and ES5
JavaScript. It never calls a TV platform API directly: it goes through one adapter
object, `window.FrameDevice`, defined entirely in **`app/device.js`**.

Everything that is tied to a specific TV platform is in a small, known set of places:

| Platform-specific piece | Where it is | What it does |
| --- | --- | --- |
| Device adapter | `app/device.js` (`window.FrameDevice`) | Launch an app, switch HDMI input, read sound/network/system info, open Art Mode and Samsung Home. The only file that calls `tizen.*` / `webapis.*`. |
| App identity and privileges | `app/config.xml` | The Tizen package/app id, required version, and the permissions the app requests. |
| Brand to app-id map | `IDS` in `app/device.js` and the default list `PRIMARY_APPS` in `app/main.js` | Which native app id each streaming service launches. These ids are platform-specific (Netflix is `org.tizen.netflix-app` on Tizen, a different id on every other platform). |
| Native Home helper | `scripts/native-home/` | Makes the physical Home button open CleanFrame. Deeply Samsung/Tizen-specific. |
| Build, sign, install tooling | `scripts/package.py`, `scripts/tv.py`, and the Windows commands below | Turns `app/` into a signed, installable package and puts it on the TV. |

So to bring CleanFrame to another brand you **reuse all of `app/` except the adapter
and the app-id map**, and you write one new device adapter plus that platform's
packaging. The shared UI is what gives every TV in the house the same look and feel.

## Platform support status

| Platform | TVs | Status | What a port needs |
| --- | --- | --- | --- |
| **Tizen** | Samsung | **Supported (reference).** This repo targets it. | Nothing; it is the baseline. |
| webOS | LG | Not implemented | A webOS device adapter (its own app-launch and media APIs), an `appinfo.json` package, LG's signing (`ares-*` CLI), and the webOS app-id map. Replacing the Home launcher is not generally possible on webOS. |
| Android TV / Google TV | Sony, TCL, Hisense, Nvidia Shield, many | Not implemented | This is the biggest gap: Android TV runs native Android apps, not web apps. The UI would need a WebView wrapper or a rewrite, plus an Android launch/leanback adapter, APK signing, and sideload or Play install. A replacement launcher is a supported Android concept (a HOME-category activity). |
| Roku OS | Roku, Roku TV (TCL, others) | Not implemented | Roku has no web-app or custom-launcher model for third parties. Not a realistic target without a full BrightScript rewrite, and the Home screen cannot be replaced. |
| SmartCast | Vizio | Not implemented | No third-party app install model. Not a realistic target. |
| Fire TV | Amazon | Not implemented | Android-based; same shape as Android TV above. |

**Honest summary.** "Expanding to the rest of the house" is straightforward only for
**more Samsung TVs** (see the next section). For other brands, the interface ports but
the packaging, install, device APIs and (where allowed at all) the Home-button change
are separate work per platform, and some platforms (Roku, Vizio) do not allow a
third-party launcher at all. Keep `app/` brand-neutral and add one adapter + packaging
per platform; do not fork the UI, or the look and feel will drift.

## Rolling out to another Samsung TV (Windows)

The Tizen SDK is installed at `C:\tizen-studio` (SDB and the `tizen` CLI). Do this once
per new Samsung TV.

1. **Developer Mode on the TV.** Apps screen, open the number pad, enter `12345`, turn
   Developer Mode on, enter this PC's IP as the Host PC IP, and restart the TV. Full
   detail and the recovery notes are in [the setup guide](agent-tv-setup-guide.md),
   Stage 2.
2. **Find the TV and read its device id.** It is on your LAN; confirm the address from
   its API (`http://<TV_IP>:8001/api/v2/`). Then:
   ```sh
   C:/tizen-studio/tools/sdb.exe connect <TV_IP>
   C:/tizen-studio/tools/sdb.exe -s <TV_IP>:26101 shell 0 getduid   # the TV's DUID
   C:/tizen-studio/tools/sdb.exe -s <TV_IP>:26101 capability        # Tizen version, arch
   ```
   If the connection is refused, the TV is asleep: switch it off at the wall, wait ten
   seconds, power it back on, and reconnect. A sleeping Samsung TV closes the developer
   port (26101) and drops off the network.
3. **Certificates for that TV.** Run `C:\tizen-studio\tools\certificate-manager\certificate-manager.exe`.
   Your **author certificate is reusable** across all your TVs; keep it. Each TV needs a
   **distributor certificate that includes that TV's DUID** (one distributor cert can
   list several DUIDs, so you can add each new TV to one profile, or make a profile per
   TV). Sign in with your own Samsung account. Back up the author certificate off this PC.
4. **Per-TV config in `.local/`.** Copy the pattern in `signing.example.json` to
   `.local/signing.json` (SDK path, profile name, SDK-generated package/app id) and set
   the TV address in `.local/device.json`. For several TVs, keep a record per TV (see
   [Where private data lives](#where-private-data-lives)).
5. **Build, sign, install.** The repo's `scripts/package.py` and `scripts/tv.py` are
   written for macOS/Linux (they use `pty`/`termios` and `tools/sdb` without `.exe`). On
   **Windows**, run the equivalent steps directly:
   ```sh
   # from the repo root, with .local/signing.json set for this TV
   # 1. build the unsigned widget from app/ with your identity
   python -c "import sys; sys.path.insert(0,'scripts'); \
     from local_config import load_settings, ROOT; from font_assets import write_widget_archive; \
     s=load_settings(); write_widget_archive(ROOT/'dist'/'CleanFrame-unsigned.wgt', root=ROOT, identity=s['identity'])"
   # 2. sign with your Certificate Manager profile (name from .local/signing.json)
   C:/tizen-studio/tools/ide/bin/tizen.bat package -t wgt -s <PROFILE> \
     -o dist/signed -- dist/CleanFrame-unsigned.wgt
   cp dist/signed/CleanFrame-unsigned.wgt dist/CleanFrame.wgt
   # 3. install on the TV and launch (APP = your SDK app id, e.g. kyS3I39pYg.CleanFrame)
   SDB=C:/tizen-studio/tools/sdb.exe; T=<TV_IP>:26101
   "$SDB" connect <TV_IP>
   "$SDB" -s $T push dist/CleanFrame.wgt /home/owner/share/tmp/sdk_tools/CleanFrame.wgt
   "$SDB" -s $T shell 0 vd_appinstall <APP> /home/owner/share/tmp/sdk_tools/CleanFrame.wgt
   "$SDB" -s $T shell 0 execute <APP>
   ```
   `sdb push` only transfers the file; the install is the separate `vd_appinstall` step,
   which must report `install completed`. Verify the app appears in
   `sdb -s $T shell 0 applist`.

   > A harness note for AI agents on Windows: the agent shell sets
   > `NoDefaultCurrentDirectoryInExePath=1`, which breaks the Tizen package manager's
   > own install scripts. Clear it (`unset NoDefaultCurrentDirectoryInExePath`) before
   > running `package-manager-cli` or the SDK installer.

   `node scripts/tv-perf.mjs install` runs the same three steps on Windows, macOS and
   Linux from `.local/signing.json` and `.local/device.json`. It passes absolute paths
   to the `tizen` tool, which resolves relative paths inside its own folder and then
   reports that the package does not exist.

6. **Optional: Home button opens CleanFrame.** See the next section.

## Measuring speed on each TV

Every speed change in CleanFrame lives in the shared interface code (`app/main.js`,
`app/style.css`, `app/index.html`) or behind the device adapter `window.FrameDevice`
in `app/device.js`, so every TV that runs the app inherits it. The numbers do not
carry over. They were measured on one model (QN75Q60BAFXZA, Tizen 6.5), and an older
or newer TV has a different processor and engine version, so measure each model once
before trusting them there.

1. Point `.local/device.json` at the TV and install the build (step 5 above).
2. Turn the recorder on with `node scripts/tv-perf.mjs flag on`. It stays on across
   restarts until `flag off`.
3. Save the saved preferences with `node scripts/tv-perf.mjs backup`.
4. Run `node scripts/tv-perf.mjs suite <label>`. It takes several minutes, restarts
   the launcher repeatedly, opens YouTube ten times to measure the return to Home and
   walks every layout with scripted key presses, so announce it first. The result is
   saved as `.local/perf/suite-<label>-<time>.json`.
5. Compare two saved results with `node scripts/tv-perf.mjs compare <before> <after>`.

[The speed section of the testing guide](testing.md#speed-on-the-tv) explains how the
numbers are taken, why two builds must be measured in alternation and what the
engine on these TVs rewards.

For orientation, these are the medians from the QN75Q60BAFXZA on 9 December 2026.
Both builds were measured in the same session with the same tool, the original build
straight after the final one, because the TV's speed drifts from hour to hour.

| Moment | Original build | Final build | Change |
|---|---|---|---|
| Home press that restarts the launcher: first frame | 767 ms | 491 ms | 1.6 times faster |
| Home press that restarts the launcher: answers the remote | 1,774 ms | 1,106 ms | 1.6 times faster |
| Home press that restarts the launcher: photo on screen | 2,630 ms | 1,137 ms | 2.3 times faster |
| Home press that resumes the launcher: frame drawn | 44 ms | 40 ms | unchanged |
| Arrow press in Grid, 30 apps | 67 ms | 47 ms | 1.4 times faster |
| Arrow press in Dock, 30 apps | 81 ms | 50 ms | 1.6 times faster |
| Arrow press in List, 30 apps | 333 ms | 50 ms | 6.6 times faster |
| Arrow press in the Home controls row | 105 ms | 39 ms | 2.7 times faster |
| OK on an app until the launch request is sent | 0.7 ms | 0.8 ms | unchanged, already at the floor |
| Open Settings | 187 ms | 99 ms | 1.9 times faster |
| Enter a Settings group | 721 ms | 349 ms | 2.1 times faster |
| Leave Settings for Home | 912 ms | 51 ms | 18 times faster |
| Open the Network page | 130 ms | 39 ms | 3.3 times faster |

Times for key presses run from the key to the frame that shows its result, taken
from engine traces. The Home controls row was measured separately, on one build with
its change switched off and on.

The tool reaches the page through Samsung's web inspector, which a TV in Developer
Mode opens for an app started with `sdb shell 0 debug <app id>`. A TV on another
platform needs its own way to reach the page's inspector before the same tool can
drive it. The recorder inside the app and the format of its log do not depend on the
platform. Nothing here has been tried on a non-Samsung TV.

## Native Home (per TV, optional, higher risk)

Making the physical Home button open CleanFrame is a Samsung/Tizen-specific change that
rewrites system settings. It is **matched to exact firmware** and is reversible only
through the same developer connection. Treat it as a separate, per-TV task with the
owner's explicit go-ahead.

- The method, guards, apply/restore flow and risks are in
  [the setup guide](agent-tv-setup-guide.md), Stages 7-8, and `scripts/native-home/`.
- It is pinned per device: the helper's firmware guard and the target app id must match
  that TV. Build a per-TV copy of the helper and capture that TV's original settings
  before applying anything.
- **Recovery:** always keep that TV's original-settings snapshot and run the `restore`
  step before uninstalling CleanFrame or changing its app id, or Home would point at a
  missing app. Recovery uses the same developer transport, so there is no fallback if
  that transport is unavailable. A firmware update can make the guarded helper refuse to
  run, including restore, so turn off the TV's firmware auto-update while native Home is
  active and re-check after any manual update.

What was done on the reference TV in this house (a Samsung QN75Q60BAFXZA, firmware
`T-NKLBAKUC-1720.7`) and its exact recovery command are recorded privately in
`.local/native-home/RECOVERY.md`.

## Soundbars and HDMI-ARC

CleanFrame **cannot** control a soundbar or fix an HDMI-ARC power-on problem. A
retail-signed TV app has no API to send HDMI-CEC power commands or to select the audio
output device; Tizen exposes only volume, mute and the current output format. A soundbar
that will not power on with the TV is a TV-and-soundbar **settings** fix:

- Turn Anynet+ (HDMI-CEC) on (toggle it off and on to clear a stale handshake).
- Set Sound Output to the soundbar / Receiver (HDMI).
- Enable the soundbar's own CEC / auto-power setting and set its input to TV-ARC.
- Turn off the TV's fast-boot (Quick Start+) if present, then do a full power-cycle:
  unplug both, wait, power the soundbar up first, then the TV.

For this house, the reference TV drives a **Bose TV Speaker (431974)** on HDMI-ARC. The
Bose supports CEC in principle but is known to miss the wake signal from standby, so if
the full reset does not hold, the Bose remote is the fallback. This is a known
Bose+Samsung limitation, not a CleanFrame bug.

## TV settings panel: what a retail app can reach

Settings -> Samsung exposes the settings a Public-signed app can actually use. Most TV
settings are **not** reachable by a retail app, so the panel only offers what works and
each control hides itself when the TV refuses it.

- **Reachable:** volume and mute (`tizen.tvaudiocontrol`); read-only network details
  (`webapis.network`); read-only model/firmware/panel/HDR (`webapis.productinfo`,
  `webapis.avinfo`); HDMI input switching (already built).
- **Not reachable on a retail app (do not add):** picture mode, brightness/backlight,
  sound mode/EQ, choosing the audio output, power/sleep, network changes, writing
  caption or accessibility values. These require partner/platform signing, which a
  retail Public certificate does not grant.

When porting to another brand, this list changes: each platform has its own settings
APIs and its own privilege model. Re-run the same "feature-detect and hide what fails"
pattern against that platform's APIs.

## Where private data lives

Everything specific to this house stays in the git-ignored `.local/` folder and is never
committed:

- `.local/signing.json`, `.local/device.json` — the SDK path, signing profile, app
  identity and TV address in use right now.
- `.local/setup-record.md` — the reference TV's model, firmware, DUID, profile and
  verified setup steps.
- `.local/house-inventory.md` — the list of TVs in the house and the state of each one
  (deployed, native Home on/off, soundbar).
- `.local/native-home/` — the per-TV native Home helper, the original-settings snapshot
  (`original.json`) and `RECOVERY.md`.
- The author certificate backup belongs off this PC entirely.

Keep one record per TV as you expand, so each TV's DUID, firmware, profile and recovery
snapshot are findable later.
