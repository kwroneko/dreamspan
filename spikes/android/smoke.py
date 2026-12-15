"""Targeted Linux check of the signed APK's runtime. Never points at an existing profile."""
import http.client
from pathlib import Path
import subprocess
import tempfile
import time
from zipfile import ZipFile

build = Path(__file__).resolve().parent / ".build"
apk = build / "Dreamspan.apk"
node = build / "node-v24.22.1-linux-x64/bin/node"


def boot(home, expected):
    ready = home / "ready"
    ready.unlink(missing_ok=True)
    env = {"HOME": str(home), "PATH": "/usr/bin:/bin", "TMPDIR": str(home)}
    start = time.monotonic()
    process = subprocess.Popen([node, "--optimize-for-size", home / "runtime/boot.mjs", ready], cwd=home, env=env)
    try:
        while not ready.exists():
            if process.poll() is not None or time.monotonic() - start > 80:
                raise RuntimeError("Server exited or failed to start")
            time.sleep(0.05)
        fields = ready.read_text().splitlines()
        assert len(fields) == 3, fields[0]
        port, cookie, message = fields
        assert message.startswith(expected)
        for route, headers, expected_status in [
            ("/healthz", {}, 403),
            ("/rpc", {"Connection": "Upgrade", "Upgrade": "websocket"}, 403),
            ("/", {"Cookie": cookie, "Origin": "https://other.invalid"}, 403),
            ("/", {"Cookie": cookie, "Origin": f"http://127.0.0.1:{port}"}, 200),
        ]:
            connection = http.client.HTTPConnection("127.0.0.1", int(port), timeout=3)
            try:
                connection.request("GET", route, headers=headers)
                assert connection.getresponse().status == expected_status
            finally:
                connection.close()
        time.sleep(2)
        print("HTTP/upgrade gates OK", flush=True)
        for line in Path(f"/proc/{process.pid}/status").read_text().splitlines():
            if line.startswith(("VmHWM:", "VmRSS:")):
                print(line, flush=True)
    finally:
        process.kill()
        process.wait(timeout=5)
    assert process.returncode == -9


with tempfile.TemporaryDirectory(prefix="dreamspan-spike-") as directory:
    home = Path(directory)
    with ZipFile(apk) as package:
        for abi in ["arm64-v8a", "x86_64"]:
            for name in ["libbridge.so", "libnode.so", "libc++_shared.so"]:
                path = package.extract("lib/" + abi + "/" + name, home)
                headers = subprocess.check_output(["readelf", "-lW", path], text=True)
                loads = [line.split()[-1] for line in headers.splitlines() if line.strip().startswith("LOAD")]
                assert loads and all(int(n, 16) >= 16384 for n in loads)
            bridge = subprocess.check_output(["nm", "-D", home / "lib" / abi / "libbridge.so"], text=True)
            assert " T Java_org_dreamspan_spike_Main_startNode" in bridge
            assert " U _ZN4node5StartEiPPc" in bridge
            symbols = subprocess.check_output(["nm", "-D", home / "lib" / abi / "libnode.so"], text=True)
            assert " T _ZN4node5StartEiPPc" in symbols
        payload = package.extract("assets/runtime.zip", home)
    with ZipFile(payload) as runtime:
        print("APK bytes", apk.stat().st_size, "runtime bytes", sum(f.file_size for f in runtime.infolist()),
              "files", len(runtime.infolist()), flush=True)
        assert not any(name.endswith(".node") for name in runtime.namelist())
        runtime.extractall(home / "runtime")
    boot(home, "PNG + reply")
    boot(home, "Restored reply")
    print("PASS signed payload on Linux, SIGKILL and restart")
