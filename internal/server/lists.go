package server

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/cyberanchor/frgmnt/internal/checker"
	"github.com/cyberanchor/frgmnt/internal/logbus"
)

// Name lists kept on the server: the files of ListsDir (the web mode uses
// <data>/lists; in the container a folder of the host is mounted there
// read-only). The panel lists them, and a worker loads one without an
// upload, with the same parsing and size limit as an upload.
//
// Only plain files directly in the folder are offered and read: no
// subfolders, no symbolic links (they could point anywhere the panel may
// read), no FIFOs or devices (opening one could block), no hidden files.

// maxListFiles caps how many files GET /api/lists returns.
const maxListFiles = 1000

// listFile is one entry of GET /api/lists.
type listFile struct {
	Name     string    `json:"name"`
	Size     int64     `json:"size"`
	Modified time.Time `json:"modified"`
}

// validListName reports whether name can be a file of ListsDir: a bare
// file name, not hidden, without a path separator.
func validListName(name string) bool {
	return name != "" && len(name) <= 255 && utf8.ValidString(name) &&
		!strings.HasPrefix(name, ".") && !strings.ContainsAny(name, "/\\\x00") &&
		filepath.Base(name) == name
}

// handleLists serves GET /api/lists: the files of ListsDir. A folder that
// cannot be read is answered with 200 and an error text, so the panel can
// show why the list is empty.
func (s *Server) handleLists(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		methodNotAllowed(w, "GET")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	reply := map[string]any{"dir": s.listsDir, "files": []listFile{}, "max_bytes": maxUploadBytes}
	if s.listsDir == "" {
		reply["error"] = "no lists folder is set (frgmnt web -lists-dir)"
		writeJSON(w, http.StatusOK, reply)
		return
	}
	entries, err := os.ReadDir(s.listsDir)
	if err != nil {
		reply["error"] = err.Error()
		writeJSON(w, http.StatusOK, reply)
		return
	}
	files := []listFile{}
	truncated := false
	for _, e := range entries {
		// ReadDir does not follow links: a link, a folder, a FIFO or a
		// device has a type other than regular.
		if !validListName(e.Name()) || !e.Type().IsRegular() {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue // removed meanwhile
		}
		if len(files) == maxListFiles {
			truncated = true
			break
		}
		files = append(files, listFile{Name: e.Name(), Size: info.Size(), Modified: info.ModTime().UTC()})
	}
	sort.Slice(files, func(i, j int) bool { return files[i].Name < files[j].Name })
	reply["files"] = files
	if truncated {
		reply["truncated"] = true
	}
	writeJSON(w, http.StatusOK, reply)
}

// handleWorkerInputFile serves POST /api/workers/<id>/input/file
// {"name": "logins.txt"}: the worker's list is replaced with the names
// of that file of ListsDir, as an upload of it would.
func (s *Server) handleWorkerInputFile(w http.ResponseWriter, r *http.Request, id string) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w, "POST")
		return
	}
	if s.listsDir == "" {
		writeError(w, http.StatusNotFound, "no lists folder is set (frgmnt web -lists-dir)")
		return
	}
	if _, err := s.mgr.Get(id); err != nil {
		writeError(w, http.StatusNotFound, "no such worker: "+id)
		return
	}
	var req struct {
		Name string `json:"name"`
	}
	if err := readJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if !validListName(req.Name) {
		writeError(w, http.StatusBadRequest, "name must be a file of the lists folder, without a folder part, e.g. {\"name\":\"logins.txt\"}")
		return
	}
	p := filepath.Join(s.listsDir, req.Name)
	// Lstat first: a link is refused, and a FIFO is never opened.
	st, err := os.Lstat(p)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		writeError(w, http.StatusNotFound, "no such file in the lists folder: "+req.Name)
		return
	case err != nil:
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	case !st.Mode().IsRegular():
		writeError(w, http.StatusBadRequest, req.Name+" is not a plain file (links, folders and FIFOs are not read)")
		return
	case st.Size() > maxUploadBytes:
		writeError(w, http.StatusRequestEntityTooLarge,
			fmt.Sprintf("%s is larger than %d MB", req.Name, maxUploadBytes>>20))
		return
	}
	f, err := os.Open(p)
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, fs.ErrPermission) {
			status = http.StatusForbidden
		}
		writeError(w, status, "cannot read "+req.Name+": "+err.Error())
		return
	}
	defer f.Close()
	// The file may grow after Lstat: read one byte more than the limit to
	// notice it.
	lr := &io.LimitedReader{R: f, N: maxUploadBytes + 1}
	list, rejected, err := checker.CollectNames(lr)
	if err != nil {
		writeError(w, http.StatusBadRequest, "parse "+req.Name+": "+err.Error())
		return
	}
	if lr.N <= 0 {
		writeError(w, http.StatusRequestEntityTooLarge,
			fmt.Sprintf("%s is larger than %d MB", req.Name, maxUploadBytes>>20))
		return
	}
	s.bus.Publish(logbus.LevelInfo, id, "list "+req.Name+" read from the lists folder")
	s.storeInput(w, r, id, list, rejected)
}
