package forkex_test

import (
	"fmt"
	"strings"
	"sync"
	"testing"
)

// One operation more than a request may name, and no claim after it: only settlements, which can't tell it, and the close.
func TestMoreOpenOperationsThanAreToldStayCounted(t *testing.T) {
	t.Parallel()
	const most = 10_000
	s := newService(t)
	s.declare("crowded", alone("source"))
	c, told := newClient(s.Agent, "crowded")
	first := open(t, c)
	epoch := s.report("crowded").Epochs[0].ID
	// For the numbers 2 to 10,000 this test asks the service itself.
	others := func(ask func(seq int)) {
		var all sync.WaitGroup
		for worker := range 16 {
			all.Add(1)
			go func() {
				defer all.Done()
				for seq := 2 + worker; seq <= most; seq += 16 {
					ask(seq)
				}
			}()
		}
		all.Wait()
	}
	others(func(seq int) {
		s.ask("POST", s.Agent+"/forkex/claim", fact{"run": "crowded", "epoch": epoch, "last": 1, "nonce": fmt.Sprint("claim-", seq), "name": "chat", "input": "x", "missed": 0, "open": []string{}}, nil)
	})
	c.Hold(epoch, 2, most)
	last := open(t, c)
	last("msg-last")
	first("msg-first")
	others(func(seq int) {
		s.ask("POST", s.Agent+"/forkex/settle", fact{"run": "crowded", "epoch": epoch, "seq": seq, "current": epoch, "last": most, "nonce": fmt.Sprint("settle-", seq), "outcome": "ok", "response": fmt.Sprint("msg-", seq)}, nil)
	})
	c.Drop(epoch, 2, most)
	closed(t, c)
	if told.count() != 0 {
		t.Fatalf("%d problems told: %v", told.count(), told.told[0])
	}
	r := s.report("crowded")
	if r.Count != most+1 || len(r.Epochs) != 1 || r.Epochs[0].Closed != 1 {
		t.Fatalf("the ledger counts %d calls in %+v", r.Count, r.Epochs)
	}
	if r.Verdict != "UNVERIFIED" || len(r.Problems) != 1 || r.Problems[0].Kind != "missed" || !strings.HasPrefix(r.Problems[0].Detail, "1 operation(s)") {
		t.Errorf("the run is %s with %v, and one open operation was never told", r.Verdict, r.Problems)
	}
}
