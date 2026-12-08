# Android Local-First Packaging Audit

Date: 2026-12-07
Branch: `feature/novelai-proxy-adapters`

## Product requirement

Keep the existing Float interface and behavior. The Android app should open directly into Float without navigating to a hosted website or showing browser UI. Frontend assets should be packaged in the APK and render locally. Network access should be limited to services that genuinely require it (AI providers, user-configured cloud services, optional online features).

This is not a UI redesign and not a rewrite into native Android widgets.

## Current implementation

- `android-shell` is currently a WebView wrapper.
- `MainActivity` starts with `webView.loadUrl(SITE_URL)`.
- `app/build.gradle` requires an HTTPS `SHELL_SITE_URL` and embeds it as `BuildConfig.SITE_URL`.
- The wrapper's WebView origin is the hosted site origin, so page assets, navigation, same-origin API calls, cookies and storage all depend on that site.
- The web app is a Next.js 15 application. `app/page.tsx` renders the client-side `MainApp`; the primary desktop/phone experience is implemented in existing React components. This gives us a path to preserve the UI rather than redraw it.
- `MainApp` hydrates IndexedDB-backed KV storage before entering the desktop. The existing app data is browser-origin storage, not Android-native storage.
- The repository contains 62 Next.js API route handlers and middleware. These include authentication, LLM proxy, image generation, push, OAuth, app market, games, voice, music and other online features.
- The current app also uses PWA registration/manifest behavior and a number of same-origin paths for fonts, images, models and other static assets.

## Important compatibility blockers

1. **A normal Next.js static export is not currently a drop-in build.** The app has 62 API route handlers plus middleware and server-side behavior. Static export cannot provide those server endpoints.
2. **Relative API URLs will change meaning when the WebView uses a local app origin.** Calls such as `/api/...` would target the local asset origin unless we introduce a deliberate API transport/base URL layer.
3. **Authentication is origin-bound.** Existing cookies and middleware assumptions will not automatically transfer to an app-assets origin. We must explicitly decide which authentication flows remain remote and how tokens are stored securely.
4. **IndexedDB/localStorage are origin-bound.** Moving from the current HTTPS site to Android's local app origin creates a new storage namespace. Existing chat and settings data will not magically appear. A supported export/import or one-time migration path is required.
5. **Static asset paths must be audited.** Fonts, images, models, audio, generated assets and dynamic downloads need to work from packaged assets or an explicit remote asset source.
6. **OAuth callbacks, WebSockets, push and service-worker features need separate treatment.** They cannot be assumed to work unchanged after moving the UI to a local origin.

## Recommended implementation architecture

### A. Local UI runtime

- Keep the existing React/Float UI and CSS unchanged.
- Produce a versioned frontend bundle during the Android build.
- Package that bundle inside the APK.
- Serve it through AndroidX WebKit `WebViewAssetLoader` using its supported local HTTPS-style origin, rather than loading an arbitrary file URL.
- Launch the local bundled entry point. No Float website URL is needed to render the UI or open the home screen.

### B. API transport

- Introduce one explicit API transport configuration for app builds.
- Keep provider APIs user-configurable (OpenCode Go, NovelAI and other compatible providers).
- For endpoints that require the existing Next.js server, configure an optional backend origin and route only those API requests there. The UI itself remains local.
- Identify which endpoints can be replaced by direct provider calls or existing Supabase/user-owned services, and which truly require the hosted Next.js backend.
- Do not embed private provider keys, Supabase service-role keys, or server secrets in the APK.

### C. Local data and migration

- Preserve the existing IndexedDB data model and storage libraries wherever possible.
- Add a deliberate first-run migration/import flow because a new local origin has a separate IndexedDB namespace.
- Never clear or overwrite old data automatically. Back up before migration and verify imported record counts.
- Evaluate Android-native secure storage only for credentials/tokens; keep bulk chat/database data in the existing local database unless a migration is justified.

### D. Native integration

- Retain the current Android bridge for file access, phone controls, notifications and downloads.
- Use Android Back handling together with the app's internal navigation stack so edge-swipe returns to the previous Float screen rather than exiting.
- Audit microphone/camera, downloads, OAuth external-browser handoff, push and lifecycle behavior on a real vivo device.

## Safe implementation sequence

1. Add a dedicated local-APK build mode without changing the existing hosted build or current WebView workflow.
2. Prove that the existing home screen and CSS can be packaged and rendered locally.
3. Add the API transport layer and test login, chat, image generation and settings against explicitly configured services.
4. Add storage migration and verify chat history/settings survive app updates.
5. Migrate remaining API-dependent features in groups; keep unsupported online features visibly unavailable rather than silently breaking them.
6. Only then make local mode the default APK launch path and generate a signed release.

## Acceptance criteria

- Airplane mode: app launches to the original Float UI; local navigation, theme, settings and previously stored local content remain usable.
- No Float website URL is loaded to display the home screen or local UI.
- Online chat/image features fail with a clear network/provider message when their configured services are unreachable, not with a blank screen.
- Existing UI layout, CSS, animation and interaction are visually regression-tested against the hosted build.
- Data migration is explicit, reversible via backup, and does not overwrite existing records.
- The hosted web build remains unchanged while local APK mode is being proven.
