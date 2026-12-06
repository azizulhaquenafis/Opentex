#!/bin/zsh
cd -- "${0:a:h}" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
exec node scripts/start-offline.mjs --open
