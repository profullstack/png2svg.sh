#!/bin/sh
set -eu

if [ "$(id -u)" -eq 0 ]; then
  # c0mpute restores files into a fresh volume whose root is owned by root.
  chown node:node /data
  exec setpriv --reuid=node --regid=node --clear-groups "$@"
fi

exec "$@"
