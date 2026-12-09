//go:build unix

package server

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// A FIFO named like a translation is not opened: opening it blocks until
// something writes to it, and the public login page reads the directory.
func TestI18nFIFOIsNotOpened(t *testing.T) {
	dir := t.TempDir()
	if err := syscall.Mkfifo(filepath.Join(dir, "xx.json"), 0o644); err != nil {
		t.Skip("mkfifo:", err)
	}
	s := i18nServer(t, dir, true)
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- do(t, s, "GET", "/login", "", "", nil) }()
	select {
	case rec := <-done:
		if rec.Code != http.StatusOK {
			t.Fatalf("GET /login: %d", rec.Code)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("GET /login hung on a FIFO in the translations directory")
	}
	if li := listLangs(t, i18nServer(t, dir, false))["xx"]; !strings.Contains(li.Error, "not a regular file") {
		t.Errorf("xx = %+v, want the error that it is not a regular file", li)
	}
}
