package forkex_test

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestACloseSaysHowManyCallsItLeavesBehind(t *testing.T) {
	t.Parallel()
	for many, calls := range map[int]string{1: "1 call", 2: "2 calls"} {
		l := newLedger(t)
		c, _ := newClient(l.URL, fmt.Sprintf("going-%d", many))
		var ends []func(string)
		for range many {
			ends = append(ends, open(t, c))
		}
		ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		err := c.Close(ctx)
		cancel()
		if want := "not closed, with " + calls + " under way: "; err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("Close returned %v, without %q", err, want)
		}
		for i, end := range ends {
			end(fmt.Sprintf("msg-%d", i))
		}

		l = newLedger(t)
		l.on("settle", func(request) move { return say(400, `{"error":"no"}`) })
		c, _ = newClient(l.URL, fmt.Sprintf("refused-%d", many))
		for i := range many {
			call(t, c, fmt.Sprintf("msg-%d", i))
		}
		ctx, cancel = context.WithTimeout(context.Background(), patience)
		err = c.Close(ctx)
		cancel()
		if want := "did not acknowledge " + calls; err == nil || !strings.HasSuffix(err.Error(), want) {
			t.Errorf("Close returned %v, without %q at its end", err, want)
		}
	}
}
