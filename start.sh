#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

echo "========================================================"
echo "  PRTS // Arknights Vector Vault"
echo "  Starting local server... (Press Ctrl+C to stop)"
echo "========================================================"
echo ""

if command -v python3 >/dev/null 2>&1; then
  exec python3 scripts/serve.py "$@"
elif command -v python >/dev/null 2>&1; then
  exec python scripts/serve.py "$@"
else
  echo "[Error] Python 3 not found. Please install Python 3 first."
  exit 1
fi
