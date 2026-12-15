#!/bin/sh
# Linux x86_64. Downloads stay in this ignored worktree directory.
set -eu
cd "$(dirname "$0")"
mkdir -p .build
cd .build
get() {
  if [ ! -f "$1" ]; then
    curl -fsSL --retry 2 -o "$1.part" "$3"
    echo "$2  $1.part" | sha256sum -c -
    mv "$1.part" "$1"
  fi
  echo "$2  $1" | sha256sum -c -
}

get node.zip d6fd9f610fe5d81fede8f0d400c5a62723247725a19831835f15abf4f0604250 \
  https://github.com/fogtape/nodejs-mobile/releases/download/v24.22.1-0/nodejs-mobile-android-24.22.1-0.zip
get jdk.tar.gz f2dc5418092c43003db8f9005c4a286e1c0104fea96ccdd49e8ebd037cac9219 \
  https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.8%2B9/OpenJDK21U-jdk_x64_linux_hotspot_21.0.8_9.tar.gz
get aapt.jar 8cedaf4d9166beac9074d96eda54792158507f9e7aa65b0e4daa0e86aa511ded \
  https://dl.google.com/dl/android/maven2/com/android/tools/build/aapt2/8.9.1-12782657/aapt2-8.9.1-12782657-linux.jar
get r8.jar 204b2fc2b0f4e888dc0ef748b58090def1bf4185068d36abbb94841dbc7107a8 \
  https://dl.google.com/dl/android/maven2/com/android/tools/r8/8.9.35/r8-8.9.35.jar
get android.jar 4566663c3876e022b4fa4ced8c8697c4ab1688267f090114fd92d027b32e619b \
  https://raw.githubusercontent.com/Sable/android-platforms/1e98db1a199e8f7f85541af26bfc27019501b132/android-35/android.jar
get signer.jar e1299fd6fcf4da527dd53735b56127e8ea922a321128123b9c32d619bba1d835 \
  https://github.com/patrickfav/uber-apk-signer/releases/download/v1.3.0/uber-apk-signer-1.3.0.jar
# Only libc++_shared.so is used from this archive.
get react.aar 4ae61f40ffcd8b18559e75da0f43f433d7edb2da6f272e749695627bad6c2fe0 \
  https://repo.maven.apache.org/maven2/com/facebook/react/react-android/0.81.4/react-android-0.81.4-release.aar
get linux.tar.xz 6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6 \
  https://nodejs.org/dist/v24.22.1/node-v24.22.1-linux-x64.tar.xz
if ! command -v ld.lld >/dev/null; then
  # Optional Arch Linux fallback for hosts with LLVM 22 but no linker.
  get lld.tar.zst 3032282365f09110922c8df0ef6afc56be2427b9396044334e22dced1aadc31c \
    https://archive.archlinux.org/packages/l/lld/lld-22.1.8-1-x86_64.pkg.tar.zst
  tar xf lld.tar.zst
fi
tar xf linux.tar.xz node-v24.22.1-linux-x64/bin/node
tar xf jdk.tar.gz
unzip -qo node.zip 'bin/arm64-v8a/libnode.so' 'bin/x86_64/libnode.so'
unzip -qo react.aar 'jni/*/libc++_shared.so'
unzip -qo aapt.jar aapt2
chmod +x aapt2
