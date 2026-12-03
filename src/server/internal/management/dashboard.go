package management

import (
	"bytes"
	"compress/gzip"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

const gzipMinSize = 1024

var incompressible = map[string]bool{
	".png": true, ".jpg": true, ".jpeg": true, ".gif": true, ".webp": true, ".avif": true,
	".woff": true, ".woff2": true, ".gz": true, ".br": true, ".zip": true,
	".mp3": true, ".mp4": true, ".webm": true,
}

// gzipCache maps a dist file name to its last compression, so it stays bounded by the dist
// file set. Mod time and size detect a dist replaced while the server runs.
var gzipCache sync.Map

type gzipEntry struct {
	modTime time.Time
	size    int64
	body    []byte // nil when gzip does not shrink the file
}

// serveDashboard falls back to index.html for client-side routes. fsys must be an os.Root
// FS in production: it refuses symlinks that resolve outside the directory.
func serveDashboard(fsys fs.FS, w http.ResponseWriter, r *http.Request) {
	name := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if name == "" {
		name = "index.html"
	}
	if serveFile(fsys, w, r, name) {
		return
	}
	// A stale hashed asset must 404, not come back as HTML under an immutable cache header.
	if !strings.HasPrefix(name, "assets/") && serveFile(fsys, w, r, "index.html") {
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
	if strings.HasPrefix(name, "assets/") { // Vite content-hashes everything under assets/
		h.Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		h.Set("Cache-Control", "no-cache")
	}
	ext := strings.ToLower(path.Ext(name))
	ctype := mime.TypeByExtension(ext)
	if st.Size() >= gzipMinSize && ctype != "" && !incompressible[ext] {
		h.Add("Vary", "Accept-Encoding")
		// Range and the 412-capable preconditions stay identity: ServeContent cannot fix up our
		// Content-Length on a partial or bodiless answer.
		if r.Header.Get("Range") == "" && r.Header.Get("If-Match") == "" && r.Header.Get("If-Unmodified-Since") == "" &&
			acceptsGzip(r.Header.Values("Accept-Encoding")) {
			if gz := gzipped(name, st, rs); gz != nil {
				h.Set("Content-Encoding", "gzip")
				h.Set("Content-Type", ctype) // ServeContent would otherwise sniff the gzip bytes
				h.Set("Content-Length", strconv.Itoa(len(gz)))
				http.ServeContent(w, r, st.Name(), st.ModTime(), bytes.NewReader(gz))
				return true
			}
		}
	}
	http.ServeContent(w, r, st.Name(), st.ModTime(), rs)
	return true
}

func gzipped(name string, st fs.FileInfo, rs io.ReadSeeker) []byte {
	if v, ok := gzipCache.Load(name); ok {
		if e := v.(*gzipEntry); e.modTime.Equal(st.ModTime()) && e.size == st.Size() {
			return e.body
		}
	}
	var buf bytes.Buffer
	zw, _ := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	if _, err := io.Copy(zw, rs); err != nil || zw.Close() != nil {
		return nil
	}
	e := &gzipEntry{modTime: st.ModTime(), size: st.Size()}
	if int64(buf.Len()) < st.Size() {
		e.body = buf.Bytes()
	}
	gzipCache.Store(name, e)
	return e.body
}

// acceptsGzip reads RFC 9110 Accept-Encoding: an explicit gzip entry beats "*", q=0 refuses,
// and a missing header means identity only.
func acceptsGzip(values []string) bool {
	gz, star := -1.0, -1.0
	for _, part := range strings.Split(strings.Join(values, ","), ",") {
		coding, params, _ := strings.Cut(part, ";")
		q := 1.0
		if k, v, ok := strings.Cut(params, "="); ok && strings.EqualFold(strings.TrimSpace(k), "q") {
			var err error
			if q, err = strconv.ParseFloat(strings.TrimSpace(v), 64); err != nil {
				q = 0
			}
		}
		switch strings.ToLower(strings.TrimSpace(coding)) {
		case "gzip", "x-gzip":
			gz = q
		case "*":
			star = q
		}
	}
	if gz >= 0 {
		return gz > 0
	}
	return star > 0
}
