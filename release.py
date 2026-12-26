#!/usr/bin/env python
"""Make a release that installed copies of VidGrab update themselves to.

    python release.py 1.7.0     set the version, build, and sign the update
    python release.py --new-key make the signing key (once, ever)

Write what is new under "## 1.7.0" in CHANGELOG.md first: people see those lines
before they agree to the update. Then commit and push. Copies look for a release
once a day, and when a download fails.

The private key is ~/.vidgrab/release-key.pem. It must never be in the repository.
Keep a backup: without it, installed copies cannot be updated any more.
"""

import argparse
import base64
import hashlib
import json
import os
import re
import sys

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

import build

ROOT = build.ROOT
KEY = os.path.join(os.path.expanduser("~"), ".vidgrab", "release-key.pem")


def path(*parts):
    return os.path.join(ROOT, *parts)


def substitute(name, pattern, new):
    with open(path(*name.split("/")), encoding="utf-8", newline="") as fh:
        text = fh.read()
    text, n = re.subn(pattern, lambda _: new, text, count=1, flags=re.S)
    if n != 1:
        sys.exit(f"{name}: nothing matches {pattern}")
    with open(path(*name.split("/")), "w", encoding="utf-8", newline="") as fh:
        fh.write(text)


def new_key():
    if os.path.exists(KEY):
        sys.exit(f"{KEY} already exists. Installed copies only trust that one.")
    key = rsa.generate_private_key(public_exponent=65537, key_size=3072)
    os.makedirs(os.path.dirname(KEY), exist_ok=True)
    with open(KEY, "xb") as fh:
        fh.write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                   serialization.NoEncryption()))
    digits = f"{key.public_key().public_numbers().n:x}"
    lines = "\n".join(f'    "{digits[i:i + 96]}"' for i in range(0, len(digits), 96))
    substitute("native/self_update.py", r"KEY_N = int\(\n.*?, 16\)", f"KEY_N = int(\n{lines}, 16)")
    print("wrote", KEY)


def write_json(name, data):
    os.makedirs(path("updates"), exist_ok=True)
    with open(path("updates", name), "w", encoding="utf-8", newline="\n") as fh:
        json.dump(data, fh, indent=2)
        fh.write("\n")


def digest(name):
    with open(path(name), "rb") as fh:
        return hashlib.sha256(fh.read()).hexdigest()


def notes(version):
    with open(path("CHANGELOG.md"), encoding="utf-8") as fh:
        found = re.search(rf"^## {re.escape(version)}\b.*?\n(.*?)(?=^## |\Z)", fh.read(), flags=re.S | re.M)
    lines = re.findall(r"^- (.+)$", found[1], flags=re.M) if found else []
    if not lines:
        sys.exit(f'CHANGELOG.md has no "- ..." lines under "## {version}".')
    return lines


def release(version):
    news = notes(version)
    with open(KEY, "rb") as fh:
        key = serialization.load_pem_private_key(fh.read(), None)
    sys.path.insert(0, path("native"))
    import self_update
    if key.public_key().public_numbers().n != self_update.KEY_N:
        sys.exit("The key does not belong to KEY_N in native/self_update.py.")

    substitute("extension/manifest.json", r'"version": "[\d.]+"', f'"version": "{version}"')
    substitute("native/vidgrab_host.py", r'HOST_VERSION = "[\d.]+"', f'HOST_VERSION = "{version}"')
    build.main([])

    payload = json.dumps({"version": version, "notes": news,
                          "files": {n: digest(n) for n in ("VidGrab-Chrome.zip", "vidgrab.xpi")}})
    signature = key.sign(payload.encode("utf-8"), padding.PKCS1v15(), hashes.SHA256())
    if not self_update.verify(payload.encode("utf-8"), signature):
        sys.exit("The helper would refuse this signature.")
    write_json("release.json", {"payload": payload, "signature": base64.b64encode(signature).decode()})
    print(f"\nVidGrab {version} is ready. To publish it:\n"
          f'    git add -A\n    git commit -m "VidGrab {version}"\n    git push')


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Make a VidGrab release.")
    ap.add_argument("version", nargs="?")
    ap.add_argument("--new-key", action="store_true")
    args = ap.parse_args()
    if args.new_key:
        new_key()
    elif re.fullmatch(r"\d+\.\d+\.\d+", args.version or ""):
        release(args.version)
    else:
        ap.error("give a version such as 1.7.0")
