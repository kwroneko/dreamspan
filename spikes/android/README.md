# Dreamspan Android alpha 2

This is a private test build for Android 10 or later on arm64 or x86-64. The app runs the Dreamspan server and client on the phone. No PC or Termux is required. Generation uses the provider you configure. There is no model built into the APK.

The earlier [offline spike](SPIKE.md) used a synthetic model and a generated chat. **Dreamspan Alpha** installs alongside **Dreamspan Spike** and starts with its own empty library. Only the spike has been verified on a physical phone so far.

## Try it

1. Install `Dreamspan-Alpha.apk` and open **Dreamspan Alpha**. Pick **Get started**, or restore a previous alpha backup. Keep the system WebView up to date.
2. Open **Settings → Connections**. Add the provider you want, check the connection, and choose a model. Use a test credential with a low spending limit for the trial. A real request can incur charges.
3. To migrate from SillyTavern, follow the steps below. For individual files choose **Import → Import files**. Pick PNG, JSON or CHARX files in the Android file picker. Start a chat and send a message. Server updates, local command execution, local MCP programs and plugins are outside this build.
4. Switch to another app while a reply is streaming, then come back. Dreamspan asks Android to keep the stream alive briefly. Long replies, network changes, force-stops and memory pressure can still interrupt work. Check the reply before retrying.
5. Export a card or chat, choose a destination and wait for **Export saved**. An ordinary library export is for interoperability. Use an encrypted backup for a full copy.

## Move from SillyTavern on the same phone

1. Open your existing SillyTavern in the phone browser. In [User Settings → Account](https://github.com/SillyTavern/SillyTavern-Docs/blob/main/Usage/User_Settings/index.md#account-management), choose **Download Backup**. Save the ZIP to Downloads. Keep it private and keep the original ST installation until you have checked the result.
2. In Dreamspan choose **Import → Import from ZIP → Choose backup ZIP**. Pick the downloaded file as-is. You can also use an existing ZIP with the contents of an ST user folder at its root, a `default-user/` folder or a `data/<handle>/` tree.
3. Review the preview, choose a user if prompted and tap **Import**. Keep the app open. The report lists any skipped items and chats needing a character. Resolve those before restarting or opening another ZIP. Pick the ZIP again to recheck after an interruption.
4. Configure your provider in **Settings → Connections**. Provider keys and extensions are skipped. The importer supports characters, personas, lorebooks, chat-completion presets, groups, chats, swipes and branches. ST features without a Dreamspan equivalent may be skipped.

The phone needs free space for the temporary ZIP, extracted files and imported library. The alpha accepts unencrypted ZIPs up to 8 GiB with at most 100,000 entries and up to 8 GiB of recognized files. Individual import limits still apply. The private working files are cleared on the next ZIP selection or cold start. A SillyTavern ZIP goes through Import. **Restore a backup** replaces a library from an encrypted Dreamspan backup.

## Back up and restore

Finish ongoing edits, replies, imports and exports. Open **Settings → Account → Back up or restore…** and select **Close for backups**. Open the app again. It starts with the library closed so no database worker can change the files during transfer.

Choose **Create encrypted backup**, enter and confirm a passphrase of at least 12 characters, then save the `.dreamspan` file somewhere outside the app. Keep the passphrase separately. The backup includes stored API keys. The app cannot recover a lost passphrase. Browser drafts that have yet to reach the server are excluded.

To restore, select your own trusted backup, enter the passphrase and confirm **Replace library**. Restoring replaces your entire current library, so save a separate backup first. Leave enough free space for the restored library alongside the current one. Choose **Open Dreamspan** when done. A fresh install also offers **Restore a backup** before opening the library.

Anyone who can open the app on your unlocked phone can access its library and use its connections. Uninstalling or clearing app storage erases local data. Keep independent copies during the alpha.

## Build and verify

Use x86-64 Linux, Node 24, npm, Git, Python 3, curl, unzip, GNU tar with xz/zstd, binutils, Clang and LLD. The build downloads checksum-pinned tools into the ignored `.build/` directory, including the full [mobile Node 24.22.1-0 prerelease](https://github.com/fogtape/nodejs-mobile/releases/tag/v24.22.1-0). It takes the two C++ runtime libraries from a pinned React Android AAR. It does not need a global Android SDK or Gradle.

From the repository root in an isolated checkout run

```sh
npm ci --no-audit --no-fund
sh spikes/android/build.sh
python3 spikes/android/smoke.py
```

The build sets `VITE_ANDROID=1` for the client and rebuilds the production workers. Run a normal `npm run build` before using this checkout as a web server again. The APK lands at `spikes/android/.build/Dreamspan-Alpha.apk`. Keep `alpha.p12` and `alpha.password` private and backed up. Replacing the signing key prevents an in-place update. Increment the manifest version code for the next release.

The smoke test checks the APK's two native library sets, entry symbols and alignment. It extracts the signed payload into a fresh temporary directory and runs it with Linux Node. Test fixtures and the local HTTP model are added only to that directory. The test covers local authentication and origin checks, synthetic SillyTavern ZIP import with a linked character and two swipes, damaged and unsafe ZIP rejection, a generated PNG, model credentials, streaming, thumbnails, card and chat exports, force-stop recovery, encrypted backup and replacement, and another generation with the restored credential. Separate Java checks cover damaged archives, wrong passwords, interrupted replacement and a clean install.

## Before wider testing

Verify the alpha on physical phones, including 16 KiB page devices. Exercise provider DNS and TLS, keyboard and back behavior, the document pickers, a full backup and restore, and a long conversation under memory pressure. Check notification and background behavior while streaming and after network changes. Measure the app and separate WebView renderer together. Review signing, runtime provenance, third-party notices and redistribution terms before public distribution.

## Alpha 2 verification, 2026-12-17

The 169.24 MiB APK has the same signing certificate as alpha 1. On Linux the signed payload previewed and imported a synthetic ST backup. The linked character and both swipes survived a forced process stop and an encrypted backup round trip. The picker, WebView and large real libraries still need Android testing.

## Alpha 1 verification, 2026-12-15

The locally signed two-ABI APK measured 169.2 MiB. The signed-payload Linux smoke test passed on all three launches, including a new streamed reply with the stored test credential and card and chat exports after each restart.

| Linux Node process | HTTP ready | Peak RSS |
| --- | ---: | ---: |
| New profile | 4.213 s | 521 MiB |
| After forced stop | 3.562 s | 502 MiB |
| After encrypted restore | 3.906 s | 499 MiB |

One run per row. The timings begin inside the JavaScript entry point, excluding extraction. The Linux probe and model run outside the measured process. These numbers exclude Android and WebView memory and are not directly comparable to the old in-process spike test.
