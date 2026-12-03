// Command server runs the Token Splitwise server; "server healthcheck" probes it (exit 0/1).
package main

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"syscall"

	"github.com/asia-hokak/token-splitwise/server/internal/management"
)

func main() {
	switch {
	case len(os.Args) == 2 && os.Args[1] == "healthcheck":
		if err := management.Healthcheck(os.Getenv); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	case len(os.Args) > 1:
		fmt.Fprintln(os.Stderr, "usage: server [healthcheck]")
		os.Exit(2)
	}

	// Before startup, so a signal during startup is not lost.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := management.Run(ctx); err != nil {
		slog.Error("server stopped", "error", err)
		stop()
		os.Exit(1)
	}
}
