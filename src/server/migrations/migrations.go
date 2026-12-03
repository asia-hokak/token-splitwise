// Package migrations embeds the schema; a file merged to main is immutable.
package migrations

import "embed"

//go:embed *.sql
var FS embed.FS
