#!/usr/bin/env bash
# Runs the bin/local-gate tests (stdlib unittest, fake gh, no network). Run: bash bin/test-local-gate.sh
set -uo pipefail
cd "$(dirname "$0")"
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest "$@" test_local_gate.py
