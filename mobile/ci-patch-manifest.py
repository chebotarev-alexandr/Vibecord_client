#!/usr/bin/env python3
"""Прописывает разрешения и версию в сгенерированный Capacitor-проект Android."""
import re
import sys

manifest, version = sys.argv[1], sys.argv[2]

perms = [
    "android.permission.INTERNET",
    "android.permission.ACCESS_NETWORK_STATE",
    "android.permission.RECORD_AUDIO",
    "android.permission.CAMERA",
    "android.permission.MODIFY_AUDIO_SETTINGS",
    "android.permission.POST_NOTIFICATIONS",
    "android.permission.FOREGROUND_SERVICE",
    "android.permission.FOREGROUND_SERVICE_MICROPHONE",
]

s = open(manifest, encoding="utf-8").read()
missing = [p for p in perms if f'android:name="{p}"' not in s]
if missing:
    add = "".join(f'    <uses-permission android:name="{p}" />\n' for p in missing)
    if "<uses-permission" in s:
        s = s.replace("<uses-permission", add + "    <uses-permission", 1)
    else:
        s = s.replace("<application", add + "\n    <application", 1)
    open(manifest, "w", encoding="utf-8").write(s)

gradle = manifest.rsplit("/src/main/", 1)[0] + "/build.gradle"
g = open(gradle, encoding="utf-8").read()
g = re.sub(r'versionName "[^"]*"', f'versionName "{version}"', g)
g = re.sub(r"versionName '[^']*'", f"versionName '{version}'", g)
open(gradle, "w", encoding="utf-8").write(g)

print("manifest permissions:", len(missing), "added; versionName ->", version)
