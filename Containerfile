# frgmnt in a small rootless container: the static Go binary on Alpine.
#
#   podman build -t localhost/frgmnt:latest .       (or: make image)
#
# The image runs the web panel as an unprivileged user (uid 10001) and keeps
# everything it writes in the /data volume. The runtime hardening (read-only
# root filesystem, no capabilities, no new privileges, the port published on
# the host's loopback only) is in deploy/podman/frgmnt.container and in the
# README section "Container (Podman)".

ARG GO_IMAGE=docker.io/library/golang:1.27-alpine3.25
ARG ALPINE_IMAGE=docker.io/library/alpine:3.25

# ---- build: a static binary (no CGO, SQLite is pure Go) ----
FROM ${GO_IMAGE} AS build
WORKDIR /src
# Build with the Go of the image, never a toolchain go.mod could ask for.
ENV CGO_ENABLED=0 GOTOOLCHAIN=local

# go.mod, go.sum, cmd/ and internal/: .dockerignore keeps out the rest.
# One COPY and one RUN on purpose: rootless Podman without native overlay
# diff walks the whole Go toolchain for every layer it commits.
COPY . ./
# The flags of "make unified". The cache mounts keep the modules and the
# compiled packages between builds: SQLite alone takes minutes on one CPU.
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    go mod download \
 && go mod verify \
 && go build -trimpath -ldflags="-s -w" -o /out/frgmnt ./cmd/frgmnt \
 && /out/frgmnt version

# ---- runtime: Alpine, the binary and an unprivileged user ----
FROM ${ALPINE_IMAGE}

LABEL org.opencontainers.image.title="frgmnt" \
      org.opencontainers.image.description="Fragment.com username checker: console mode and web panel" \
      org.opencontainers.image.source="https://github.com/cyberanchor/frgmnt" \
      org.opencontainers.image.licenses="MIT"

# uid/gid 10001, a user that exists nowhere on the host. /data is the only
# directory the program writes to: database, settings, access key, page
# cache, traces, and the lists and results of the console mode.
RUN addgroup -S -g 10001 frgmnt \
 && adduser -S -D -H -h /data -s /sbin/nologin -G frgmnt -u 10001 frgmnt \
 && install -d -o frgmnt -g frgmnt -m 0755 /data

COPY --from=build /out/frgmnt /usr/local/bin/frgmnt

USER 10001:10001
WORKDIR /data
ENV HOME=/data TMPDIR=/tmp
VOLUME ["/data"]
EXPOSE 8080/tcp
STOPSIGNAL SIGTERM

# The panel listens on every address of the container's own network
# namespace, which only a port published by Podman reaches. -allow-host
# keeps the Host check against DNS rebinding on for that address: the panel
# answers to loopback names (127.0.0.1, localhost) only, which is what
# "ssh -L" gives the browser.
ENTRYPOINT ["/usr/local/bin/frgmnt"]
CMD ["web", "-addr", "0.0.0.0:8080", "-data", "/data", "-allow-host", "localhost"]
