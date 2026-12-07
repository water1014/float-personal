#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

TOOLS_DIR="$HOME/.float-android-build"
JAVA_DIR="$TOOLS_DIR/jdk-17"
ANDROID_HOME="$TOOLS_DIR/android-sdk"
GRADLE_DIR="$TOOLS_DIR/gradle-8.7"
mkdir -p "$TOOLS_DIR" "$ANDROID_HOME/cmdline-tools"

if [ ! -x "$JAVA_DIR/bin/java" ]; then
  curl -fL --retry 3 "https://api.adoptium.net/v3/binary/latest/17/ga/linux/x64/jdk/hotspot/normal/eclipse" -o "$TOOLS_DIR/jdk17.tar.gz"
  tar -xzf "$TOOLS_DIR/jdk17.tar.gz" -C "$TOOLS_DIR"
  FOUND_JDK="$(find "$TOOLS_DIR" -maxdepth 1 -type d -name 'jdk-17*' | head -n 1)"
  if [ -z "$FOUND_JDK" ]; then echo "JDK 17 extraction failed"; exit 1; fi
  mv "$FOUND_JDK" "$JAVA_DIR"
fi
export JAVA_HOME="$JAVA_DIR"
export PATH="$JAVA_HOME/bin:$PATH"

if [ ! -x "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" ]; then
  curl -fL --retry 3 "https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip" -o "$TOOLS_DIR/android-tools.zip"
  mkdir -p "$TOOLS_DIR/android-cmdline"
  unzip -q "$TOOLS_DIR/android-tools.zip" -d "$TOOLS_DIR/android-cmdline"
  mkdir -p "$ANDROID_HOME/cmdline-tools/latest"
  cp -R "$TOOLS_DIR/android-cmdline/cmdline-tools/." "$ANDROID_HOME/cmdline-tools/latest/"
fi
export ANDROID_HOME
export ANDROID_SDK_ROOT="$ANDROID_HOME"
export PATH="$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$PATH"

if [ ! -x "$GRADLE_DIR/bin/gradle" ]; then
  curl -fL --retry 3 "https://services.gradle.org/distributions/gradle-8.7-bin.zip" -o "$TOOLS_DIR/gradle.zip"
  unzip -q "$TOOLS_DIR/gradle.zip" -d "$TOOLS_DIR"
fi

yes | sdkmanager --licenses >/dev/null
sdkmanager "platforms;android-36" "build-tools;36.0.0" "platform-tools"

export NEXT_PUBLIC_OPENCODE_PROXY_ORIGIN="https://float-personal-git-feature-novelai-proxy-adapters-and-e99d.vercel.app"
export SHELL_PUSH_SERVER_URL="https://float-personal-git-feature-novelai-proxy-adapters-and-e99d.vercel.app"

npm ci
npm run build:android-local-ui

"$GRADLE_DIR/bin/gradle" -p android-shell -PfloatLocalUi=true -PfloatPreview=true assembleDebug

APK="android-shell/app/build/outputs/apk/debug/app-debug.apk"
test -s "$APK"
mkdir -p out
cp "$APK" out/float-preview.apk
sha256sum out/float-preview.apk
ls -lh out/float-preview.apk
