#!/bin/sh
# Run the frgmnt web panel as a rootless Podman container without systemd
# units, with the same hardening as frgmnt.container (Quadlet). Run it again
# to replace the container, e.g. after "make image": the data volume stays.
#
#   deploy/podman/frgmnt-run.sh
#   systemctl --user enable podman-restart.service   # start it at boot
#   loginctl enable-linger "$USER"                    # ... without a login
#
# Then: podman stop|start|restart frgmnt, podman logs -f frgmnt.
# The network is rootless Podman's own (pasta on Podman 5): a namespace of
# its own, and the port is published on the host's loopback only.
# --restart=unless-stopped: Podman restarts the panel when it fails, and
# podman-restart.service starts it after a reboot unless you stopped it.
#
# Environment: FRGMNT_IMAGE (localhost/frgmnt:latest), FRGMNT_PORT (8080,
# on the host's loopback), FRGMNT_VOLUME (frgmnt-data), FRGMNT_LISTS
# (~/frgmnt-lists: name lists the panel offers under "Files on the
# server", mounted read-only on /data/lists).
set -eu

image=${FRGMNT_IMAGE:-localhost/frgmnt:latest}
port=${FRGMNT_PORT:-8080}
volume=${FRGMNT_VOLUME:-frgmnt-data}

lists=${FRGMNT_LISTS:-$HOME/frgmnt-lists}
podman volume exists "$volume" || podman volume create "$volume" >/dev/null

# The lists folder is relabeled for the container (:z): it must be a
# folder of its own, never the home directory itself.
case "$lists" in
    /|"$HOME"|"$HOME"/) echo "FRGMNT_LISTS must be a folder of its own, not $lists" >&2; exit 1 ;;
esac
mkdir -p "$lists"

exec podman run --detach --replace --name frgmnt \
    --pull=never \
    --restart unless-stopped \
    --publish "127.0.0.1:$port:8080" \
    --volume "$volume:/data:rw,nodev,nosuid,noexec" \
    --volume "$lists:/data/lists:ro,z,nodev,nosuid,noexec" \
    --user 10001:10001 \
    --group-add 0 \
    --read-only --read-only-tmpfs=false \
    --tmpfs /tmp:rw,noexec,nosuid,nodev,mode=1777 \
    --cap-drop all --security-opt no-new-privileges \
    --init --http-proxy=false \
    --log-driver journald --stop-timeout 60 \
    "$image"
