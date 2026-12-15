# Dreamspan standalone Android spike

> Historical results for commit `ee18178b6`. The current alpha has a separate [build and test guide](README.md).

**Standalone feasibility confirmed on one Android phone.** The embedded server, SQLite workers and WebView ran together, and saved messages survived a force-stop. The spike uses a synthetic provider. Real provider access, device coverage and memory use under load still need testing before distribution.

This is an isolated synthetic experiment. Do not enter credentials or use personal data. It has a dedicated application ID, a locally generated test signing key and no upgrade or migration path for real user data.

## Reproduce

From the repository root on x86-64 Linux, use Node 24, npm, Git, Python 3, curl, unzip, GNU tar with xz/zstd, binutils, Clang and LLD. The build host used Clang 22.1.8. With LLVM 22 on Arch and no ld.lld, the script can unpack the matching linker locally. No system SDK, SDK license acceptance, Gradle installation or root access was needed to build.

```sh
npm ci --no-audit --no-fund
npm run build
sh spikes/android/build.sh
python3 spikes/android/smoke.py
```

Everything specific to the spike builds under `.build/` next to this file. The result is `.build/Dreamspan.apk`. Keep the private test key `.build/spike.p12` local. It has a disposable password and is unsuitable for releases. Rebuilding can change the Vite build ID, timestamps and signature. The branch does not contain binaries or the key.

- `fetch.sh` pins and checksums the [full Android Node 24.22.1-0 prerelease](https://github.com/fogtape/nodejs-mobile/releases/tag/v24.22.1-0), a JDK, Android API 35 compile jar, AAPT2, D8, signer and Linux Node 24.22.1. The mobile archive omits its required shared C++ runtime. The build extracts only the two matching libc++ libraries from the pinned React Android AAR. No React Native framework is used.
- `stage.py` installs the locked server and shared production workspaces, omits native desktop modules and keeps Sharp WASM 0.35.5. It copies tracked application sources, the Vite client and the stamped writer, reader and format bundles. Two substitutions in the staged sources connect the private HTTP server and the in-memory provider transport. The regular server and client remain untouched.
- `build.sh` compiles the Activity and a freestanding JNI shim, packages arm64-v8a and x86_64, aligns, signs and verifies. Minimum Android 10 (API 29), target API 35. Native libraries are compressed for extraction at install time. The smoke check verifies 16 KiB ELF load alignment and matching JNI and Node startup symbols in the APK. These static checks cannot establish runtime compatibility.
- `smoke.py` extracts the APK into a new temporary directory outside the checkout. It runs the packaged entry point with the same V8 flag on Linux, checks authenticated access and HTTP/upgrade refusals, measures the process, sends SIGKILL, then launches again with the same private state. It removes its synthetic directory on exit.

## What runs

The Activity unpacks the code into internal, no-backup storage, keeps data in a separate sibling directory, and starts Node once per process on a dedicated thread via `node::Start`. The process can die with the app. It has no background service. An Activity recreation reuses the process. The Activity and Node share the app process, so a fatal native crash or Node exit can take down the app.

Node first tests an actual FTS5 insert and MATCH in a worker. It then imports Dreamspan’s TypeScript entry point with production bundles and one ordinary reader. Dreamspan retains its dedicated planning reader, writer and format workers. The server’s existing instance lock remains unchanged. On the first successful run the probe imports a generated CCv2 PNG over HTTP, attaches it to a new chat, sends a message over Effect’s WebSocket RPC and generates a reply. The mock checks the assembled request for both the card description and the user message, then returns OpenAI-compatible SSE chunks. The client SDK and Dreamspan decode and save the reply. The probe checks the completed version, cast and WebP thumbnail. On restart it reads the same IDs from a small marker and checks them against the database and media again. Deleting the fixture or killing the first setup before the marker is saved can require clearing this test app’s data or leave duplicate fixtures.

The listener uses an ephemeral IPv4 loopback port. A fresh 256-bit capability gates HTTP and WebSocket dispatch before assigning the fixed proxy identity. Node hands the port and capability to the Activity through a private, single-use file. The app sets an HttpOnly, SameSite=Strict cookie before opening the client. The URL contains no credential. The WebView restricts navigation and resources to the exact origin, denies file/content access and exposes no JavaScript bridge. Cookies are host-scoped across ports, so maintaining the WebView allowlist and the server’s origin and host checks matters.

Plugin loading, update checks, card sources, MCP programs, host folders and unsandboxed commands are off. The spike also blocks main-thread Node child spawning and limits ordinary outgoing Node TCP connections to this listener. These prototype guards do not provide OS isolation. The full UI still shows unsupported controls. There is no user file picker, real inference, background execution, general connection support or production hardening. Review runtime provenance, third-party notices and redistribution terms before sharing builds.

## Results on 2026-12-15

Built from Dreamspan base `0c0db9e8a`. The two-ABI APK was 177,411,001 bytes (169.19 MiB), SHA-256 `6c78e0c310ee4b53c74318cd49575024edc7a4d2463e061431ac6a36a2ee749d`. V3 signature and zip alignment verified. Unpacking the runtime writes 226,024,840 bytes across 11,601 files. Budget roughly 500 MiB for the APK, one ABI’s extracted libraries and unpacked code, plus filesystem overhead, app data and installation headroom.

The final targeted Linux test passed. The extracted payload served the client HTML, a hashed JS asset and matching build ID. It passed FTS5, PNG import, WebP thumbnail, synthetic model request and exact saved reply checks. HTTP and WebSocket upgrade requests without the capability and a cross-origin HTTP request were refused. The second launch recovered the original cast, media and reply after SIGKILL.

| Linux x86-64, Node 24.22.1 | HTTP ready | Probe done | RSS at ready | RSS after probe | Peak RSS through 2 s later |
| --- | ---: | ---: | ---: | ---: | ---: |
| Fresh directory | 4.397 s | 6.458 s | 465 MiB | 665 MiB | 692 MiB |
| After forced kill | 3.979 s | 4.120 s | 449 MiB | 451 MiB | 511 MiB |

One run per row, measured from JavaScript entry, excluding archive extraction. Peak is Linux VmHWM for the whole Node process including workers. No Android libraries, ART, WebView renderer or UI interactions ran in this test. The Linux smoke check cannot predict Android memory pressure.

Early failures and adjustments:

- A request made immediately on TCP listen hung before Effect had installed its HTTP handler. Startup now waits for the handler.
- Compiling against just the Android boot class path lacked the lambda metafactory. The build uses JDK 8 API compatibility, Android classes on the compile class path and D8.
- An early Linux run peaked at 907 MiB on first boot. The final package passes `--optimize-for-size` and constructs the synthetic PNG with zlib to avoid loading an extra copy of Sharp in the main thread. The format and thumbnail workers still have only the WASM fallback. Memory remains a major risk.

## Physical Android trial

On first launch the phone displayed **PNG + reply** and **FTS5**. The WebView rendered the Lighthouse chat and accepted an additional message. After force-stopping the app in Android settings and reopening it, the tester confirmed **Restored reply** and that the additional message was still present. This checks persistence of completed writes. Interruption during streaming remains untested.

| First launch on one phone | Elapsed time | App process RSS |
| --- | ---: | ---: |
| Runtime extraction | 1.889 s | — |
| HTTP ready | 2.110 s | 532 MiB |
| Synthetic probe complete | 3.195 s | 657 MiB |

HTTP readiness and probe completion are both measured from JavaScript entry, after extraction. The RSS readings are snapshots of the process hosting Node and the Activity. They exclude the separate WebView renderer and do not establish peak memory use. Device model, Android version and page size were not recorded.

## Repeat on additional devices

1. Install the APK on a disposable Android 10+ arm64 device with a current system WebView or an x86_64 emulator. Disconnect external networking. Open **Dreamspan Spike**.
2. Check for **PNG + reply** and **FTS5** in the status line. It reports milliseconds and RSS at HTTP readiness and probe completion, plus extraction time. Confirm the real client renders and the Lighthouse chat shows “The lighthouse blinks twice.” Send another synthetic message and confirm a reply.
3. Force-stop the app after the reply finishes. Reopen it and check **Restored reply**, the same story and the extra turn. Measure total app and WebView renderer memory under load and after backgrounding. Repeat on a physical arm64 phone, including a 16 KiB page device.
4. Treat any native startup failure, unsupported TypeScript/SQLite/worker/WASM feature, refused WebView cookie or WebSocket, lost write, excessive memory or low-memory process kill as a blocker.
