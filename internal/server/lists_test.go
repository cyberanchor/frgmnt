package server

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/cyberanchor/frgmnt/internal/auth"
)

// listsServer is a test server whose lists folder holds files.
func listsServer(t *testing.T, files map[string]string) (*Server, string) {
	t.Helper()
	dir := t.TempDir()
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	s, _ := newTestServerWith(t, func(o *Options) { o.ListsDir = dir })
	return s, dir
}

type listsReply struct {
	Dir   string
	Files []listFile
	Error string
}

func getLists(t *testing.T, s *Server) listsReply {
	t.Helper()
	rec := do(t, s, "GET", "/api/lists", "", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/lists: %d %s", rec.Code, rec.Body.String())
	}
	var v listsReply
	if err := json.Unmarshal(rec.Body.Bytes(), &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func newWorker(t *testing.T, s *Server) string {
	t.Helper()
	rec := do(t, s, "POST", "/api/workers", "application/json", `{"name":"w"}`, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create worker: %d %s", rec.Code, rec.Body.String())
	}
	return decodeView(t, rec).ID
}

func loadFile(t *testing.T, s *Server, id, body string) (int, map[string]any) {
	t.Helper()
	rec := do(t, s, "POST", "/api/workers/"+id+"/input/file", "application/json", body, nil)
	var v map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &v)
	return rec.Code, v
}

func TestListsListing(t *testing.T) {
	s, dir := listsServer(t, map[string]string{
		"b-logins.txt": "alice_one\nbobby_two\n",
		"a.csv":        "carol_three,dave_four",
		".hidden.txt":  "secret_name",
	})
	if err := os.Mkdir(filepath.Join(dir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	v := getLists(t, s)
	if v.Dir != dir || v.Error != "" {
		t.Errorf("dir %q error %q", v.Dir, v.Error)
	}
	var names []string
	for _, f := range v.Files {
		names = append(names, f.Name)
	}
	if strings.Join(names, " ") != "a.csv b-logins.txt" {
		t.Fatalf("files = %v, want [a.csv b-logins.txt] (sorted, no hidden file, no folder)", names)
	}
	if v.Files[1].Size != int64(len("alice_one\nbobby_two\n")) || time.Since(v.Files[1].Modified) > time.Hour {
		t.Errorf("b-logins.txt = %+v", v.Files[1])
	}
}

// A worker loads a file of the folder as an upload of it would.
func TestListsLoadIntoWorker(t *testing.T) {
	s, _ := listsServer(t, map[string]string{"logins.txt": "alice_one\n@Bobby_Two, bad\nalice_one\n"})
	id := newWorker(t, s)
	code, v := loadFile(t, s, id, `{"name":"logins.txt"}`)
	if code != http.StatusOK || v["accepted"] != float64(2) || v["rejected"] != float64(1) {
		t.Fatalf("load: %d %v, want 2 accepted and 1 rejected", code, v)
	}
	rec := do(t, s, "GET", "/api/workers/"+id, "", "", nil)
	if w := decodeView(t, rec); w.Total != 2 {
		t.Errorf("worker total %d, want 2", w.Total)
	}
}

func TestListsRefusesOtherFiles(t *testing.T) {
	s, dir := listsServer(t, map[string]string{"ok.txt": "alice_one", ".hidden": "bobby_two"})
	if err := os.WriteFile(filepath.Join(filepath.Dir(dir), "outside.txt"), []byte("carol_three"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	id := newWorker(t, s)
	for body, want := range map[string]int{
		`{"name":"../outside.txt"}`: http.StatusBadRequest,
		`{"name":"sub/ok.txt"}`:     http.StatusBadRequest,
		`{"name":".hidden"}`:        http.StatusBadRequest,
		`{"name":""}`:               http.StatusBadRequest,
		`{"name":"a\\b.txt"}`:       http.StatusBadRequest,
		`{"name":"sub"}`:            http.StatusBadRequest,
		`{"name":"nope.txt"}`:       http.StatusNotFound,
		`{"name":`:                  http.StatusBadRequest,
	} {
		if code, v := loadFile(t, s, id, body); code != want {
			t.Errorf("%s -> %d %v, want %d", body, code, v, want)
		}
	}
	if code, _ := loadFile(t, s, "no-such-worker", `{"name":"ok.txt"}`); code != http.StatusNotFound {
		t.Errorf("unknown worker -> %d, want 404", code)
	}
	if rec := do(t, s, "GET", "/api/workers/"+id+"/input/file", "", "", nil); rec.Code != http.StatusMethodNotAllowed {
		t.Errorf("GET input/file -> %d, want 405", rec.Code)
	}
}

func TestListsSizeLimit(t *testing.T) {
	defer func(old int64) { maxUploadBytes = old }(maxUploadBytes)
	maxUploadBytes = 16
	s, _ := listsServer(t, map[string]string{"big.txt": strings.Repeat("alice_one\n", 3), "small.txt": "alice_one\n"})
	id := newWorker(t, s)
	if code, v := loadFile(t, s, id, `{"name":"big.txt"}`); code != http.StatusRequestEntityTooLarge {
		t.Errorf("big file -> %d %v, want 413", code, v)
	}
	if code, v := loadFile(t, s, id, `{"name":"small.txt"}`); code != http.StatusOK {
		t.Errorf("small file -> %d %v, want 200", code, v)
	}
}

// Without a folder the listing says so and nothing is read.
func TestListsWithoutFolder(t *testing.T) {
	s, _ := newTestServerWith(t, nil)
	if v := getLists(t, s); v.Error == "" || len(v.Files) != 0 {
		t.Errorf("no folder: %+v", v)
	}
	id := newWorker(t, s)
	if code, _ := loadFile(t, s, id, `{"name":"x.txt"}`); code != http.StatusNotFound {
		t.Errorf("load without a folder -> %d, want 404", code)
	}
	missing, _ := newTestServerWith(t, func(o *Options) { o.ListsDir = filepath.Join(t.TempDir(), "gone") })
	if v := getLists(t, missing); v.Error == "" {
		t.Errorf("a missing folder gave no error: %+v", v)
	}
}

func TestListsNeedToken(t *testing.T) {
	keeper, _, err := auth.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	s, _ := newTestServerWith(t, func(o *Options) { o.Auth = keeper; o.ListsDir = t.TempDir() })
	for _, path := range []string{"/api/lists", "/api/workers/x/input/file"} {
		method := "GET"
		if strings.HasSuffix(path, "/file") {
			method = "POST"
		}
		if rec := do(t, s, method, path, "application/json", `{"name":"a.txt"}`, nil); rec.Code != http.StatusUnauthorized {
			t.Errorf("%s %s without a token: %d, want 401", method, path, rec.Code)
		}
	}
}
