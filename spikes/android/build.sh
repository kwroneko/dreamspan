#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ "${1:-}" != "--pack-only" ]; then
  (cd ../.. && VITE_ANDROID=1 npm run build)
fi
sh fetch.sh
python3 stage.py
cd .build
jdk="$PWD/jdk-21.0.8+9"
export PATH="$jdk/bin:$PATH"
rm -rf classes dex
mkdir -p classes dex headers
./aapt2 compile --dir ../res -o res.zip
./aapt2 link -I android.jar --manifest ../AndroidManifest.xml -o Dreamspan-Alpha.apk res.zip
javac --release 8 -classpath android.jar -d classes ../*.java
java -cp r8.jar com.android.tools.r8.D8 --min-api 29 --lib android.jar --output dex classes/org/dreamspan/alpha/*.class

# The JDK JNI function table uses the same ABI on these two LP64 targets.
# Freestanding C needs no Android sysroot. jni.h includes but never uses stdio.
touch headers/stdio.h
if ! command -v ld.lld >/dev/null; then
  export PATH="$PWD/usr/bin:$PATH" LD_LIBRARY_PATH="$PWD/usr/lib"
fi
for abi in arm64-v8a x86_64; do
  case "$abi" in
    arm64-v8a) arch=aarch64 ;;
    x86_64) arch=x86_64 ;;
  esac
  clang --target="$arch-linux-android29" -ffreestanding -fPIC -fno-stack-protector \
    -Iheaders -I"$jdk/include" -I"$jdk/include/linux" -O2 -c ../bridge.c -o bridge.o
  ld.lld -shared -z defs -z relro -z now -z max-page-size=16384 -soname libbridge.so \
    -o "bin/$abi/libbridge.so" bridge.o "bin/$abi/libnode.so"
done
python3 - <<'PY'
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED
with ZipFile('runtime.zip', 'w', ZIP_DEFLATED, compresslevel=3) as archive:
    for path in sorted(Path('stage').rglob('*')):
        if path.is_file() and not path.name.endswith(('.map', '.d.ts', '.d.cts', '.d.mts')):
            archive.write(path, path.relative_to('stage'))
with ZipFile('Dreamspan-Alpha.apk', 'a', ZIP_DEFLATED, compresslevel=3) as apk:
    apk.write('dex/classes.dex', 'classes.dex')
    apk.write('runtime.zip', 'assets/runtime.zip', compress_type=0)
    for abi in ('arm64-v8a', 'x86_64'):
        for file in ('libbridge.so', 'libnode.so', 'libc++_shared.so'):
            path = abi + '/' + file
            apk.write(('jni/' if file.startswith('libc++') else 'bin/') + path, 'lib/' + path)
PY
# Local, persistent test signature. Keep both files outside source control.
umask 077
if [ ! -f alpha.p12 ]; then
  python3 -c 'import secrets; print(secrets.token_hex(32))' > alpha.password
  keytool -genkeypair -keystore alpha.p12 -alias alpha -storepass:file alpha.password \
    -keyalg RSA -keysize 3072 -validity 3650 -dname "CN=Dreamspan Android Alpha"
fi
java -jar signer.jar -a Dreamspan-Alpha.apk --overwrite --ks alpha.p12 --ksAlias alpha \
  --ksPass "$(cat alpha.password)" --ksKeyPass "$(cat alpha.password)"
./aapt2 dump badging Dreamspan-Alpha.apk | grep -E "package:|native-code|launchable|sdkVersion|targetSdk|permission"
sha256sum Dreamspan-Alpha.apk
