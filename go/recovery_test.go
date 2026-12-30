package forkex_test

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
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
				limit, want := patience, "1 operation"
				if then == unheard { // it is asked for until the time ends
					limit, want = 300*time.Millisecond, "claim"
				}
				ctx, cancel := context.WithTimeout(context.Background(), limit)
				defer cancel()
				if err := c.Close(ctx); err == nil || !strings.Contains(err.Error(), want) || (ctx.Err() != nil) != (then == unheard) {
					t.Errorf("Close returned %v, and one claim is not answered", err)
				}
				l.onEach(nil)
				closed(t, c)
				if present := lastOf(t, l.presents()); present.epoch() != "epoch-1" || present.Last != before+1 {
					t.Errorf("the last close is at %s and %d, and the ledger counted %d", present.epoch(), present.Last, before+1)
				}
				if epochs, _, _ := l.books("epoch-1"); epochs != 1 {
					t.Errorf("one process began %d epochs", epochs)
				}
			})
		}
	}
}

type through func(*http.Request) (*http.Response, error)

func (f through) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// The first close arrives while the ledger still counts a claim that this client can't name, so it closes nothing, and
// its answer is lost. The next one knows of the claim. With the same nonce it would be taken for the first.
func TestClose_ThatKnowsMoreIsAnotherOne(t *testing.T) {
	t.Parallel()
	for name, before := range map[string]int{"after the first claim": 0, "after a later claim": 1} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			s := newService(t)
			s.declare("knows-more", alone("source"))
			ctx, cancel := context.WithTimeout(context.Background(), patience)
			defer cancel()
			network, heard := &http.Transport{DisableKeepAlives: true}, map[string]int{}
			client := &http.Client{Timeout: patience, Transport: through(func(r *http.Request) (*http.Response, error) {
				path := strings.TrimPrefix(r.URL.Path, "/forkex/")
				heard[path]++
				n := heard[path]
				if path == "claim" && n == before+4 { // the one that Close sends
					return &http.Response{StatusCode: 403, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("no")), Request: r}, nil
				}
				answer, err := network.RoundTrip(r)
				if err == nil && (path == "claim" && before < n && n < before+4 || path == "present" && n == 1) {
					answer.Body.Close()
					if path == "present" {
						cancel()
					}
					return nil, io.ErrUnexpectedEOF
				}
				return answer, err
			})}
			c := forkex.New(forkex.Options{URL: s.Agent, Run: "knows-more", HTTP: client})
			for range before {
				call(t, c, "msg")
			}
			call(t, c, "msg-lost")
			if c.Close(ctx) == nil {
				t.Error("Close returned nil, and its answer was lost")
			}
			closed(t, c)
			if r := s.report("knows-more"); len(r.Epochs) != 1 || r.Epochs[0].Closed != 1 {
				t.Errorf("Close returned nil, and the ledger has %+v", r.Epochs)
			}
		})
	}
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
		"one that is under way":     `{"granted":{"epoch":"epoch-1","seq":2}}`,
		"one that ended":            `{"granted":{"epoch":"epoch-1","seq":1}}`,
		"one of another epoch":      `{"granted":{"epoch":"epoch-9","seq":3}}`,
		"a fork of another epoch":   `{"forked":{"epoch":"epoch-9","parent":"epoch-8","at":2}}`,
		"a fork into its own epoch": `{"forked":{"epoch":"epoch-1","parent":"epoch-1","at":2}}`,
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			l := newLedger(t)
			c, told := newClient(l.URL, "replayed")
			call(t, c, "msg-1")
			finish := open(t, c) // epoch-1#2
			l.on("claim", func(request) move { return say(200, body) })
			if key := call(t, c, "msg-3"); key != "" {
				t.Errorf("the work was given the key %s, which belongs to another", key)
			}
			if told.count() != 1 {
				t.Errorf("%d problems told, not one", told.count())
			}
			l.onEach(nil)
			call(t, c, "msg-4")
			if claim := lastOf(t, l.claims()); claim.epoch() != "epoch-1" || claim.Missed != 1 || !slices.Equal(claim.Open, []string{"epoch-1#2"}) {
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
		"claim":   `{"granted":{"epoch":"epoch-1","seq":1}}`,
		"settle":  `{"settled":"recorded"}`,
		"present": `{"epoch":"epoch-1"}`,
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
