package forkex_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	forkex "github.com/Zen-cronic/forkex/go"
)

// unheardClaims is the service behind a relay that drops the answers to these claims.
func unheardClaims(t *testing.T, s *service, from, to int32) string {
	t.Helper()
	var claims atomic.Int32
	return relay(t, s.Agent, func(path string) bool {
		if path != "claim" {
			return false
		}
		n := claims.Add(1)
		return from <= n && n <= to
	})
}

func TestClose_LearnsOfAClaimThatWasCountedUnheard(t *testing.T) {
	t.Parallel()
	s := newService(t)
	s.declare("unheard-claim", alone("source"))
	c, _ := newClient(unheardClaims(t, s, 2, 4), "unheard-claim")
	call(t, c, "msg-1")
	if key := call(t, c, "msg-2"); key != "" {
		t.Fatalf("the work was given the key %s, and no answer arrived", key)
	}
	closed(t, c)
	r := s.report("unheard-claim")
	if len(r.Epochs) != 1 || r.Epochs[0].Closed != 1 || r.Epochs[0].Operations != 2 {
		t.Errorf("Close returned nil, and the ledger has %+v", r.Epochs)
	}
	if r.Verdict != "UNVERIFIED" || !slices.Contains(r.kinds(), "missed") || slices.Contains(r.kinds(), "unclosed") {
		t.Errorf("the run is %s with %v", r.Verdict, r.kinds())
	}
}

func TestClose_FailsWhileAClaimHasNoAnswerOfTheLedger(t *testing.T) {
	t.Parallel()
	for which, before := range map[string]int{"the first claim": 0, "a later claim": 1} {
		for name, then := range map[string]move{"garbage": say(200, "{}"), "a refusal": say(403, `{"error":"no"}`), "lost again": unheard} {
			t.Run(which+", "+name, func(t *testing.T) {
				t.Parallel()
				l := newLedger(t)
				c, _ := newClient(l.URL, "unanswered")
				for range before {
					call(t, c, "msg")
				}
				l.on("claim", func(request) move { return unheard })
				call(t, c, "msg-lost")
				l.on("claim", func(request) move { return then })
				limit := patience
				if then == unheard { // it is asked for until the time ends
					limit = 300 * time.Millisecond
				}
				ctx, cancel := context.WithTimeout(context.Background(), limit)
				defer cancel()
				if err := c.Close(ctx); err == nil || (ctx.Err() != nil) != (then == unheard) {
					t.Errorf("Close returned %v, and one claim is not answered", err)
				}
				l.onEach(nil)
				closed(t, c)
				if present := lastOf(t, l.presents()); present.epoch() != epochOf("unanswered", 1) || present.Last != before+1 {
					t.Errorf("the last close is at %s and %d, and the ledger counted %d", present.epoch(), present.Last, before+1)
				}
				if epochs, _, _ := l.books(epochOf("unanswered", 1)); epochs != 1 {
					t.Errorf("one process began %d epochs", epochs)
				}
			})
		}
	}
}

// wire is an HTTP client on which a test may hold, change or drop the answers. meddle gets each request's path, its
// number among those to that path, its body, and the way to the service. Nil from it means that nothing came back.
func wire(meddle func(path string, n int, body []byte, pass func() *http.Response) *http.Response) *http.Client {
	network := &http.Transport{DisableKeepAlives: true}
	var mu sync.Mutex
	heard := map[string]int{}
	return &http.Client{Timeout: patience, Transport: through(func(r *http.Request) (*http.Response, error) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			return nil, err
		}
		r = r.Clone(r.Context())
		r.Body = io.NopCloser(bytes.NewReader(body))
		path := strings.TrimPrefix(r.URL.Path, "/forkex/")
		mu.Lock()
		heard[path]++
		n := heard[path]
		mu.Unlock()
		answer := meddle(path, n, body, func() *http.Response {
			passed, _ := network.RoundTrip(r)
			return passed
		})
		if answer == nil {
			return nil, io.ErrUnexpectedEOF
		}
		return answer, nil
	})}
}

type through func(*http.Request) (*http.Response, error)

func (f through) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func said(status int, body string) *http.Response {
	return &http.Response{StatusCode: status, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(body))}
}

// unread lets the service do what was asked, and gives another answer. Nil is none.
func unread(pass func() *http.Response, instead *http.Response) *http.Response {
	if passed := pass(); passed != nil {
		passed.Body.Close()
	}
	return instead
}

// The first close arrives while the ledger still counts a claim that this client can't name, so it closes nothing, and
// its answer is lost. The next one knows of the claim. With the same nonce it would be taken for the first.
func TestClose_ThatKnowsMoreIsAnotherOne(t *testing.T) {
	t.Parallel()
	s := newService(t)
	s.declare("knows-more", alone("source"))
	ctx, cancel := context.WithTimeout(context.Background(), patience)
	defer cancel()
	client := wire(func(path string, n int, _ []byte, pass func() *http.Response) *http.Response {
		switch {
		case path == "claim" && 2 <= n && n <= 4:
			return unread(pass, nil)
		case path == "claim" && n == 5: // the one that Close sends
			return said(403, "no")
		case path == "present" && n == 1:
			defer cancel()
			return unread(pass, nil)
		}
		return pass()
	})
	c := forkex.New(forkex.Options{URL: s.Agent, Run: "knows-more", HTTP: client})
	call(t, c, "msg")
	call(t, c, "msg-lost")
	if c.Close(ctx) == nil {
		t.Error("Close returned nil, and its answer was lost")
	}
	closed(t, c)
	if r := s.report("knows-more"); len(r.Epochs) != 1 || r.Epochs[0].Closed != 1 {
		t.Errorf("Close returned nil, and the ledger has %+v", r.Epochs)
	}
}

func TestAGatewayWithoutAnAnswerIsSilence(t *testing.T) {
	t.Parallel()
	for _, status := range []int{502, 503, 504} {
		t.Run(fmt.Sprintf("%d, a claim", status), func(t *testing.T) {
			t.Parallel()
			s := newService(t)
			s.declare("gateway", alone("source"))
			client := wire(func(path string, n int, _ []byte, pass func() *http.Response) *http.Response {
				if path == "claim" && 2 <= n && n <= 4 {
					return unread(pass, said(status, "try later"))
				}
				return pass()
			})
			c := forkex.New(forkex.Options{URL: s.Agent, Run: "gateway", HTTP: client})
			call(t, c, "msg-1")
			if key := call(t, c, "msg-2"); key != "" {
				t.Errorf("the work was given the key %s, and no grant arrived", key)
			}
			closed(t, c)
			if r := s.report("gateway"); len(r.Epochs) != 1 || r.Epochs[0].Closed != 1 || r.Epochs[0].Operations != 2 {
				t.Errorf("Close returned nil, and the ledger has %+v", r.Epochs)
			}
		})
		for _, path := range []string{"claim", "settle", "present"} {
			t.Run(fmt.Sprintf("%d, one %s", status, path), func(t *testing.T) {
				t.Parallel()
				l := newLedger(t)
				l.on(path, func(r request) move {
					if r.N == 1 {
						return say(status, "try later")
					}
					return answer
				})
				c, _ := newClient(l.URL, "gateway")
				if key := call(t, c, "msg-1"); key == "" {
					t.Error("the work ran without a claim, and only one answer was missing")
				}
				if path == "settle" && len(l.settles()) != 2 {
					t.Errorf("the settlement was sent %d times, not twice", len(l.settles()))
				}
				closed(t, c)
				nonces := map[string]int{}
				for _, r := range l.all() {
					if r.Path == path {
						nonces[r.Nonce]++
					}
				}
				if len(nonces) != 1 {
					t.Errorf("one %s has %d nonces", path, len(nonces))
				}
			})
		}
	}
}

// Both closes send the lost first claim again. The second is refused. Then the first gets no answer either.
func TestClose_BesideAnotherForgetsNoClaim(t *testing.T) {
	t.Parallel()
	s := newService(t)
	s.declare("two-closes", alone("source"))
	arrived, release := make(chan struct{}), make(chan struct{})
	client := wire(func(path string, n int, _ []byte, pass func() *http.Response) *http.Response {
		switch {
		case path == "claim" && n <= 3:
			return unread(pass, nil)
		case path == "claim" && n == 4:
			close(arrived)
			<-release
			return nil
		case path == "claim" && n == 5:
			return said(403, "no")
		}
		return pass()
	})
	c := forkex.New(forkex.Options{URL: s.Agent, Run: "two-closes", HTTP: client})
	call(t, c, "msg-lost")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		if c.Close(ctx) == nil {
			t.Error("the first Close returned nil, and it got no answer")
		}
	}()
	await(t, arrived, "the first close's claim")
	short, end := context.WithTimeout(context.Background(), patience)
	defer end()
	if c.Close(short) == nil {
		t.Error("the second Close returned nil, and it was refused")
	}
	cancel()
	close(release)
	await(t, done, "the first Close to return")
	closed(t, c)
	if r := s.report("two-closes"); len(r.Epochs) != 1 || r.Epochs[0].Closed != 1 || r.Epochs[0].Operations != 1 {
		t.Errorf("Close returned nil, and the ledger has %+v", r.Epochs)
	}
}

// Two claims are under way at once, and the one that was sent first is answered last.
func TestGrant_ThatComesLate(t *testing.T) {
	t.Parallel()
	for name, test := range map[string]struct{ replayed, want string }{
		"is good when it is its own":               {"", epochOf("late", 1) + "#2"},
		"is none when the other one had it before": {`{"granted":{"epoch":"` + epochOf("late", 1) + `","seq":3}}`, ""},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			l := newLedger(t)
			counted, release := make(chan struct{}), make(chan struct{})
			client := wire(func(path string, n int, _ []byte, pass func() *http.Response) *http.Response {
				if path != "claim" || n != 2 {
					return pass()
				}
				own := pass() // number 2
				close(counted)
				<-release
				if test.replayed != "" {
					return unread(func() *http.Response { return own }, said(200, test.replayed))
				}
				return own
			})
			told := &problems{}
			c := forkex.New(forkex.Options{URL: l.URL, Run: "late", HTTP: client, OnProblem: told.add})
			call(t, c, "msg-1")
			late := make(chan string, 1)
			go func() { late <- call(t, c, "msg-late") }()
			await(t, counted, "the late claim to be counted")
			if key := call(t, c, "msg-3"); key != epochOf("late", 1)+"#3" { // granted and settled meanwhile
				t.Errorf("the other claim has the key %q", key)
			}
			close(release)
			if key := <-late; key != test.want {
				t.Errorf("the late claim has the key %q, not %q", key, test.want)
			}
			closed(t, c)
			if want := map[bool]int{true: 0, false: 1}[test.want != ""]; told.count() != want {
				t.Errorf("%d problems told, not %d", told.count(), want)
			}
			if present := lastOf(t, l.presents()); present.Last != 3 || len(present.Open) != 0 {
				t.Errorf("the close is at %d with %v open", present.Last, present.Open)
			}
		})
	}
}

// An idle close arrives and makes the epoch, and its answer is lost. The next operation is refused, the one after isn't.
func TestAnUnansweredIdleCloseIsNotForgottenAfterARefusal(t *testing.T) {
	t.Parallel()
	s := newService(t)
	s.declare("idle-lost", alone("source"))
	var refusing atomic.Bool
	ctx, cancel := context.WithTimeout(context.Background(), patience)
	defer cancel()
	var mu sync.Mutex
	paths := map[string]string{} // by nonce
	client := wire(func(path string, n int, body []byte, pass func() *http.Response) *http.Response {
		var sent struct{ Nonce string }
		if err := json.Unmarshal(body, &sent); err != nil {
			t.Error(err)
		}
		mu.Lock()
		if before := paths[sent.Nonce]; before != "" && before != path {
			t.Errorf("a %s and a %s have the same nonce", before, path)
		}
		paths[sent.Nonce] = path
		mu.Unlock()
		switch {
		case path == "present" && n == 1:
			defer cancel()
			return unread(pass, nil)
		case refusing.Load():
			return said(403, "no")
		}
		return pass()
	})
	c := forkex.New(forkex.Options{URL: s.Agent, Run: "idle-lost", HTTP: client})
	if c.Close(ctx) == nil {
		t.Error("Close returned nil, and nobody confirmed it")
	}
	refusing.Store(true)
	if key := call(t, c, "msg-1"); key != "" {
		t.Errorf("the work was given the key %s, and the ledger refused", key)
	}
	refusing.Store(false)
	if key := call(t, c, "msg-2"); key == "" {
		t.Error("the work ran without a claim, and the ledger can be reached")
	}
	closed(t, c)
	if r := s.report("idle-lost"); len(r.Epochs) != 1 || r.Epochs[0].Closed != 1 || !slices.Equal(slices.Compact(r.kinds()), []string{"missed"}) {
		t.Errorf("one process began the epochs %+v, with %v", r.Epochs, r.kinds())
	}
}

func TestACopyAsksForEveryUnansweredClaimOfItsSource(t *testing.T) {
	t.Parallel()
	s := newService(t)
	c, _ := newClient(unheardClaims(t, s, 2, 7), "copied-claims")
	call(t, c, "msg-1")
	call(t, c, "msg-2")
	call(t, c, "msg-3")
	at := s.forked("child")
	closed(t, c)
	s.goesOn("source", "copied-claims", nil)
	s.declare("copied-claims", alone("source"), copyOf("source", "child", at))
	r := s.report("copied-claims")
	if len(r.Epochs) != 2 || r.Epochs[1].Closed != 1 {
		t.Fatalf("the ledger has %+v", r.Epochs)
	}
	if lacks := r.Epochs[1].Lacks; !slices.Equal(lacks, []int{2, 3}) {
		t.Errorf("the copy asked for the claims %v of its source, not for 2 and 3", lacks)
	}
}

func TestGrant_WithANumberTheLedgerCannotCountIsNoAnswer(t *testing.T) {
	t.Parallel()
	for _, number := range []string{"9007199254740992", "9223372036854775807", "0", "-1"} {
		t.Run(number, func(t *testing.T) {
			t.Parallel()
			l := newLedger(t)
			c, told := newClient(l.URL, "numbers")
			call(t, c, "msg-1")
			l.on("claim", func(request) move {
				return say(200, `{"granted":{"epoch":"`+epochOf("numbers", 1)+`","seq":`+number+`}}`)
			})
			if key := call(t, c, "msg-2"); key != "" || told.count() != 1 {
				t.Errorf("the work was given the key %q, with %d problems told", key, told.count())
			}
			l.onEach(nil)
			call(t, c, "msg-3")
			if claim := lastOf(t, l.claims()); claim.Last != 1 || claim.Missed != 1 {
				t.Errorf("the next claim is %s", claim.Raw)
			}
			closed(t, c)
		})
	}
}

func TestClose_SaysWhenMoreClaimsWereLostThanAreKept(t *testing.T) {
	t.Parallel()
	const kept = 10_000
	for extra, name := range []string{"as many as are kept", "one more"} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			var away atomic.Bool
			var seq, last atomic.Int64
			client := &http.Client{Transport: through(func(r *http.Request) (*http.Response, error) {
				switch path := strings.TrimPrefix(r.URL.Path, "/forkex/"); {
				case path == "claim" && away.Load():
					return said(200, "{}"), nil
				case path == "claim":
					return said(200, fmt.Sprintf(`{"granted":{"epoch":"`+epochOf("outage", 1)+`","seq":%d}}`, seq.Add(1))), nil
				case path == "settle":
					return said(200, `{"settled":"recorded"}`), nil
				}
				var present request
				if err := json.NewDecoder(r.Body).Decode(&present); err != nil {
					t.Error(err)
				}
				last.Store(int64(present.Last))
				if present.Missed != kept+extra {
					t.Errorf("the close tells of %d missed operations, not %d", present.Missed, kept+extra)
				}
				return said(200, `{"epoch":"`+epochOf("outage", 1)+`"}`), nil
			})}
			c := forkex.New(forkex.Options{URL: "http://ledger", Run: "outage", HTTP: client})
			call(t, c, "msg-1")
			away.Store(true)
			for range kept + extra {
				_, _ = forkex.Do(context.Background(), c, "chat", chat, func(context.Context, forkex.Operation) (reply, error) { return reply{}, nil })
			}
			away.Store(false)
			ctx, cancel := context.WithTimeout(context.Background(), patience)
			defer cancel()
			err := c.Close(ctx)
			if extra == 0 && err != nil || extra > 0 && (err == nil || !strings.Contains(err.Error(), "10000 claims")) {
				t.Errorf("Close returned %v after %d lost claims", err, kept+extra)
			}
			if last.Load() != kept+1 {
				t.Errorf("the close is at %d, and each kept claim was answered: %d", last.Load(), kept+1)
			}
		})
	}
}

// The ledger can never take this claim, and a 503 leaves it open whether it did.
func TestAClaimThatCanNeverBeValidHoldsNothingBack(t *testing.T) {
	t.Parallel()
	for name, bad := range map[string]string{
		"no name":                        "",
		"a name of 513":                  strings.Repeat("n", 513),
		"a name of 257 emoji, 514 units": strings.Repeat("\U0001F600", 257),
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			s := newService(t)
			s.declare("bad-name", alone("source"))
			client := wire(func(path string, n int, _ []byte, pass func() *http.Response) *http.Response {
				if path == "claim" && n == 1 {
					return said(503, "try later")
				}
				return pass()
			})
			told := &problems{}
			c := forkex.New(forkex.Options{URL: s.Agent, Run: "bad-name", HTTP: client, OnProblem: told.add})
			ran := false
			_, err := forkex.Do(context.Background(), c, bad, chat, func(_ context.Context, op forkex.Operation) (reply, error) {
				ran = op.Key == ""
				return reply{}, nil
			})
			if !ran || err != nil || told.count() != 1 {
				t.Errorf("the work ran without a key: %v, with %v and %d problems told", ran, err, told.count())
			}
			allClaimed(t, []string{call(t, c, "msg-1"), call(t, c, "msg-2")})
			closed(t, c)
			if r := s.report("bad-name"); r.Count != 2 || len(r.Epochs) != 1 || r.Epochs[0].Closed != 1 || !slices.Equal(slices.Compact(r.kinds()), []string{"missed"}) {
				t.Errorf("the ledger counts %d calls in %+v, with %v", r.Count, r.Epochs, r.kinds())
			}
		})
	}
}

func TestANameOfTheLongestLengthIsClaimed(t *testing.T) {
	t.Parallel()
	s := newService(t)
	c, told := newClient(s.Agent, strings.Repeat("r", 128))
	for _, name := range []string{strings.Repeat("n", 512), strings.Repeat("\U0001F600", 256), "\xff\xfe"} {
		_, _ = forkex.Do(context.Background(), c, name, chat, func(_ context.Context, op forkex.Operation) (reply, error) {
			if op.Key == "" {
				t.Errorf("a name of %d bytes was not claimed", len(name))
			}
			return reply{}, nil
		})
	}
	closed(t, c)
	if told.count() != 0 {
		t.Errorf("%d problems told: %v", told.count(), told.told)
	}
}

// The service reads U+FFFD for each byte that is no UTF-8, and names the epochs so.
func TestARunWhoseNameIsNoUTF8IsCounted(t *testing.T) {
	t.Parallel()
	s := newService(t)
	c, told := newClient(s.Agent, "caf\xe9\xe9")
	allClaimed(t, []string{call(t, c, "msg-1")})
	closed(t, c)
	if told.count() != 0 {
		t.Errorf("%d problems told", told.count())
	}
}

// Nothing the client could ask for this run would be taken, so it asks nothing and Close doesn't wait.
func TestARunThatTheLedgerCannotNameIsToldAtOnce(t *testing.T) {
	t.Parallel()
	for name, run := range map[string]string{"no name": "", "a name of 129": strings.Repeat("r", 129)} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			var sent atomic.Int32
			client := wire(func(string, int, []byte, func() *http.Response) *http.Response {
				sent.Add(1)
				return said(400, `{"error":"run must be text of 1 to 128 characters"}`)
			})
			told := &problems{}
			c := forkex.New(forkex.Options{URL: "http://ledger", Run: run, HTTP: client, OnProblem: told.add})
			if key := call(t, c, "msg-1"); key != "" || told.count() != 1 {
				t.Errorf("the work was given the key %q, with %d problems told", key, told.count())
			}
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			if err := c.Close(ctx); err == nil || ctx.Err() != nil {
				t.Errorf("Close returned %v, not an error at once", err)
			}
			if sent.Load() != 0 {
				t.Errorf("%d requests were sent", sent.Load())
			}
		})
	}
}

// A 400 of the service proves that it never counted the claim. One of something in between, or another refusal, doesn't.
func TestAnUnansweredFirstClaimThatIsRefused(t *testing.T) {
	t.Parallel()
	for name, test := range map[string]struct {
		status int
		body   string
		freed  bool
	}{
		"by the service with 400":    {400, `{"error":"input must be text of 1 to 512 characters"}`, true},
		"by a gateway with 400":      {400, "<html>400 Bad Request</html>", false},
		"by the service with 403":    {403, `{"error":"the worker knows no machine at 10.0.0.9"}`, false},
		"by a gateway with JSON 400": {400, `{"message":"no"}`, false},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			var mu sync.Mutex
			first := ""
			l := newLedger(t)
			client := wire(func(path string, n int, body []byte, pass func() *http.Response) *http.Response {
				var asked struct{ Nonce string }
				_ = json.Unmarshal(body, &asked)
				mu.Lock()
				defer mu.Unlock()
				if path == "claim" && n == 1 {
					first = asked.Nonce
				}
				switch {
				case path != "claim" || asked.Nonce != first:
					return pass()
				case n <= 3:
					return said(503, "try later")
				}
				return said(test.status, test.body)
			})
			c := forkex.New(forkex.Options{URL: l.URL, Run: "refused-first", HTTP: client})
			call(t, c, "msg-1")
			if key := call(t, c, "msg-2"); (key != "") != test.freed {
				t.Errorf("the next operation has the key %q, and the first claim can have been counted: %v", key, !test.freed)
			}
		})
	}
}

func TestAnUnansweredIdleCloseThatTheServiceNeverTakesHoldsNothingBack(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	l.on("present", func(r request) move {
		if r.N == 1 {
			return lose
		}
		return say(400, `{"error":"source has all the epochs it may have"}`)
	})
	c, _ := newClient(l.URL, "refused-idle")
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if c.Close(ctx) == nil {
		t.Error("Close returned nil, and it was refused")
	}
	if key := call(t, c, "msg-1"); key == "" {
		t.Error("the operation after a close that made no epoch has no claim")
	}
}

// Another run's epoch, or no epoch of the service at all.
var foreign = []string{"beta/0123456789abcdef01234567", "alphabet/0123456789abcdef01234567", "/0123456789abcdef01234567", "done"}

func TestClose_IsNotConfirmedByAnotherRunsEpoch(t *testing.T) {
	t.Parallel()
	for _, epoch := range foreign {
		t.Run(epoch, func(t *testing.T) {
			t.Parallel()
			s := newService(t)
			var honest atomic.Bool
			client := wire(func(path string, n int, _ []byte, pass func() *http.Response) *http.Response {
				if path == "present" && !honest.Load() {
					return said(200, `{"epoch":"`+epoch+`"}`)
				}
				return pass()
			})
			c := forkex.New(forkex.Options{URL: s.Agent, Run: "alpha", HTTP: client})
			key := call(t, c, "msg-1")
			ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
			defer cancel()
			if c.Close(ctx) == nil {
				t.Error("Close returned nil, and the epoch isn't one of this run")
			}
			honest.Store(true)
			if next := call(t, c, "msg-2"); next != strings.Replace(key, "#1", "#2", 1) {
				t.Errorf("the next key is %q after %q", next, key)
			}
			closed(t, c)
			if r := s.report("alpha"); len(r.Epochs) != 1 || r.Epochs[0].Closed != 1 {
				t.Errorf("the ledger has %+v", r.Epochs)
			}
		})
	}
}

func TestGrant_InAnotherRunsEpochIsNoAnswer(t *testing.T) {
	t.Parallel()
	for name, body := range map[string]string{
		"to the first claim": `{"granted":{"epoch":"beta/0123456789abcdef01234567","seq":1}}`,
		"to a later claim":   `{"forked":{"epoch":"beta/0123456789abcdef01234567","parent":"%s","at":1}}`,
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			s := newService(t)
			var epoch atomic.Value
			client := wire(func(path string, n int, _ []byte, pass func() *http.Response) *http.Response {
				later := strings.Contains(body, "%s")
				if path == "claim" && (n == 1 && !later || n == 2 && later) {
					if later {
						return said(200, fmt.Sprintf(body, epoch.Load()))
					}
					return said(200, body)
				}
				return pass()
			})
			c := forkex.New(forkex.Options{URL: s.Agent, Run: "alpha", HTTP: client})
			first := call(t, c, "msg-1")
			epoch.Store(strings.TrimSuffix(first, "#1"))
			second := call(t, c, "msg-2")
			if strings.Contains(body, "%s") == (first == "") || strings.Contains(body, "%s") != (second == "") {
				t.Errorf("the keys are %q and %q", first, second)
			}
			if third := call(t, c, "msg-3"); !strings.HasPrefix(third, "alpha/") {
				t.Errorf("the next key is %q", third)
			}
			closed(t, c)
			if r := s.report("alpha"); len(r.Epochs) != 1 || r.Epochs[0].Closed != 1 {
				t.Errorf("the ledger has %+v", r.Epochs)
			}
		})
	}
}

func TestFork_ThatIsNotToldWholeChangesNothing(t *testing.T) {
	t.Parallel()
	first, second := epochOf("half-forked", 1), epochOf("half-forked", 2)
	for name, body := range map[string]string{
		"at is a text":     `{"forked":{"epoch":"` + second + `","parent":"` + first + `","at":"1"}}`,
		"at is missing":    `{"forked":{"epoch":"` + second + `","parent":"` + first + `"}}`,
		"at is null":       `{"forked":{"epoch":"` + second + `","parent":"` + first + `","at":null}}`,
		"at is negative":   `{"forked":{"epoch":"` + second + `","parent":"` + first + `","at":-1}}`,
		"at is a fraction": `{"forked":{"epoch":"` + second + `","parent":"` + first + `","at":1.5}}`,
		"at is too large":  `{"forked":{"epoch":"` + second + `","parent":"` + first + `","at":9007199254740992}}`,
		"no parent":        `{"forked":{"epoch":"` + second + `","at":1}}`,
		"another parent":   `{"forked":{"epoch":"` + second + `","parent":"` + epochOf("half-forked", 7) + `","at":1}}`,
		"granted as well":  `{"forked":{"epoch":"` + second + `","parent":"` + first + `","at":1},"granted":{"epoch":"` + first + `","seq":2}}`,
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			l := newLedger(t)
			c, told := newClient(l.URL, "half-forked")
			call(t, c, "msg-1")
			l.on("claim", func(r request) move {
				if r.N == 2 {
					return say(200, body)
				}
				return answer
			})
			if key := call(t, c, "msg-2"); key != "" || told.count() != 1 || len(l.claims()) != 2 {
				t.Errorf("the work was given the key %q after %d claims, with %d problems told", key, len(l.claims()), told.count())
			}
			call(t, c, "msg-3")
			if claim := lastOf(t, l.claims()); claim.epoch() != first || claim.Missed != 1 {
				t.Errorf("the next claim is %s", claim.Raw)
			}
			closed(t, c)
			if present := lastOf(t, l.presents()); present.Came != nil {
				t.Errorf("the close says that this machine is a copy of %v", present.Came)
			}
		})
	}
}

// One request finds the epoch of a lost idle close. The claim then has seven left: three that end in a fork, and three
// more, or four when the fork is told at once.
func TestTheBudgetOfAClaimCountsWhatWasSent(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, _ := newClient(l.URL, "budget")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	l.on("present", func(request) move { cancel(); return unheard })
	if c.Close(ctx) == nil {
		t.Error("Close returned nil, and nobody confirmed it")
	}
	l.onEach(func(r request) move {
		if r.Path == "present" {
			return answer
		}
		if r.Path == "claim" && r.N == 1 {
			l.becomeCopy()
		}
		if r.Path == "claim" && r.N != 3 && r.N != 6 {
			return lose
		}
		return answer
	})
	if key := call(t, c, "msg-1"); key == "" {
		t.Errorf("the work ran without a claim after %d requests, and the 7th is answered", len(l.claims())+1)
	}
	if sent := len(l.claims()); sent != 6 {
		t.Errorf("the claim took %d requests, not 6", sent)
	}
	closed(t, c)
}

// A client of the caller that panics is one that got no answer.
func TestOptions_APanicInTheGivenClientHoldsNothingBack(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	var broken atomic.Bool
	broken.Store(true)
	network := &http.Transport{DisableKeepAlives: true}
	c := forkex.New(forkex.Options{URL: l.URL, Run: "panicking-client", HTTP: &http.Client{Transport: through(func(r *http.Request) (*http.Response, error) {
		if broken.Load() {
			panic("a careless transport")
		}
		return network.RoundTrip(r)
	})}})
	if key := call(t, c, "msg-1"); key != "" {
		t.Errorf("the work was given the key %s", key)
	}
	broken.Store(false)
	if key := call(t, c, "msg-2"); key == "" {
		t.Error("the next operation has no claim, and the ledger can be reached")
	}
	closed(t, c)
}

func TestTheFirstClaimCountedUnheardMadeTheOnlyEpoch(t *testing.T) {
	t.Parallel()
	for name, goesOn := range map[string]bool{"and work goes on": true, "and it is closed": false} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			s := newService(t)
			s.declare("unheard-first", alone("source"))
			c, _ := newClient(unheardClaims(t, s, 1, 3), "unheard-first")
			call(t, c, "msg-1")
			if goesOn {
				if key := call(t, c, "msg-2"); !strings.HasSuffix(key, "#2") {
					t.Errorf("the second operation has the key %q, and the first grant isn't its own", key)
				}
			}
			closed(t, c)
			r := s.report("unheard-first")
			if len(r.Epochs) != 1 || r.Epochs[0].Closed != 1 || slices.Contains(r.kinds(), "restarted") {
				t.Errorf("one process began the epochs %+v, not one that is closed, with %v", r.Epochs, r.kinds())
			}
			if r.Verdict != "UNVERIFIED" || !slices.Contains(r.kinds(), "missed") {
				t.Errorf("the run is %s with %v, and one operation ran without a claim", r.Verdict, r.kinds())
			}
			if goesOn && (r.Count != 2 || !slices.Equal(r.answers(), []string{"msg-2"})) {
				t.Errorf("%d operations with the answers %v", r.Count, r.answers())
			}
		})
	}
}

// slow is an input that takes its time, or panics.
type slow struct{ entered, release chan struct{} }

func (s slow) MarshalJSON() ([]byte, error) {
	if s.entered == nil {
		panic("a careless input")
	}
	close(s.entered)
	<-s.release
	return []byte("{}"), nil
}

func TestClose_WaitsForAnOperationThatStillReadsItsInput(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, _ := newClient(l.URL, "slow-input")
	input := slow{make(chan struct{}), make(chan struct{})}
	work := func(context.Context, forkex.Operation) (reply, error) { return reply{ID: "msg-1"}, nil }
	worked, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(worked)
		_, _ = forkex.Do(context.Background(), c, "chat", forkex.Describe[reply]{Input: input, ResponseID: idOf}, work)
	}()
	await(t, input.entered, "the input to be read")
	go func() {
		defer close(done)
		ctx, cancel := context.WithTimeout(context.Background(), patience)
		defer cancel()
		if err := c.Close(ctx); err != nil {
			t.Errorf("Close returned %v", err)
		}
	}()
	time.Sleep(100 * time.Millisecond) // a close that doesn't wait has the time to show it
	if len(l.presents()) != 0 {
		t.Error("the machine said it is done with an operation under way")
	}
	close(input.release)
	await(t, worked, "Do to return")
	await(t, done, "Close to return")
	if all := l.all(); all[len(all)-1].Path != "present" {
		t.Errorf("the last word is a %s", all[len(all)-1].Path)
	}
}

func TestClose_DoesNotWaitForAnInputThatPanicked(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, told := newClient(l.URL, "panicking-input")
	got, err := forkex.Do(context.Background(), c, "chat", forkex.Describe[reply]{Input: slow{}}, func(context.Context, forkex.Operation) (reply, error) {
		return reply{ID: "msg-1"}, nil
	})
	if got.ID != "msg-1" || err != nil || told.count() != 1 {
		t.Errorf("Do returned %v and %v, with %d problems told", got, err, told.count())
	}
	closed(t, c)
}

func TestGrant_OfAnotherOperationIsNoAnswer(t *testing.T) {
	t.Parallel()
	for name, body := range map[string]string{
		"one that is under way":     `{"granted":{"epoch":"` + epochOf("replayed", 1) + `","seq":2}}`,
		"one that ended":            `{"granted":{"epoch":"` + epochOf("replayed", 1) + `","seq":1}}`,
		"one of another epoch":      `{"granted":{"epoch":"` + epochOf("replayed", 9) + `","seq":3}}`,
		"a fork of another epoch":   `{"forked":{"epoch":"` + epochOf("replayed", 9) + `","parent":"` + epochOf("replayed", 8) + `","at":2}}`,
		"a fork into its own epoch": `{"forked":{"epoch":"` + epochOf("replayed", 1) + `","parent":"` + epochOf("replayed", 1) + `","at":2}}`,
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			l := newLedger(t)
			c, told := newClient(l.URL, "replayed")
			call(t, c, "msg-1")
			finish := open(t, c) // the second operation
			l.on("claim", func(request) move { return say(200, body) })
			if key := call(t, c, "msg-3"); key != "" {
				t.Errorf("the work was given the key %s, which belongs to another", key)
			}
			if told.count() != 1 {
				t.Errorf("%d problems told, not one", told.count())
			}
			l.onEach(nil)
			call(t, c, "msg-4")
			if claim := lastOf(t, l.claims()); claim.epoch() != epochOf("replayed", 1) || claim.Missed != 1 || !slices.Equal(claim.Open, []string{epochOf("replayed", 1) + "#2"}) {
				t.Errorf("the next claim is %s", claim.Raw)
			}
			finish("msg-2")
			closed(t, c)
		})
	}
}

// Nothing in here may be sent on, whoever's client it is.
func TestARedirectIsARefusal(t *testing.T) {
	t.Parallel()
	for name, status := range map[string]int{"307": 307, "302": 302} {
		for whose, given := range map[string]*http.Client{"its own client": nil, "a given client": patient()} {
			t.Run(name+", "+whose, func(t *testing.T) {
				t.Parallel()
				var heard atomic.Int32
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					heard.Add(1)
					_, _ = io.Copy(io.Discard, r.Body)
					http.Redirect(w, r, r.URL.Path, status)
				}))
				t.Cleanup(server.Close)
				var client http.Client
				options := forkex.Options{URL: server.URL, Run: "redirected"}
				if given != nil {
					client = *given
					options.HTTP = &client
				}
				if key := call(t, forkex.New(options), "msg-1"); key != "" {
					t.Errorf("the work was given the key %s", key)
				}
				if heard.Load() != 1 {
					t.Errorf("one claim made %d requests, not 1", heard.Load())
				}
				if client.CheckRedirect != nil {
					t.Error("the caller's client was changed")
				}
			})
		}
	}
}

func TestARefusalIsFinalAlthoughItsBodyBreaksOff(t *testing.T) {
	t.Parallel()
	for _, path := range []string{"claim", "settle"} {
		t.Run(path, func(t *testing.T) {
			t.Parallel()
			l := newLedger(t)
			var heard atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/forkex/"+path {
					l.serve(w, r)
					return
				}
				heard.Add(1)
				_, _ = io.Copy(io.Discard, r.Body)
				w.Header().Set("Content-Length", "100")
				w.WriteHeader(http.StatusForbidden)
				_, _ = io.WriteString(w, "half") // the server then breaks the connection
			}))
			t.Cleanup(server.Close)
			c, told := newClient(server.URL, "broken-off")
			call(t, c, "msg-1")
			if heard.Load() != 1 || told.count() != 1 {
				t.Errorf("a refused %s was sent %d times, with %d problems told", path, heard.Load(), told.count())
			}
		})
	}
}

func TestAnAnswerOverTheLimitIsNotBelieved(t *testing.T) {
	t.Parallel()
	// Up to the limit it is a whole answer.
	long := func(body string) move { return say(200, body+strings.Repeat(" ", 1<<20-len(body))+"and more") }
	for path, body := range map[string]string{
		"claim":   `{"granted":{"epoch":"` + epochOf("long", 1) + `","seq":1}}`,
		"settle":  `{"settled":"recorded"}`,
		"present": `{"epoch":"` + epochOf("long", 1) + `"}`,
	} {
		t.Run(path, func(t *testing.T) {
			t.Parallel()
			l := newLedger(t)
			l.on(path, func(r request) move {
				if r.N == 1 {
					return long(body)
				}
				return answer
			})
			c, told := newClient(l.URL, "long")
			if key := call(t, c, "msg-1"); (key == "") != (path == "claim") {
				t.Errorf("the work was given the key %q", key)
			}
			closed(t, c)
			if told.count() != 1 {
				t.Errorf("%d problems told, not one", told.count())
			}
			var sent int
			for _, r := range l.all() {
				if r.Path == path {
					sent++
				}
			}
			if path != "claim" && sent != 2 {
				t.Errorf("the %s was sent %d times, not again after the answer that is none", path, sent)
			}
		})
	}
}

func TestClose_SaysThatItWasRefused(t *testing.T) {
	t.Parallel()
	for name, then := range map[string]move{"each time": say(403, `{"error":"no such machine"}`), "and then the ledger is silent": lose} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			l := newLedger(t)
			l.on("present", func(r request) move {
				if r.N == 1 {
					return say(403, `{"error":"no such machine"}`)
				}
				return then
			})
			c, _ := newClient(l.URL, "refused-close")
			call(t, c, "msg-1")
			ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
			defer cancel()
			err := c.Close(ctx)
			if err == nil || !strings.Contains(fmt.Sprint(err), "refused with 403") {
				t.Errorf("Close returned %v, not that the ledger refused", err)
			}
			if sent := len(l.presents()); sent < 2 {
				t.Errorf("Close asked %d time(s), and its time wasn't over", sent)
			}
		})
	}
}

// An epoch of a run is named by the run, a slash, and whatever the service puts after it. With several workers, that is
// the machine as well.
func TestEpoch_OfTheRunIsTakenInEachFormOfTheService(t *testing.T) {
	t.Parallel()
	for name, test := range map[string]struct {
		run  string
		form func(run string, n int) string
	}{
		"the run and a hash":              {"alpha", epochOf},
		"the run, the machine and a hash": {"alpha", func(run string, n int) string { return fmt.Sprintf("%s/mch_7f3a9c/%064x", run, n) }},
		"a run with a space in it":        {"nightly review", epochOf},
		"a run with a slash in it":        {"nightly/review", epochOf},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			l := newLedger(t)
			l.form = test.form
			c, told := newClient(l.URL, test.run)
			first, second := test.form(test.run, 1), test.form(test.run, 2)
			keys := []string{call(t, c, "msg-1"), call(t, c, "msg-2")}
			l.becomeCopy()
			keys = append(keys, call(t, c, "msg-3"))
			if want := []string{first + "#1", first + "#2", second + "#1"}; !slices.Equal(keys, want) {
				t.Errorf("the keys are %q, not %q", keys, want)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			if err := c.Close(ctx); err != nil {
				t.Errorf("Close returned %v, not nil", err)
			}
			if present := lastOf(t, l.presents()); present.epoch() != second || present.Came == nil || *present.Came != (came{first, 2}) || present.Missed != 0 {
				t.Errorf("the close is %s", present.Raw)
			}
			if told.count() != 0 {
				t.Errorf("%d problems told", told.count())
			}
		})
	}
}

// What is no epoch of the run alpha.
var noEpoch = map[string]string{
	"an empty name":                   "",
	"no slash":                        "epoch-1",
	"another run's":                   "beta/0123456789abcdef01234567",
	"another run's, with the machine": "beta/mch_7f3a9c/0123456789abcdef01234567",
	"a run's that begins the same":    "alphabet/0123456789abcdef01234567",
	"nothing after the slash":         "alpha/",
	"a space":                         "alpha/0123456789ab cdef01234567",
	"a space at the end":              "alpha/0123456789abcdef01234567 ",
	"a tab":                           "alpha/0123456789ab\tcdef01234567",
	"a line break":                    "alpha/0123456789abcdef01234567\n",
	"a zero byte":                     "alpha/0123456789ab\x00cdef01234567",
	"an escape":                       "alpha/\x1b[2J0123456789abcdef01234567",
	"a delete character":              "alpha/0123456789ab\x7fcdef01234567",
	"a space, with the machine":       "alpha/mch_7f 3a9c/0123456789abcdef01234567",
	"a line break, with the machine":  "alpha/mch_7f3a9c\n/0123456789abcdef01234567",
}

// inEpoch is the answer that confirms a close, a claim or a fork in the epoch of this name.
func inEpoch(t *testing.T, format, name string) move {
	t.Helper()
	quoted, err := json.Marshal(name)
	if err != nil {
		t.Fatal(err)
	}
	return say(200, strings.Replace(format, "NAME", string(quoted), 1))
}

// notClosed closes the client, which must fail.
func notClosed(t *testing.T, c *forkex.Client) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if c.Close(ctx) == nil {
		t.Fatal("Close returned nil, and the epoch isn't one of this run")
	}
}

// unchanged says that the client is where it was before the wrong answers, now that the ledger answers itself: its next
// request says so, it counts on in the one epoch of the run, and it closes as no copy. The ledger refuses other epochs.
func unchanged(t *testing.T, l *ledger, c *forkex.Client, epoch string, last, missed int) {
	t.Helper()
	before := len(l.all())
	l.onEach(nil)
	if key := call(t, c, "msg-next"); !strings.HasPrefix(key, epochOf("alpha", 1)+"#") {
		t.Errorf("the next key is %q", key)
	}
	if next := l.all()[before]; next.epoch() != epoch || next.Last != last || next.Came != nil {
		t.Errorf("the next request is %s", next.Raw)
	}
	closed(t, c)
	if present := lastOf(t, l.presents()); present.epoch() != epochOf("alpha", 1) || present.Missed != missed || present.Came != nil {
		t.Errorf("the close is %s", present.Raw)
	}
	if epochs, _, _ := l.books(epochOf("alpha", 1)); epochs != 1 {
		t.Errorf("one process began %d epochs", epochs)
	}
}

func TestEpoch_ThatIsNotTheRunsIsNoFirstAnswer(t *testing.T) {
	t.Parallel()
	for name, epoch := range noEpoch {
		t.Run("to a claim, "+name, func(t *testing.T) {
			t.Parallel()
			l := newLedger(t)
			l.on("claim", func(request) move { return inEpoch(t, `{"granted":{"epoch":NAME,"seq":1}}`, epoch) })
			c, told := newClient(l.URL, "alpha")
			if key := call(t, c, "msg-1"); key != "" || told.count() != 1 {
				t.Fatalf("the work was given the key %q, with %d problems told", key, told.count())
			}
			unchanged(t, l, c, "null", 0, 1)
		})
		t.Run("to a claim and its close, "+name, func(t *testing.T) {
			t.Parallel()
			l := newLedger(t)
			l.onEach(func(r request) move {
				if r.Path == "claim" {
					return inEpoch(t, `{"granted":{"epoch":NAME,"seq":1}}`, epoch)
				}
				return inEpoch(t, `{"epoch":NAME}`, epoch)
			})
			c, _ := newClient(l.URL, "alpha")
			if key := call(t, c, "msg-1"); key != "" {
				t.Fatalf("the work was given the key %q", key)
			}
			notClosed(t, c)
			unchanged(t, l, c, "null", 0, 1)
		})
		t.Run("to a close, "+name, func(t *testing.T) {
			t.Parallel()
			l := newLedger(t)
			l.on("present", func(request) move { return inEpoch(t, `{"epoch":NAME}`, epoch) })
			c, _ := newClient(l.URL, "alpha")
			notClosed(t, c)
			unchanged(t, l, c, "null", 0, 0)
		})
	}
}

func TestEpoch_ThatIsNotTheRunsChangesNothingLater(t *testing.T) {
	t.Parallel()
	first := epochOf("alpha", 1)
	for name, epoch := range noEpoch {
		for what, body := range map[string]string{
			"to a claim": `{"granted":{"epoch":NAME,"seq":2}}`,
			"as a fork":  `{"forked":{"epoch":NAME,"parent":"` + first + `","at":1}}`,
		} {
			t.Run(what+", "+name, func(t *testing.T) {
				t.Parallel()
				l := newLedger(t)
				c, told := newClient(l.URL, "alpha")
				call(t, c, "msg-1")
				l.on("claim", func(request) move { return inEpoch(t, body, epoch) })
				if key := call(t, c, "msg-2"); key != "" || told.count() != 1 {
					t.Fatalf("the work was given the key %q, with %d problems told", key, told.count())
				}
				unchanged(t, l, c, first, 1, 1)
			})
		}
		t.Run("to a close, "+name, func(t *testing.T) {
			t.Parallel()
			l := newLedger(t)
			c, _ := newClient(l.URL, "alpha")
			call(t, c, "msg-1")
			l.on("present", func(request) move { return inEpoch(t, `{"epoch":NAME}`, epoch) })
			notClosed(t, c)
			unchanged(t, l, c, first, 1, 0)
		})
	}
}
