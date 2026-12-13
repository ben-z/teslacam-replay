#!/usr/bin/env bash
set -euo pipefail

# The viewer renders a loading screen inside its root before React starts.
# Accept the empty mount point on older images during a rollback as well.
if ! grep -Fq '<div id="root">' "$1" ||
  ! grep -Eq '<script [^>]*src="(\./|/)assets/index-[A-Za-z0-9_-]+\.js"' "$1" ||
  ! grep -Eq '<link [^>]*href="(\./|/)assets/index-[A-Za-z0-9_-]+\.css"' "$1"; then
  echo "Expected the viewer mount point, application script and stylesheet in the frontend response." >&2
  exit 1
fi
