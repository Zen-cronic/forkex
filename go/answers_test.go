package forkex_test

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	forkex "github.com/Zen-cronic/forkex/go"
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

// Such an epoch would be refused in every later request, and with it every later call.
func TestEpoch_ThatCannotBeToldBackIsNoAnswer(t *testing.T) {
	t.Parallel()
	for name, rest := range map[string]string{
		"513 characters":          strings.Repeat("x", 511),
		"512, with no number yet": strings.Repeat("x", 510),
		"496, one too many":       strings.Repeat("x", 494),
		"496 in 249 letters":      strings.Repeat("\U0001F600", 247),
	} {
		for kind, test := range map[string]struct {
			path, body string
			calls      int // answered before it
		}{
			"the first grant": {"claim", `{"granted":{"epoch":"%s","seq":1}}`, 0},
			"a fork":          {"claim", `{"forked":{"epoch":"%s","parent":"%s","at":1}}`, 1},
			"a close":         {"present", `{"epoch":"%s"}`, 0},
		} {
			t.Run(name+", "+kind, func(t *testing.T) {
				t.Parallel()
				s := newService(t)
				var own atomic.Value
				own.Store("")
				client := wire(func(path string, n int, _ []byte, pass func() *http.Response) *http.Response {
					if path != test.path || n != test.calls+1 {
						return pass()
					}
					names := []any{"r/" + rest, own.Load()}
					return unread(pass, said(200, fmt.Sprintf(test.body, names[:strings.Count(test.body, "%s")]...)))
				})
				c := forkex.New(forkex.Options{URL: s.Agent, Run: "r", HTTP: client})
				for range test.calls {
					own.Store(strings.TrimSuffix(call(t, c, "msg-before"), "#1"))
				}
				if test.path == "present" {
					closed(t, c) // at the second try
				} else if key := call(t, c, "msg-1"); key != "" {
					t.Errorf("the work was given a key of %d characters", len(key))
				}
				if key := call(t, c, "msg-2"); key == "" || strings.Contains(key, rest) {
					t.Errorf("the next key has %d characters", len(key))
				}
				closed(t, c)
				if r := s.report("r"); len(r.Epochs) != 1 || r.Epochs[0].Closed != 1 {
					t.Errorf("the ledger has %+v", r.Epochs)
				}
			})
		}
	}
}

func TestEpoch_OfTheLongestNameIsTaken(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	l.form = func(run string, n int) string { return fmt.Sprintf("%s/%0*d", run, 494-len(run), n) }
	c, told := newClient(l.URL, "long")
	allClaimed(t, []string{call(t, c, "msg-1"), call(t, c, "msg-2")})
	closed(t, c)
	if told.count() != 0 {
		t.Errorf("%d problems told", told.count())
	}
}

// Each answer here comes from something in between, and the service was never asked.
func TestAnAnswerThatSaysTwoThingsIsNone(t *testing.T) {
	t.Parallel()
	const grant, fork = `"granted":{"epoch":"OWN","seq":2}`, `"forked":{"epoch":"alpha/x","parent":"OWN","at":1}`
	for name, test := range map[string]struct{ path, body string }{
		"settled, and an epoch of another run": {"settle", `{"settled":"recorded","epoch":"beta/x"}`},
		"settled, and a closed epoch":          {"settle", `{"settled":"recorded","epoch":"OWN"}`},
		"settled and granted":                  {"settle", `{"settled":"recorded",` + grant + `}`},
		"settled and forked":                   {"settle", `{"settled":"recorded",` + fork + `}`},
		"closed and granted":                   {"present", `{"epoch":"OWN",` + grant + `}`},
		"closed and forked":                    {"present", `{"epoch":"OWN",` + fork + `}`},
		"closed and settled":                   {"present", `{"epoch":"OWN","settled":"recorded"}`},
		"granted and settled":                  {"claim", `{"settled":"recorded",` + grant + `}`},
		"granted and closed":                   {"claim", `{"epoch":"OWN",` + grant + `}`},
		"forked and closed":                    {"claim", `{"epoch":"OWN",` + fork + `}`},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			s := newService(t)
			s.declare("alpha", alone("source"))
			var own atomic.Value
			client := wire(func(path string, n int, _ []byte, pass func() *http.Response) *http.Response {
				if path == test.path && n == map[string]int{"claim": 2, "settle": 2, "present": 1}[path] {
					return said(200, strings.ReplaceAll(test.body, "OWN", own.Load().(string)))
				}
				return pass()
			})
			told := &problems{}
			c := forkex.New(forkex.Options{URL: s.Agent, Run: "alpha", HTTP: client, OnProblem: told.add})
			own.Store(strings.TrimSuffix(call(t, c, "msg-1"), "#1"))
			key := call(t, c, "msg-2")
			if (key == "") != (test.path == "claim") {
				t.Errorf("the work was given the key %q", key)
			}
			closed(t, c)
			if told.count() != 1 {
				t.Errorf("%d problems told, not one", told.count())
			}
			r := s.report("alpha")
			// The work of a refused grant runs uncounted, and its claim stays without an answer id.
			if len(r.Epochs) != 1 || r.Epochs[0].Closed != 1 || slices.Contains(r.kinds(), "unsettled") != (test.path == "claim") {
				t.Errorf("Close returned nil, and the ledger has %+v with %v", r.Epochs, r.Problems)
			}
		})
	}
}

// A copy goes on in an epoch that is new to it, never in one that it has left.
func TestClose_IsNotConfirmedByAnEpochThatACopyHasLeft(t *testing.T) {
	t.Parallel()
	s := newService(t)
	var left atomic.Value
	client := wire(func(path string, n int, _ []byte, pass func() *http.Response) *http.Response {
		if path == "present" && n == 1 {
			return said(200, `{"epoch":"`+left.Load().(string)+`"}`)
		}
		return pass()
	})
	c := forkex.New(forkex.Options{URL: s.Agent, Run: "left", HTTP: client})
	left.Store(strings.TrimSuffix(call(t, c, "msg-1"), "#1"))
	s.forked("child")
	call(t, c, "msg-2")
	closed(t, c)
	if r := s.report("left"); len(r.Epochs) != 2 || r.Epochs[1].Closed != 1 {
		t.Errorf("Close returned nil, and the ledger has %+v", r.Epochs)
	}
}

// A later service says more in each answer.
func TestAnAnswerMaySayWhatTheClientDoesNotKnow(t *testing.T) {
	t.Parallel()
	s := newService(t)
	s.declare("later", alone("source"))
	client := wire(func(_ string, n int, _ []byte, pass func() *http.Response) *http.Response {
		answer := pass()
		defer answer.Body.Close()
		var body bytes.Buffer
		if _, err := body.ReadFrom(answer.Body); err != nil {
			t.Error(err)
		}
		return said(answer.StatusCode, fmt.Sprintf(`{"at":{"journal":"0123abcd","n":%d},"more":["granted"],%s`, n, body.Bytes()[1:]))
	})
	told := &problems{}
	c := forkex.New(forkex.Options{URL: s.Agent, Run: "later", HTTP: client, OnProblem: told.add})
	allClaimed(t, []string{call(t, c, "msg-1"), call(t, c, "msg-2")})
	closed(t, c)
	s.verified("later", "msg-1", "msg-2")
	if told.count() != 0 {
		t.Errorf("%d problems told: %v", told.count(), told.told)
	}
}

// The service makes the first epoch and only then finds that this machine has sent all the closes it may. The claim after
// it must find that epoch: a second first one looks like a restart.
func TestAnIdleCloseThatIsRefusedMayHaveBegunTheEpoch(t *testing.T) {
	t.Parallel()
	const most = 10_000
	s := newService(t)
	var used struct{ Epoch string }
	present := func(n int, epoch any, into any) {
		s.ask("POST", s.Agent+"/forkex/present", fact{"run": "before", "epoch": epoch, "last": 0, "nonce": fmt.Sprint("close-", n), "missed": 0, "open": []string{}, "came": nil}, into)
	}
	present(0, nil, &used)
	for n := range most - 1 {
		present(n+1, used.Epoch, nil)
	}
	s.declare("spent", alone("source"))
	c, _ := newClient(s.Agent, "spent")
	notClosed(t, c)
	allClaimed(t, []string{call(t, c, "msg-1"), call(t, c, "msg-2")})
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if err := c.Close(ctx); err == nil || !strings.Contains(err.Error(), "all the closes") {
		t.Errorf("Close returned %v, and the service refused it", err)
	}
	r := s.report("spent")
	if r.Count != 2 || len(r.Epochs) != 1 || slices.Contains(r.kinds(), "restarted") {
		t.Errorf("one process began the epochs %+v, with %v", r.Epochs, r.kinds())
	}
}
