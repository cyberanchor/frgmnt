//go:build unix

package server

import (
	"net/http"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// A link in the lists folder is neither offered nor read: it could point
// anywhere the panel may read. A FIFO is not opened (that would block).
func TestListsSkipLinksAndFIFOs(t *testing.T) {
	s, dir := listsServer(t, map[string]string{"ok.txt": "alice_one"})
	secret := filepath.Join(t.TempDir(), "secret.txt")
	if err := os.WriteFile(secret, []byte("bobby_two"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secret, filepath.Join(dir, "link.txt")); err != nil {
		t.Fatal(err)
	}
	fifo := true
	if err := syscall.Mkfifo(filepath.Join(dir, "pipe.txt"), 0o644); err != nil {
		t.Log("no FIFO test:", err)
		fifo = false
	}
	v := getLists(t, s)
	if len(v.Files) != 1 || v.Files[0].Name != "ok.txt" {
		t.Errorf("files = %+v, want ok.txt only", v.Files)
	}
	id := newWorker(t, s)
	if code, body := loadFile(t, s, id, `{"name":"link.txt"}`); code != http.StatusBadRequest {
		t.Errorf("link -> %d %v, want 400", code, body)
	}
	if !fifo {
		return
	}
	done := make(chan int, 1)
	go func() { code, _ := loadFile(t, s, id, `{"name":"pipe.txt"}`); done <- code }()
	select {
	case code := <-done:
		if code != http.StatusBadRequest {
			t.Errorf("FIFO -> %d, want 400", code)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("loading a FIFO from the lists folder hung")
	}
}
