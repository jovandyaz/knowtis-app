# Knowtis for iOS

A Capacitor 9 shell around a `mobile` build of [`apps/notes`](../notes). The web bundle ships inside the app and talks to the production API as a native client: the refresh token travels in the response body and lives in the Keychain, never in a cookie ([docs/AUTH.md](../../docs/AUTH.md)).

## Requirements

- macOS with Xcode 27 or newer and an iOS 16+ simulator runtime or iPhone.
- Node 24 and `pnpm install` at the repository root. Swift Package Manager builds Capacitor and its plugins from `node_modules`, so install before opening Xcode.

## Commands

> **Sign in before the first update of an older build.** Builds from before `@capacitor/preferences` was added have no launch marker that this one can read, so the first update signs the app out. An account only has to sign in again. A guest must create an account or sign in on the old build **before** updating, which moves the notes to the account; otherwise the notes are lost. Later updates keep the session.

| Command                             | What it does                                                                                                                   |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm nx run notes-mobile:sync:ios` | Runs `bundle` (the `apps/notes` Vite config in mode `mobile`, output `dist/apps/notes-mobile`), then `cap sync ios`.           |
| `pnpm nx run notes-mobile:run:ios`  | Syncs, then installs and launches the app. Add `-- --list` to list simulators and devices, and `-- --target <id>` to pick one. |
| `pnpm nx run notes-mobile:open:ios` | Syncs, then opens `ios/App/App.xcodeproj` in Xcode.                                                                            |

`bundle` is never cached, so `sync:ios` always rebuilds the web bundle: Nx does not hash git-ignored env files, so a cached bundle could carry the API URL of an earlier build. It depends only on `design-system:build`, whose generated tokens the styles import; the workspace packages resolve from source, so it never runs the web build. No target here is called `build`, so `nx affected -t build` in CI leaves them alone.

## Configuration

The bundle's env lives in this project. `.env.mobile` sets every public `VITE_*` key of `apps/notes/.env.example` to its production value, and `NODE_ENV=production`. Nx loads it into the `bundle` task, and Vite reads env files only from this directory (`envDir`), so your `apps/notes/.env` never reaches the app; variables exported in your shell still win. `VITE_PUBLIC_POSTHOG_KEY` is empty on purpose: analytics stay off in the app until the public key is added. `notes-mobile:test` keeps the two files in step. The file cannot live in `apps/notes`: the sharing E2E refuses any dotenv file there.

`apps/notes-mobile/.env.mobile.local` (git-ignored) is only for a simulator build against a local API, for example `VITE_API_URL=http://localhost:3333/api/v1` and `VITE_WS_URL=http://localhost:3333`. A phone cannot reach your Mac's `localhost`: delete the file before building for the phone.

The app keeps Capacitor's default iOS origin, `capacitor://localhost`, and the browser's `fetch`. The API recognises the iOS app by that exact `Origin` together with `Knowtis-Client: ios`, so do not set `server.url`, `server.hostname`, `server.iosScheme` or `CapacitorHttp` here.

Keychain items outlive an uninstall, so the app clears its refresh token on the first launch after an install (`apps/notes/src/native/first-launch-vault.ts`). The marker of that first launch lives in `UserDefaults` through `@capacitor/preferences`, because iOS can clear the web view's `localStorage` while the app is installed. When that happens the app signs back in from the Keychain token, as a guest or as an account ([docs/AUTH.md](../../docs/AUTH.md#the-session-in-the-ios-app)).

## Install on your iPhone (free Personal Team)

No paid Apple Developer Program is needed. A free Apple Account signs the app for your own devices only.

1. In Xcode, open **Settings > Accounts** and add your Apple Account. Xcode creates a "Personal Team" for it.
2. Run `pnpm nx run notes-mobile:open:ios`.
3. Select the **App** target, open **Signing & Capabilities**, keep **Automatically manage signing** on and pick your Personal Team. If Xcode reports that `app.knowtis.notes` is not available, change the bundle identifier locally to something unique.
4. Signing writes your team ID (and any bundle identifier change) into `ios/App/App.xcodeproj/project.pbxproj`. Do not commit those lines.
5. Connect the iPhone by cable and trust the Mac. On the iPhone, turn on **Settings > Privacy & Security > Developer Mode** and restart when asked.
6. Pick the iPhone as the run destination and press **Run**.
7. The first launch is blocked until you trust the developer: **Settings > General > VPN & Device Management**, select your Apple Account and trust it.

A free provisioning profile expires after about 7 days and the app stops opening. Reinstall it from Xcode (steps 2 and 6) at least once a week; reinstalling over the existing app keeps your session, except in the [first update of an older build](#commands). A free account also allows at most 3 sideloaded apps on a device at once.

## iPhone friends

There is no free official way to install the app on someone else's iPhone: TestFlight needs the paid program. Friends with an iPhone use the web app installed from Safari (**Share > Add to Home Screen** on `https://knowtis.app`).

[SideStore](https://sidestore.io) and [AltStore](https://altstore.io) let a friend sign an `.ipa` with their own Apple Account, under the same free-account limits (3 apps, re-signed every 7 days). They work, but they are not a supported way to get Knowtis.
