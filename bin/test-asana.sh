#!/usr/bin/env bash
# Runs the bin/asana unit tests (stdlib unittest, no network). Run: ./test-asana.sh
set -uo pipefail
cd "$(dirname "$0")"
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest test_asana.py
