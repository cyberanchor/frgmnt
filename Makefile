BIN     := fragment_checker_web
UNIFIED := frgmnt
PKG     := ./cmd/server
UPKG    := ./cmd/frgmnt

GO   := go
LDFLAGS := -s -w

# Container image: Alpine + the static binary (Containerfile). PODMAN=docker
# works too. The version tag is the one of internal/version.
PODMAN  ?= podman
IMAGE   ?= localhost/frgmnt
VERSION := $(shell sed -n 's/^const Version = "\(.*\)"/\1/p' internal/version/version.go)

.PHONY: unified build release run vet fmt tidy test test-suite test-race clean clean-cache image

unified:
	CGO_ENABLED=0 $(GO) build -trimpath -ldflags="$(LDFLAGS)" -o $(UNIFIED) $(UPKG)

build:
	$(GO) build -o $(BIN) $(PKG)

release: unified
	CGO_ENABLED=0 $(GO) build -trimpath -ldflags="$(LDFLAGS)" -o $(BIN) $(PKG)

run: unified
	./$(UNIFIED) web

# image builds localhost/frgmnt:<version> and :latest; --pull takes the
# newest Go and Alpine of the pinned minor releases (their security fixes).
image:
	$(PODMAN) build --pull -t $(IMAGE):$(VERSION) -t $(IMAGE):latest -f Containerfile .

vet:
	$(GO) vet ./...

test:
	$(GO) test ./...

test-suite:
	$(GO) test ./tests/... -v

test-race:
	$(GO) test -race -count=1 ./...

fmt:
	$(GO) fmt ./...

tidy:
	$(GO) mod tidy

# clean removes only what the build makes. data/ holds the web panel's
# database (workers, lists, results) and is never deleted here.
clean:
	rm -f $(BIN) $(UNIFIED)

# clean-cache drops the page caches of both modes; they are rebuilt from
# Fragment on the next checks.
clean-cache:
	rm -rf .fragment_cache data/pagecache
