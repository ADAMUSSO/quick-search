#!/usr/bin/env bash
# Builds the zip for extensions.gnome.org into dist/.
set -euo pipefail
cd "$(dirname "$0")"
# gnome-extensions pack crashes when the output directory is missing
mkdir -p dist
gnome-extensions pack --force --out-dir=dist --extra-source=../LICENSE \
    --extra-source=calculator.js \
    --extra-source=drives.js \
    --extra-source=searchPopup.js \
    quick-search@adamusso
ls -l dist/
