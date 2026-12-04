#!/usr/bin/env bash
# Regenerates the raster icons in assets/ from assets/crowl-icon.svg.
# Needs rsvg-convert and ImageMagick (magick).
set -euo pipefail
cd "$(dirname "$0")/../assets"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
for size in 16 32 48 180 512; do
  rsvg-convert -w "$size" -h "$size" crowl-icon.svg -o "$tmp/crowl-icon-$size.png"
done
magick $tmp/crowl-icon-16.png $tmp/crowl-icon-32.png $tmp/crowl-icon-48.png favicon.ico
# Copyright and author text chunks in the PNGs.
for f in 180 512; do
  magick "$tmp/crowl-icon-$f.png" -set Copyright "© 2026 NFW Web Studio, https://www.nfw.run, all rights reserved" -set Author "NFW Web Studio" "$tmp/crowl-icon-$f.png"
done
cp $tmp/crowl-icon-180.png apple-touch-icon.png
cp $tmp/crowl-icon-512.png icon-512.png
