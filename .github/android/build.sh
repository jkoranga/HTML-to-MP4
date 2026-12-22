#!/usr/bin/env bash
set -euo pipefail
# Run from the repository root after preparing the front end.
sdk=${ANDROID_HOME:?Set ANDROID_HOME to the Android SDK root}
tools="$sdk/build-tools/36.0.0"
platform="$sdk/platforms/android-36/android.jar"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
mkdir -p "$tmp"/{assets/www,classes,res/drawable}
# Copy only the web client. Server code and credentials stay outside the APK.
cp -R web/. "$tmp/assets/www/"
test -s "$tmp/assets/www/index.html"
if find "$tmp/assets" \( -type l -o -name '.env*' -o -name '*.pem' -o -name '*.key' \) -print -quit | grep -q .; then
  echo 'Unsafe file in client bundle' >&2
  exit 1
fi
code=${GITHUB_RUN_NUMBER:-1}
cat >"$tmp/AndroidManifest.xml" <<XML
<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.jkoranga.htmltomp4" android:versionCode="$code" android:versionName="1.$code">
  <uses-sdk android:minSdkVersion="24" android:targetSdkVersion="36"/>
  <uses-permission android:name="android.permission.INTERNET"/>
  <application android:label="HTML to MP4" android:icon="@drawable/icon" android:allowBackup="false" android:usesCleartextTraffic="false" android:theme="@android:style/Theme.Material.Light.NoActionBar">
    <activity android:name=".MainActivity" android:exported="true" android:windowSoftInputMode="adjustResize">
      <intent-filter>
        <action android:name="android.intent.action.MAIN"/>
        <category android:name="android.intent.category.LAUNCHER"/>
      </intent-filter>
    </activity>
  </application>
</manifest>
XML
cp .github/android/icon.xml "$tmp/res/drawable/"
"$tools/aapt2" compile --dir "$tmp/res" -o "$tmp/res.zip"
"$tools/aapt2" link -I "$platform" --manifest "$tmp/AndroidManifest.xml" -A "$tmp/assets" -o "$tmp/client.apk" "$tmp/res.zip"
javac --release 8 -classpath "$platform" -d "$tmp/classes" .github/android/MainActivity.java
"$tools/d8" --lib "$platform" --min-api 24 --output "$tmp" "$tmp/classes"/com/jkoranga/htmltomp4/*.class
(cd "$tmp" && zip -q client.apk classes.dex)
"$tools/zipalign" -f 4 "$tmp/client.apk" "$tmp/aligned.apk"
if [[ -n "${APK_KEYSTORE_BASE64:-}" ]]; then
  printf '%s' "$APK_KEYSTORE_BASE64" | base64 -d > "$tmp/app.p12"
  : "${APK_KEYSTORE_PASSWORD:?Missing APK_KEYSTORE_PASSWORD}"
else
  export APK_KEYSTORE_PASSWORD=$(openssl rand -hex 20)
  keytool -genkeypair -noprompt -keystore "$tmp/app.p12" -storetype PKCS12 -storepass:env APK_KEYSTORE_PASSWORD -alias android -keyalg RSA -keysize 2048 -validity 3650 -dname 'CN=HTML to MP4 Test'
fi
apk="html-to-mp4.apk"
"$tools/apksigner" sign --ks "$tmp/app.p12" --ks-pass env:APK_KEYSTORE_PASSWORD --out "$apk" "$tmp/aligned.apk"
"$tools/apksigner" verify "$apk"
unzip -tq "$apk"
"$tools/aapt" dump badging "$apk" > "$tmp/info"
grep -F "package: name='com.jkoranga.htmltomp4'" "$tmp/info"
