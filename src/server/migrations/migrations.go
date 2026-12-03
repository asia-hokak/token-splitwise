// Package migrations embeds the numbered SQL schema migrations so the server binary carries
// its own schema. Files are applied in filename order by storage.Migrate; a file merged to
// main is immutable.
package migrations

import "embed"

// FS holds every *.sql migration in this directory.
//
//go:embed *.sql
var FS embed.FS
