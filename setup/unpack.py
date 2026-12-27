"""Run by the setup with the Python it brings: unpacks parts/*.tar.xz, side by side.

    python unpack.py PARTS DESTINATION
"""

import glob
import os
import sys
import tarfile
from concurrent.futures import ThreadPoolExecutor


def unpack(path):
    with tarfile.open(path, "r:xz") as tar:
        tar.extractall(sys.argv[2], filter="data")


parts = glob.glob(os.path.join(glob.escape(sys.argv[1]), "*.tar.xz"))
if not parts:
    sys.exit("nothing to unpack")
with ThreadPoolExecutor() as pool:
    list(pool.map(unpack, parts))
