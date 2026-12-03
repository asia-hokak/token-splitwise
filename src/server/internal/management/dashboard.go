package management

import (
	"io"
	"io/fs"
	"net/http"
	"path"
	"strings"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

// serveDashboard falls back to index.html for client-side routes. fsys must be an os.Root
// FS in production: it refuses symlinks that resolve outside the directory.
func serveDashboard(fsys fs.FS, w http.ResponseWriter, r *http.Request) {
	name := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if name == "" {
		name = "index.html"
	}
	if serveFile(fsys, w, r, name) || serveFile(fsys, w, r, "index.html") {
		return
	}
	api.NotFound(w)
}

func serveFile(fsys fs.FS, w http.ResponseWriter, r *http.Request, name string) bool {
	if !fs.ValidPath(name) {
		return false
	}
	f, err := fsys.Open(name)
	if err != nil {
		return false
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.IsDir() {
		return false
	}
	rs, ok := f.(io.ReadSeeker)
	if !ok {
		return false
	}
	h := w.Header()
	h.Set("Content-Security-Policy", dashboardCSP)
	h.Set("Cache-Control", "no-cache")
	http.ServeContent(w, r, st.Name(), st.ModTime(), rs)
	return true
}
