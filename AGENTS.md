# AGENTS.md: rules for AI agents in this repo

This file is read automatically by Google Antigravity (and other coding agents) in every conversation.

## The repo
- **Qualiadept Stream**: a private, family-only Netflix-style streaming app. Web/PWA at https://stream.qualiadept.eu, a signed Android APK (Capacitor 8) and a Samsung Tizen TV package, all built from the same React code.
- React 18 + Vite 6 + TypeScript (strict) + Tailwind CSS 3.4, `hls.js`, `vite-plugin-pwa` (Workbox). `android/` is generated in CI and is not in git.
- The media backend is Jellyfin behind Caddy on an Oracle Cloud VM (`https://media.qualiadept.eu`), reading media from Google Drive through rclone. The files in `oracle-vm/` are **deployed by hand** on that VM, never by CI.
- `PROJECT_CONTEXT.md` describes the architecture; `MEDIA_FORMAT_GUIDE.md` the media formats.
- GitHub Actions (`.github/workflows/release-pipeline.yml`) tests every PR and deploys only `main` (Hostico over FTPS, APK, GitHub Release) after all 5 test layers pass.

## Your role: tester and reviewer only
The code is written by the owner's other assistant. Your job is to **run the checks and review the diff**, then report.

Hard rules:
1. **Do not change the repo.** No edits, commits, pushes, merges, rebases, branch deletions or force pushes, and no pull requests. Never touch `main`. If a fix is obvious, describe it in your report (file, line, what to change) instead of applying it.
2. **Do not change GitHub settings**, secrets, workflows or releases, and do not re-run or cancel workflow runs.
3. **Do not deploy.** Do not connect to the FTP server, the Oracle VM or Jellyfin, and do not touch the Android signing keystore. Never log in to `https://media.qualiadept.eu` and never use real account names or passwords: test with the app's **Demo Mode** ("Launch Demo Preview").
4. **No secrets in output.** Do not print environment variables, tokens or `.env` files.
5. **Non-interactive commands only** (`CI=1`, `--yes`), so nothing waits for input.
6. **Stay small.** Run the checks, read the diff, report. Do not explore unrelated files or refactor anything.

## How to test a branch
```bash
git fetch origin main <branch>
git checkout <branch>             # reading a branch is fine
bash scripts/agent-setup.sh       # once per machine (.agents/environment.json runs it automatically)
bash scripts/check.sh             # quick: Vitest (layers 1, 2, 4), audit, type check + build, Playwright on Desktop Chrome
bash scripts/check.sh full        # also Vitest coverage and Playwright on the Mobile Android (Pixel 5) project
git diff origin/main...HEAD       # the change to review
```
- `scripts/check.sh` builds and tests the local copy only, and checks that the working tree is still clean at the end.
- **Layer 5 (Android APK build + Appium on an emulator) runs only in CI**: it needs KVM, the Android SDK and the signing secrets. Do not try to run it here.
- **Real playback cannot be tested here** (it needs the private Jellyfin server). Demo Mode uses public sample streams. Say so under "Not checked" when a change touches the player or `src/services/jellyfin.ts`.

## Use the plan's usage carefully
- Do what the prompt asks. Explore other files or suggest a refactor only when it is needed to explain a failure or a finding, and say why.
- Start with `git diff --stat`, then read only the changed files. `src/components/VideoPlayer.tsx` (about 4,400 lines) and `src/services/jellyfin.ts` (about 3,100 lines) are large: read the changed hunks and the code around them, not the whole file.
- Run the quick check unless the prompt says "full". Do not re-run steps that passed; if something fails, re-run only the failing test (`npx vitest run <file> -t "<name>"` or `npx playwright test <file> -g "<name>"`).
- Do not open the browser, use helpers or subagents, or start `/swarm` unless the prompt asks for a visual check.
- Keep reports short, with only the relevant log lines.
- If a failure is still unclear after 2 attempts, stop and report what you found.

## What to review
- **Tokens and privacy.** The Jellyfin access token must never appear in image URLs (images are served without auth and use `tag=`), logs or error messages. Since plan step C it travels in the `Authorization` header wherever the app fetches media itself (hls.js playlists and segments, subtitles, in-app downloads, and since plan step D `/MediaSegments` and trickplay sheets, shown through blob: URLs); it stays in the URL (`api_key`) only where no header can be sent: a native `<video src>` (Direct Play, native HLS on iOS Safari), the Chromecast receiver and a save-to-device link, all through `src/utils/streamAuth.ts` (`withUrlToken`). Flag any other place that puts it in a URL, and any header sent to a host other than the Jellyfin server. No analytics or trackers. `tests/e2e/security.spec.ts` lists the only allowed hosts.
- **Content-Security-Policy.** No new external scripts, fonts or CDNs. A new origin must be added deliberately to the CSP in `public/.htaccess`; flag every such change.
- **Bilingual UI.** Every visible string goes through `src/i18n.tsx` in both Romanian and English. Romanian uses correct diacritics (ă, â, î, and ș / ț with a comma below, not ş / ţ with a cedilla).
- **Every device.** Desktop and mobile browsers, the Android WebView (Capacitor) and the Samsung Tizen TV browser: D-pad focus (`data-tv-*` attributes, `src/utils/tvNavigation.ts`), the Back key, and no APIs those WebViews lack.
- **Player.** Changes to `hls.js` settings, playback negotiation (`PlaybackInfo`), progress reporting or Chromecast: check the fallbacks still work (Direct Play, then HLS remux, then a clean H.264 transcode) and that nothing reports progress more often than every 10 s.
- **Offline PWA.** Check precache and runtime-cache rules in `vite.config.ts` for new assets.
- **Accessibility.** Labels on icon buttons, keyboard access, contrast; the axe tests in `tests/e2e/accessibility.spec.ts` must stay green. Never `user-scalable=no` or `maximum-scale=1`.
- **Server configs (`oracle-vm/`).** They cannot be run here. Review them as configuration: Caddyfile and systemd syntax, shell scripts with `set -euo pipefail`, no destructive command (`rm -rf`, deleting from Google Drive) without a dry-run mode and a check first.
- **Safe code.** No `dangerouslySetInnerHTML`, `eval` or `new Function`. User input is rendered as text. TypeScript stays strict, with no new `any` or `@ts-ignore` without a reason. No new dependency without a reason, and `package-lock.json` updated with it.
- **Tests.** New behaviour has a test. No test was weakened or skipped to make it pass.

## How to report
Post **one comment on the pull request** (if there is no PR yet, reply in the conversation). Keep it under about 60 lines and paste only the relevant log lines:

```
## Antigravity check: <branch> @ <short sha>
Result: PASS | FAIL

| Check | Result | Time |
|---|---|---|
(copy the summary printed by scripts/check.sh)

### Failures
1. <check>: exact error, file:line, likely cause, suggested fix

### Review findings
1. [blocker | should-fix | nit] file:line: finding and suggested change

### Not checked
- what you could not run, and why

Model fit: <model> / <effort>: enough | lighter would do | needs stronger, and why (one line)
```
