// Package kernel reads random bytes from the kernel.
package kernel

import (
	"fmt"
	"io"
	"os"
)

// Read fills p from /dev/urandom.
//
// A fork of a machine copies the memory of its processes, and with it the state of every generator and buffer in them:
// two copies would then draw the same bytes. The kernel seeds itself again in a fork, so each call asks it anew.
func Read(p []byte) error {
	source, err := os.Open("/dev/urandom")
	if err != nil {
		return fmt.Errorf("no random bytes: %w", err)
	}
	defer source.Close()
	if _, err := io.ReadFull(source, p); err != nil {
		return fmt.Errorf("no random bytes: %w", err)
	}
	return nil
}
