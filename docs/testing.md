# Validation

## Offline app changes

```sh
npm ci
npm run check
npm run check:tools
npx playwright install chromium
npm run check:browser
```

`check` runs ES5 runtime lint, validates package identity/version and bundled resources, then tests the production device adapter with a synthetic API/clock. `check:device` is the synthetic adapter test included in this command, despite its name. Neither command contacts a TV. `check:browser` uses a fresh Playwright Chromium profile and its own loopback preview. It checks List and Dock navigation, single focus, Home controls, grouped Settings, explicit OK application, applied checkmarks, pending-load cancellation, retries, persistence, all fifteen wallpaper bundles, available fonts, 720p scaling, migrations, the Home editor and honest browser-only launch errors, and the Sound, Network and TV information pages with the Tizen and webapis objects mocked both present and absent (including a reload round-trip). `check:device` also covers those adapters. Reports and screenshots are in ignored `.local/qa/`. A failed assertion exits with a nonzero status.

For public-source validation, set `CLEANFRAME_PUBLIC_FONTS=1` when running `check:browser`; the preview helper then excludes the local proprietary overlay. Run `npm run check:public` for the bounded source/history checks and `npm run export:public` for a widget that always excludes private fonts. The GitHub Actions workflow uses this public path. Browser/package checks do not clear third-party asset rights or validate TV behaviour.

`check:tools` uses synthetic credentials and a fake SDK in isolated temporary folders. It checks local configuration, identity overlays, owner-only password files, both signing modes, failed-build handling, private-file rejection, public signature metadata and real Git index/history blobs. It contacts no TV and reads no real signing credentials. Temporary fixtures are retained for inspection instead of permanently deleted.

`check:public` checks working files, index blobs and all reachable Git refs (including fetched PR/checkpoint history) for the shared private-file policy and recognisable credential patterns. A working-file edit cannot hide a staged credential. Packaging and public export apply the same checks to widget contents; public signing certificates and signature XML are allowed. These checks are bounded and do not detect every possible secret. For release validation, also use a clean clone of the candidate branch without unrelated review refs. The generated-path policy rejects any `bin` or `obj` directory in source, plus widget/DLL/debug-symbol/executable files; it is deliberately broader than the native-helper folder.

Optional local commit/push guards are in `.githooks/`. To enable them deliberately for this clone, run `git config --local core.hooksPath .githooks` after checking that this will not replace an existing hooks setup. Run `npm run check:public` before enabling them. That all-ref audit must pass: unrelated fetched PR/checkpoint history can block every commit/push even when the working tree is clean. Use a clean candidate clone when retaining rejected review refs elsewhere. The hooks run `check:public` before committing or pushing. They are not enabled automatically and can be bypassed. Pre-push is the last local preventive check; CI runs after upload and can only detect exposure at that point. A later fix commit does not remove sensitive data from earlier commits. Keep CI and review as additional checks.

If the default browser/cache location is unavailable, use a writable local path for both commands:

```sh
PLAYWRIGHT_BROWSERS_PATH="$PWD/.local/playwright" npx playwright install chromium
PLAYWRIGHT_BROWSERS_PATH="$PWD/.local/playwright" npm run check:browser
```

For manual review, use `npm run dev` and open `/home/`. Use the arrow keys, Enter and Escape. Check the changed flow in List and Dock, on Photo, Light and Dark backgrounds. Check a single app, the nine defaults and a 30-app Home in List, Dock and Grid when changing app layout. For Grid also check an empty and a populated Recently watched row, scrolling to the last row, and both App tile styles. In Settings, browse without applying, apply with OK, return with both Back routes, and cancel a pending resource load. Check editor placement/undo, wallpaper rotation pausing during panels/background time, and restored focus on return when those flows change. Browser preferences are separate from TV preferences.

`CLEANFRAME_PUBLIC_FONTS=1 npm run check:performance` runs the existing 4× CPU-throttled Chromium regression screen. Compare navigation work, frame stalls, retained DOM/heap and live-filter checks before and after rendering changes. This is not a physical-TV benchmark.

## Speed on the TV

The desktop guard above protects against regressions, but it cannot say how fast a TV is. The TV these numbers were taken on (a Samsung QN75Q60BAFXZA, Tizen 6.5) paints in software on two worker threads and decodes images far more slowly than a desktop, so a change that looks free in Chromium can cost 100 ms on the TV, and a change that looks expensive can cost nothing. Every speed claim must be measured on the TV, and a browser number must never be presented as a TV result.

`scripts/tv-perf.mjs` is the measuring tool. It reads the TV's address and the signing profile from `.local/device.json` and `.local/signing.json`, and it writes its results under `.local/perf/`, so nothing private reaches a commit. Announce every install and relaunch before running it, because each one interrupts whoever is watching the TV.

### How the numbers are taken

The app contains a recorder that is off in normal use. `node scripts/tv-perf.mjs flag on` sets the storage flag `cleanframe.perf` on the TV. From then on each start, key press, app launch and Settings page is timed and kept in a small capped log in the TV's storage. `flag off` turns the recorder off again. With the flag off the recorder costs one property check per key press.

The tool reads that log back through Samsung's web inspector. `attach` stops the launcher and starts it again in debug mode back to back, because a debug launch hangs when the launcher is already running. It then talks to the page with the Chrome DevTools Protocol (the interface Chrome's developer tools use to control a page) on the TV's own address. If that connection fails it falls back to an SDB port forward. `stop` followed by `launch` returns the launcher to a normal process.

Two facts about this engine (Chromium 85 on Tizen 6.5) decide which numbers can be trusted:

- The browser's own paint and event timing entries are unreliable on the TV. Only an engine trace shows when a frame was drawn. `scenario <name> --trace` and `trace <what>` record one and print the time from each key press to the frame that shows its result.
- A start under the inspector is not a normal start. Start-up numbers come from `starts`, which restarts the launcher in a normal process and reads the recorder's log afterwards.

### Commands

| Command | What it does |
|---|---|
| `install` | Builds the package from `app/`, signs it with the profile in `.local/signing.json` and installs it on the TV. It passes absolute paths to Samsung's `tizen` tool, which otherwise resolves relative paths inside its own folder. |
| `backup`, `restore` | Copies the saved preferences from the TV to `.local/perf/`, and writes them back and verifies them. Every scripted run changes preferences, so it saves the current ones first and puts them back at the end. |
| `starts --runs=32` | Restarts the launcher in a normal process that many times and prints one line per start: when the scripts began, when the first frame was drawn, when the photo was in place and how long the main thread was blocked. |
| `scenario <name> --trace` | Runs a scripted walk with the arrow keys (`grid-real`, `grid-30`, `dock-30`, `list-30`, their `-held` forms, `settings`, `settings-twice`, `launch`) and prints key press to frame drawn for each kind of move. |
| `trace grid --keys=up,right,right` | Records an engine trace during any key sequence. With `--invalidations` the trace also holds the engine's list of layers and the rectangles it repainted, with a reason for each. That list is the fastest way to learn what a slow key press repaints. |
| `suite <label>`, `compare <a> <b>` | Runs the whole measurement the same way every time and saves it under a label, then prints two saved runs side by side with the ratio between them. |
| `analyse <files>` | Reads saved traces again without the TV. |

### Comparing two builds fairly

The TV's speed drifts within a session. The same build started its main script at 689 ms in one run and at 1,299 ms an hour later. Two blocks measured at different times therefore cannot be compared. Alternate the two variants instead, so the drift falls on both:

- For a change that a style rule can undo, install the new build, write the rules that restore the old behaviour into a file, and run `scenario <name> --trace` four times in the order new, old, old, new. Pass `--css=<file>` on the old runs.
- For a change in script behaviour, build a test package in which a `window` switch selects the old behaviour, and set the switch per run with `--js=<file>`.
- For a change to start-up, build a test package whose page head picks a variant on each start in the order A B B A (or A B C D D C B A for two changes at once) and appends `{ v: <letter>, w: <clock time at which the page began> }` to the storage key `cleanframe.perf.ab.v1`. `starts` then prints the variant beside each start and a summary per variant. Compare the times counted from the start of the main script as well as from the start of the page, because the time the TV takes to deliver the script files varies the most.

A test package is a scratch copy of the repo under `.local/` (`app/`, `scripts/`, `package.json` and the `.local/` settings) with the switch added, installed with `node .local/<copy>/scripts/tv-perf.mjs install`. The committed code never contains a switch. Install the committed build again when the measurement is finished.

Keep a change only if the alternating runs show its gain. A trace can make a change look certain and still be wrong, and the mechanism matters as much as the idea. Asking for the interface font early with a preload link showed no gain over 31 alternating starts. Asking for it with `document.fonts.load`, the request the app makes anyway, brought the photo 190 ms earlier over 24 starts. Asking for the wallpaper files early showed no gain in two separate series, because the photo was waiting for its decode and not for its files.

If the readback fails at the end of a series, the timings are still in the TV's log. Run `starts --runs=<n> --read`, which reads the same series back without repeating the restarts.

### The look must not change

`node scripts/visual-diff.mjs capture <folder>` saves 73 fixed screens of the desktop preview, and `compare <before> <after>` reports every screen that differs. Capture before and after each speed change. This comparison caught a defect that no timing could show: Home tiles drawn on top of the Settings sheet.

### What this engine rewards

These findings were measured on that TV and are not obvious from desktop Chromium:

- Script is rarely the cost. Painting and image decoding are. A 1920 by 1080 baseline JPEG takes about 65 ms to decode and a progressive one of the same size about 210 ms, and the TV forgets decoded images quickly, so anything that repaints a photo pays the decode again.
- A gradient whose colour reads a CSS custom property is treated as changed on every restyle of its element and is repainted. Write the numbers into the gradient.
- `visibility: hidden` throws a layer's painting away. An element that stays painted under an opaque cover keeps it, but must then be stacked below the cover explicitly.
- While an element animates, anything stacked above it moves to a temporary layer and back, which repaints what is underneath. Raise the animating container above its neighbours.
- A full-stage layer seen through a small moving window (the List plates, the focus lens of the Home controls) loses its painted tiles each time the window moves, unless it carries `will-change: transform`. Without the hint each press repainted two full-stage layers.
- `img.decode()` is slow during a start. The request travels with one frame and the answer comes back two frames later. When nothing is on screen yet, put the image in place as soon as it has loaded with `decoding = "sync"`, which makes the engine hold the frame until the image is in it.
- File data reaches the page through the main thread, so a file asked for while the main thread is busy arrives late. The interface font is asked for from the page head for that reason: asked for when the first screen was built, it arrived after the first frame and all text was painted twice.

## Optional native-profile checks

`python3 -B scripts/native-home/frame-2020/check.py` checks owner-specific source preparation for the experimental LS03T profile. Adding `--dotnet <host-sdk-path>` also compiles its legacy TV targets and runs host-side policy checks with synthetic states. These checks do not call a native TV API or deploy the repackaged templates. The profile is outside the default `check:tools` command; see its [own instructions](../scripts/native-home/frame-2020/README.md).

## Physical TV checks

Run these only under a task that includes TV testing. Announce any installation or launch first, then follow `development.md`. SDK success alone is not a visible result. Ask Nathan to confirm the normal remote behaviour and record the version, firmware, result and any open checks in `tv-status.md`.

1. Move in both directions through each layout and Settings; check focus, response and readable labels from the sofa.
2. Launch Netflix/YouTube, press Home to return, and check the selected app. Treat streaming apps' own Back handling separately.
3. Check Art Mode, Other apps and Settings → Samsung → Samsung Home; verify the actual visible destinations.
4. Check saved appearance/app order/wallpaper after relaunch. Check timed rotation pauses while a panel is open or the app is hidden.
5. Test normal power-on after a streaming app and the usual Art Mode routine only when that work is included. Preserve the native Home recovery baseline and restore it before any uninstall/identity change.

6. Open Settings → Samsung → Sound, Network and TV information. For each, note whether it shows data or "unavailable on this TV" and record which. On Sound, change the volume with Left/Right and toggle Mute, and compare with the TV's own volume bar. Compare the Network and TV information lines with the TV's own About screen. Confirm the DUID is not shown. The mocked browser tests do not prove these APIs work on this firmware.

The current pending results are listed at the top of `tv-status.md`. Browser CPU throttling is a development comparison, not a TV performance measurement.
