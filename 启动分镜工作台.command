#!/bin/zsh
set -eu
cd -- "${0:A:h}"
if ! command -v node >/dev/null; then
  for nvmBin in "$HOME"/.nvm/versions/node/*/bin(NOn); do
    if [[ -x "$nvmBin/node" ]]; then
      export PATH="$nvmBin:$PATH"
      break
    fi
  done
fi
if ! command -v node >/dev/null || ! command -v npm >/dev/null; then
  print -u2 '请先安装 Node.js 22 或以上版本。'
  exit 1
fi
if curl -fsS --max-time 1 -H 'X-H3-Workbench: 1' http://127.0.0.1:3418/api/state >/dev/null 2>&1; then
  open http://127.0.0.1:3418
  exit 0
fi
if [[ ! -d node_modules/playwright ]]; then
  npm ci --no-audit --no-fund
fi
exec node src/server.mjs --open
