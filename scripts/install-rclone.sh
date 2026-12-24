#!/usr/bin/env bash
# Installe une version figée de rclone, seul outil qui reçoit les clés du bucket. Pour en changer :
# reprendre l'empreinte dans https://downloads.rclone.org/v<version>/SHA256SUMS.
set -euo pipefail

VERSION=1.76.1
SHA256=a_completer

name="rclone-v${VERSION}-linux-amd64"
folder=$(mktemp -d)
curl -fsSL --retry 3 "https://downloads.rclone.org/v${VERSION}/${name}.zip" -o "$folder/rclone.zip"
echo "${SHA256}  $folder/rclone.zip" | sha256sum --check
unzip -q -j "$folder/rclone.zip" "${name}/rclone" -d "$folder"
sudo install -m 755 "$folder/rclone" /usr/local/bin/rclone
rclone version | head -1
