#!/usr/bin/env bash
# Waits until npm serves a version of each package named. npm accepts a publish at once, but can
# take minutes to offer it, and has no event for when it does.
# Usage: wait-for-npm.sh VERSION PACKAGE...
set -euo pipefail

version="$1"
shift

for package in "$@"; do
  pause=5
  waited=0
  # Some npm versions exit 0 with no output for a missing version, so the output decides.
  until [ -n "$(npm view --prefer-online "$package@$version" version 2>/dev/null)" ]; do
    if [ "$waited" -ge 1200 ]; then
      echo "npm still does not serve $package@$version after 20 minutes" >&2
      exit 1
    fi
    sleep "$pause"
    waited=$((waited + pause))
    pause=$((pause * 2 < 60 ? pause * 2 : 60))
  done
  echo "npm serves $package@$version (waited ${waited}s)"
done
