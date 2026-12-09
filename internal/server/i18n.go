package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"io/fs"
	"maps"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/cyberanchor/frgmnt/internal/logbus"
)

// Translations of the panel. The built-in languages are the JSON files of
// the static bundle (i18n/<code>.json); more can be put into LangDir
// (<data>/i18n/<code>.json) and are used without a rebuild or a restart.
// A custom file named like a built-in language overrides its strings key
// by key. The page takes the keys a language lacks from English.
//
// A translation file is a JSON object of strings, plus "_meta":
// {"name": "Deutsch"} for the language menu. The page inserts every
// string as text, never as HTML, and the login page escapes them, so a
// translation file cannot add markup or scripts.

// langCodeRE is what a language code, and so the name of its file, may
// look like: "de", "pt-br", "zh-hant". Lower case only, which also keeps
// the code safe in a file path and a cookie.
var langCodeRE = regexp.MustCompile(`^[a-z]{2,3}(-[a-z0-9]{2,8})?$`)

// maxLangBytes caps a translation file; the English one is far smaller.
const maxLangBytes = 1 << 20

// maxLangName caps the language name shown in the menu.
const maxLangName = 40

// langCookie remembers the language: the panel sets it from its menu, the
// login page from its links (?lang=). It is not HttpOnly: the page reads
// it, and it holds nothing secret.
const langCookie = "frgmnt_lang"

// defaultLang is the language a page falls back to.
const defaultLang = "en"

// langFile is one parsed translation file.
type langFile struct {
	name    string
	strings map[string]string
}

// parseLang reads a translation file: a JSON object whose values are
// strings, except "_meta", an object with an optional "name".
func parseLang(data []byte) (*langFile, error) {
	if len(data) > maxLangBytes {
		return nil, fmt.Errorf("the file is larger than %d bytes", maxLangBytes)
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		return nil, fmt.Errorf("not a JSON object of strings: %v", err)
	}
	lf := &langFile{strings: make(map[string]string, len(raw))}
	for k, v := range raw {
		if k == "_meta" {
			var meta struct {
				Name string `json:"name"`
			}
			if err := json.Unmarshal(v, &meta); err != nil {
				return nil, fmt.Errorf(`"_meta" must be an object like {"name": "Deutsch"}: %v`, err)
			}
			lf.name = cleanLangName(meta.Name)
			continue
		}
		var s string
		if err := json.Unmarshal(v, &s); err != nil {
			return nil, fmt.Errorf("the value of %q is not a string", k)
		}
		lf.strings[k] = s
	}
	return lf, nil
}

// cleanLangName drops control characters and cuts the name to
// maxLangName characters.
func cleanLangName(s string) string {
	s = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, strings.TrimSpace(s))
	if utf8.RuneCountInString(s) > maxLangName {
		s = string([]rune(s)[:maxLangName])
	}
	return s
}

// builtinLang reads a built-in language from the static files, once; the
// result is shared, so callers copy its strings before changing them.
func (s *Server) builtinLang(code string) (*langFile, error) {
	if v, ok := s.builtinLangs.Load(code); ok {
		return v.(*langFile), nil
	}
	if s.staticFS == nil {
		return nil, fs.ErrNotExist
	}
	data, err := fs.ReadFile(s.staticFS, "i18n/"+code+".json")
	if err != nil {
		return nil, err
	}
	lf, err := parseLang(data)
	if err != nil {
		return nil, err
	}
	s.builtinLangs.Store(code, lf)
	return lf, nil
}

// customLang reads a language from LangDir. code must match langCodeRE.
func (s *Server) customLang(code string) (*langFile, error) {
	if s.langDir == "" {
		return nil, fs.ErrNotExist
	}
	p := filepath.Join(s.langDir, code+".json")
	// Stat first: opening a FIFO blocks until something writes to it, and
	// the public login page reads these files.
	st, err := os.Stat(p)
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() {
		return nil, fmt.Errorf("%s.json is not a regular file", code)
	}
	f, err := os.Open(p)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxLangBytes+1))
	if err != nil {
		return nil, err
	}
	return parseLang(data)
}

// langInfo is one entry of GET /api/i18n.
type langInfo struct {
	Code string `json:"code"`
	Name string `json:"name"`
	// Source is "builtin", "custom" or "builtin+custom" (a custom file
	// overrides some strings of a built-in language).
	Source string `json:"source"`
	// Error says why a custom file is not used; the language is then
	// left out of the menu, or served with its built-in strings only.
	Error string `json:"error,omitempty"`
}

// languages lists the built-in languages and the files in LangDir,
// sorted by code. A file in LangDir that cannot be used is listed with
// an error, so the panel can say why it does not show up.
func (s *Server) languages() []langInfo {
	byCode := map[string]*langInfo{}
	if s.staticFS != nil {
		names, _ := fs.Glob(s.staticFS, "i18n/*.json")
		for _, n := range names {
			code := strings.TrimSuffix(path.Base(n), ".json")
			if !langCodeRE.MatchString(code) {
				continue
			}
			li := &langInfo{Code: code, Name: code, Source: "builtin"}
			if lf, err := s.builtinLang(code); err == nil && lf.name != "" {
				li.Name = lf.name
			}
			byCode[code] = li
		}
	}
	if s.langDir != "" {
		entries, _ := os.ReadDir(s.langDir) // no directory: no custom languages
		for _, e := range entries {
			fname := e.Name()
			if e.IsDir() || !strings.HasSuffix(fname, ".json") {
				continue
			}
			code := strings.TrimSuffix(fname, ".json")
			if !langCodeRE.MatchString(code) {
				byCode[fname] = &langInfo{Code: fname, Name: fname, Source: "custom",
					Error: "the file name must be a language code in lower case, like de.json or pt-br.json"}
				continue
			}
			lf, err := s.customLang(code)
			li := byCode[code]
			switch {
			case li == nil && err != nil:
				byCode[code] = &langInfo{Code: code, Name: code, Source: "custom", Error: err.Error()}
			case li == nil:
				li = &langInfo{Code: code, Name: code, Source: "custom"}
				if lf.name != "" {
					li.Name = lf.name
				}
				byCode[code] = li
			case err != nil:
				li.Error = err.Error() // the built-in strings are still used
			default:
				li.Source = "builtin+custom"
				if lf.name != "" {
					li.Name = lf.name
				}
			}
		}
	}
	out := make([]langInfo, 0, len(byCode))
	for _, li := range byCode {
		out = append(out, *li)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Code < out[j].Code })
	return out
}

// usableIn reports whether code is one of langs whose strings can be
// served (built-in, or a custom file without errors).
func usableIn(langs []langInfo, code string) bool {
	if !langCodeRE.MatchString(code) {
		return false
	}
	for _, li := range langs {
		if li.Code == code {
			return li.Error == "" || li.Source != "custom"
		}
	}
	return false
}

// langStrings returns a language's strings: the built-in ones with the
// custom file's on top. A custom file that cannot be read leaves the
// built-in strings in use (and is logged); for a language that has only
// a custom file it is an error.
func (s *Server) langStrings(code string) (map[string]string, string, error) {
	out := map[string]string{}
	name := code
	found := false
	lf, err := s.builtinLang(code)
	switch {
	case err == nil:
		maps.Copy(out, lf.strings)
		if lf.name != "" {
			name = lf.name
		}
		found = true
	case !errors.Is(err, fs.ErrNotExist):
		return nil, "", err
	}
	lf, err = s.customLang(code)
	switch {
	case err == nil:
		maps.Copy(out, lf.strings)
		if lf.name != "" {
			name = lf.name
		}
		found = true
	case errors.Is(err, fs.ErrNotExist):
	case found:
		// Logged once per error: the login page and every panel load ask.
		if _, seen := s.langWarned.LoadOrStore(code+"\x00"+err.Error(), true); !seen {
			s.bus.Publish(logbus.LevelWarn, "", "translation "+code+".json not used, the built-in strings are: "+err.Error())
		}
	default:
		return nil, "", err
	}
	if !found {
		return nil, "", fs.ErrNotExist
	}
	return out, name, nil
}

// handleI18n serves GET /api/i18n (the languages) and GET
// /api/i18n/<code> (the strings of one language).
func (s *Server) handleI18n(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		methodNotAllowed(w, "GET")
		return
	}
	// A custom file can change at any time; the page asks again on load.
	w.Header().Set("Cache-Control", "no-cache")
	code := strings.TrimPrefix(strings.TrimPrefix(r.URL.Path, "/api/i18n"), "/")
	if code == "" {
		writeJSON(w, http.StatusOK, map[string]any{"languages": s.languages()})
		return
	}
	if !langCodeRE.MatchString(code) {
		writeError(w, http.StatusNotFound, "no such language: a code looks like en, ru or pt-br")
		return
	}
	strs, name, err := s.langStrings(code)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		writeError(w, http.StatusNotFound, "no such language: "+code)
	case err != nil:
		writeError(w, http.StatusUnprocessableEntity, "translation "+code+".json cannot be used: "+err.Error())
	default:
		writeJSON(w, http.StatusOK, map[string]any{"code": code, "name": name, "strings": strs})
	}
}

// loginLang picks the language of the login page from langs: ?lang=
// (then kept in the cookie), the cookie the panel sets, the browser's
// Accept-Language, and English. The page is public, so langs is read once
// per request.
func (s *Server) loginLang(w http.ResponseWriter, r *http.Request, langs []langInfo) string {
	if q := strings.ToLower(r.URL.Query().Get("lang")); q != "" && usableIn(langs, q) {
		http.SetCookie(w, &http.Cookie{Name: langCookie, Value: q, Path: "/", MaxAge: 365 * 24 * 3600,
			SameSite: http.SameSiteLaxMode, Secure: secureRequest(r)})
		return q
	}
	if c, err := r.Cookie(langCookie); err == nil && usableIn(langs, c.Value) {
		return c.Value
	}
	for _, part := range strings.Split(r.Header.Get("Accept-Language"), ",") {
		tag := strings.ToLower(strings.TrimSpace(strings.SplitN(part, ";", 2)[0]))
		if tag == "" || tag == "*" {
			continue
		}
		if usableIn(langs, tag) {
			return tag
		}
		if primary, _, ok := strings.Cut(tag, "-"); ok && usableIn(langs, primary) {
			return primary
		}
	}
	return defaultLang
}

// loginKeyRE finds the {{key}} placeholders of login.html.
var loginKeyRE = regexp.MustCompile(`\{\{([a-z0-9_.]+)\}\}`)

// renderLogin fills login.html for one language: {{lang}}, {{key}} with
// the escaped strings (English for missing ones), <!--langs--> with the
// links to langs and <!--error--> with the message of a failed login.
func (s *Server) renderLogin(page []byte, lang string, langs []langInfo, failed bool) []byte {
	en, _, _ := s.langStrings(defaultLang)
	strs := en
	if lang != defaultLang {
		if own, _, err := s.langStrings(lang); err == nil {
			strs = maps.Clone(en)
			if strs == nil {
				strs = map[string]string{}
			}
			maps.Copy(strs, own)
		}
	}
	t := func(key, fallback string) string {
		if v, ok := strs[key]; ok && v != "" {
			return v
		}
		return fallback
	}
	if failed {
		msg := t("login.failed", "That token is not valid: it is mistyped, expired, or its key was rotated.")
		page = bytes.Replace(page, []byte("<!--error-->"),
			[]byte(`<div class="error" role="alert">`+html.EscapeString(msg)+`</div>`), 1)
	}
	var links strings.Builder
	usable := 0
	for _, li := range langs {
		if li.Error != "" && li.Source == "custom" {
			continue
		}
		usable++
		name := html.EscapeString(li.Name)
		if li.Code == lang {
			links.WriteString(`<span aria-current="true">` + name + `</span>`)
		} else {
			links.WriteString(`<a href="/login?lang=` + li.Code + `" hreflang="` + li.Code + `">` + name + `</a>`)
		}
	}
	if usable > 1 {
		page = bytes.Replace(page, []byte("<!--langs-->"), []byte(links.String()), 1)
	}
	return loginKeyRE.ReplaceAllFunc(page, func(m []byte) []byte {
		key := string(m[2 : len(m)-2])
		if key == "lang" {
			return []byte(lang)
		}
		return []byte(html.EscapeString(t(key, key)))
	})
}
