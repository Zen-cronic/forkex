package forkex_test

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"

	forkex "github.com/Zen-cronic/forkex/go"
)

var errProvider = errors.New("the provider said no")

func TestGO1_ClaimsBeforeTheWorkAndSettlesAfterIt(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, told := newClient(l.URL, "nightly-review")
	var during []request
	got, err := forkex.Do(context.Background(), c, "chat", chat, func(_ context.Context, op forkex.Operation) (reply, error) {
		during = l.all()
		if op.Key == "" {
			t.Error("the work has no key, and its claim was granted")
		}
		return reply{ID: "msg-1", Text: "Hello"}, nil
	})
	if want := (reply{ID: "msg-1", Text: "Hello"}); got != want || err != nil {
		t.Fatalf("Do returned %v and %v, not what the work returned", got, err)
	}
	closed(t, c)
	if len(during) != 1 || during[0].Path != "claim" {
		t.Fatalf("the ledger had %d requests when the work ran, not the claim alone", len(during))
	}
	claim := during[0]
	if claim.Run != "nightly-review" || claim.Name != "chat" || claim.Epoch != nil || claim.Last != 0 || claim.Missed != 0 || len(claim.Open) != 0 {
		t.Errorf("the first claim is %s", claim.Raw)
	}
	settles := l.settles()
	if len(settles) != 1 {
		t.Fatalf("%d settlements, not one", len(settles))
	}
	settle := settles[0]
	if settle.Run != "nightly-review" || settle.operation() != epochOf("nightly-review", 1)+"#1" || settle.Current != epochOf("nightly-review", 1) || settle.Last != 1 || settle.Outcome != "ok" || settle.response() != "msg-1" {
		t.Errorf("the settlement is %s", settle.Raw)
	}
	if told.count() != 0 {
		t.Errorf("%d problems told, and there was none", told.count())
	}
}

func TestGO1_FailedWorkIsSettledAsAnErrorAndReturnedAsItIs(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, _ := newClient(l.URL, "failed")
	got, err := forkex.Do(context.Background(), c, "chat", chat, func(context.Context, forkex.Operation) (reply, error) {
		return reply{ID: "msg-half", Text: "Half an answ"}, errProvider
	})
	if want := (reply{ID: "msg-half", Text: "Half an answ"}); got != want {
		t.Errorf("Do returned %v, not the value that the work returned beside its error", got)
	}
	if err != errProvider {
		t.Errorf("Do returned the error %v, not the very one of the work", err)
	}
	closed(t, c)
	settle := lastOf(t, l.settles())
	if settle.Outcome != "error" || settle.Response != nil {
		t.Errorf("the settlement says %s and %s, not error and null", settle.Outcome, settle.response())
	}
}

func TestGO1_AnAnswerWithoutAnIDIsSettledWithNull(t *testing.T) {
	t.Parallel()
	for name, responseID := range map[string]func(reply) string{"no ResponseID": nil, "an empty id": idOf} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			l := newLedger(t)
			c, _ := newClient(l.URL, "no-id")
			_, err := forkex.Do(context.Background(), c, "chat", forkex.Describe[reply]{ResponseID: responseID}, func(context.Context, forkex.Operation) (reply, error) {
				return reply{Text: "Hello"}, nil
			})
			if err != nil {
				t.Fatal(err)
			}
			closed(t, c)
			settle := lastOf(t, l.settles())
			if settle.Outcome != "ok" || settle.Response != nil {
				t.Errorf("the settlement says %s and %s, not ok and null", settle.Outcome, settle.response())
			}
		})
	}
}

func TestGO1_APanicInResponseIDNeverReachesTheAgent(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, told := newClient(l.URL, "careless")
	runs := 0
	describe := forkex.Describe[reply]{ResponseID: func(reply) string { panic("no id in here") }}
	got, err := forkex.Do(context.Background(), c, "chat", describe, func(context.Context, forkex.Operation) (reply, error) {
		runs++
		return reply{Text: "Hello"}, nil
	})
	if got.Text != "Hello" || err != nil || runs != 1 {
		t.Errorf("Do returned %v and %v after %d runs", got, err, runs)
	}
	if told.count() == 0 {
		t.Error("nobody was told that the answer's id could not be read")
	}
	closed(t, c)
	if len(l.settles()) == 0 {
		t.Error("the operation was never settled")
	}
}

func TestGO1_OnlyTheHashOfTheInputLeavesTheMachine(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, _ := newClient(l.URL, "input")
	const private = "the merger with Larkspur closes on Friday"
	for _, input := range []any{private, private, "something else", nil, map[string]any{"messages": []string{private}}} {
		_, err := forkex.Do(context.Background(), c, "chat", forkex.Describe[reply]{Input: input, ResponseID: idOf}, func(context.Context, forkex.Operation) (reply, error) {
			return reply{ID: "msg", Text: private}, nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	closed(t, c)
	for _, r := range l.all() {
		if strings.Contains(r.Raw, "Larkspur") || strings.Contains(r.Raw, base64.StdEncoding.EncodeToString([]byte(private))) {
			t.Errorf("a %s carries what the work was asked or what it answered", r.Path)
		}
	}
	claims := l.claims()
	if len(claims) != 5 {
		t.Fatalf("%d claims, not 5", len(claims))
	}
	if claims[0].Input != claims[1].Input {
		t.Error("the same input has two hashes")
	}
	if claims[0].Input == claims[2].Input {
		t.Error("two inputs have one hash")
	}
	for _, i := range []int{0, 2, 4} {
		if !isSHA256(claims[i].Input) {
			t.Errorf("claim %d describes its input with %d characters that are no SHA-256", i+1, len(claims[i].Input))
		}
	}
}

func isSHA256(text string) bool {
	if sum, err := hex.DecodeString(text); err == nil && len(sum) == 32 {
		return true
	}
	for _, encoding := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding, base64.URLEncoding, base64.RawURLEncoding} {
		if sum, err := encoding.DecodeString(text); err == nil && len(sum) == 32 {
			return true
		}
	}
	return false
}

func TestGO1_AnInputThatCannotBeWrittenDownDoesNotStopTheWork(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, told := newClient(l.URL, "odd-input")
	runs := 0
	got, err := forkex.Do(context.Background(), c, "chat", forkex.Describe[reply]{Input: make(chan int), ResponseID: idOf}, func(context.Context, forkex.Operation) (reply, error) {
		runs++
		return reply{ID: "msg-1"}, nil
	})
	if got.ID != "msg-1" || err != nil || runs != 1 {
		t.Errorf("Do returned %v and %v after %d runs", got, err, runs)
	}
	if told.count() == 0 {
		t.Error("nobody was told that the input could not be hashed")
	}
}

func TestPanic_IsSettledAsAnErrorAndGoesOn(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, _ := newClient(l.URL, "panics")
	thrown := errors.New("index out of range")
	func() {
		defer func() {
			if caught := recover(); caught != thrown {
				t.Errorf("the panic arrived as %v, not as the value that the work gave", caught)
			}
		}()
		_, _ = forkex.Do(context.Background(), c, "chat", chat, func(context.Context, forkex.Operation) (reply, error) { panic(thrown) })
		t.Error("Do returned, and the work panicked")
	}()
	closed(t, c) // The operation is no longer under way.
	settle := lastOf(t, l.settles())
	if settle.operation() != epochOf("panics", 1)+"#1" || settle.Outcome != "error" || settle.Response != nil {
		t.Errorf("the settlement of %s says %s and %s, not error and null", settle.operation(), settle.Outcome, settle.response())
	}
}

func TestPanic_GoesOnWhenThereWasNoClaim(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	l.on("claim", func(request) move { return lose })
	c, _ := newClient(l.URL, "panics-unclaimed")
	func() {
		defer func() {
			if caught := recover(); caught != "out of cheese" {
				t.Errorf("the panic arrived as %v", caught)
			}
		}()
		_, _ = forkex.Do(context.Background(), c, "chat", chat, func(context.Context, forkex.Operation) (reply, error) { panic("out of cheese") })
	}()
	l.onEach(nil)
	closed(t, c)
	if present := lastOf(t, l.presents()); present.Missed != 1 {
		t.Errorf("the close tells of %d missed operations, not 1", present.Missed)
	}
}

// What isn't an answer of the ledger.
var garbage = map[string]move{
	"a page of a proxy":              say(200, "<html><body>Please sign in</body></html>"),
	"nothing":                        say(200, ""),
	"an empty object":                say(200, "{}"),
	"null":                           say(200, "null"),
	"a list":                         say(200, "[]"),
	"half an answer":                 say(200, `{"granted":{"epoch":"`+epochOf("garbled", 1)+`","se`),
	"a grant without a number":       say(200, `{"granted":{"epoch":"`+epochOf("garbled", 1)+`"}}`),
	"a grant with the number 0":      say(200, `{"granted":{"epoch":"`+epochOf("garbled", 1)+`","seq":0}}`),
	"a grant with a text for number": say(200, `{"granted":{"epoch":"`+epochOf("garbled", 1)+`","seq":"1"}}`),
	"a grant without an epoch":       say(200, `{"granted":{"seq":1}}`),
	"a grant that is null":           say(200, `{"granted":null}`),
	"a fork without an epoch":        say(200, `{"forked":{"parent":"`+epochOf("garbled", 1)+`","at":1}}`),
	"the answer to a settlement":     say(200, `{"settled":"recorded"}`),
	"a refusal":                      say(403, `{"error":"the worker knows no machine at 10.0.0.9"}`),
	"no such page":                   say(404, "404 page not found"),
	"a failure":                      say(500, `{"error":"forkex failed; its log says why"}`),
	"a failure that looks granted":   say(502, `{"granted":{"epoch":"`+epochOf("garbled", 1)+`","seq":1}}`),
	"no answer":                      lose,
}

func TestGO2_WorkRunsOnceWithoutAKeyWhenTheAnswerIsNotTheLedgers(t *testing.T) {
	t.Parallel()
	for name, wrong := range garbage {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			l := newLedger(t)
			l.on("claim", func(request) move { return wrong })
			c, told := newClient(l.URL, "garbled")
			if key := call(t, c, "msg-1"); key != "" {
				t.Errorf("the work was given the key %s, and nothing was granted", key)
			}
			if told.count() == 0 {
				t.Error("nobody was told of the problem")
			}
			if sent := len(l.claims()); sent < 1 || sent > 3 {
				t.Errorf("the claim was sent %d times, not 1 to 3", sent)
			}
			l.onEach(nil)
			if key := call(t, c, "msg-2"); key == "" {
				t.Error("the next operation has no claim, and the ledger is back")
			}
			if claim := lastOf(t, l.claims()); claim.Missed != 1 {
				t.Errorf("the next claim tells of %d missed operations, not 1", claim.Missed)
			}
			closed(t, c)
			if present := lastOf(t, l.presents()); present.Missed != 1 {
				t.Errorf("the close tells of %d missed operations, not 1", present.Missed)
			}
			if settles := l.settles(); len(settles) != 1 || settles[0].response() != "msg-2" {
				t.Errorf("%d settlements, not the one of the claimed operation", len(settles))
			}
		})
	}
}

func TestGO2_EveryLaterRequestTellsHowManyWereMissed(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	down := func(request) move { return lose }
	c, _ := newClient(l.URL, "missed")
	call(t, c, "msg-1")
	l.on("claim", down)
	call(t, c, "msg-2")
	call(t, c, "msg-3")
	l.onEach(nil)
	call(t, c, "msg-4")
	call(t, c, "msg-5")
	l.on("claim", down)
	call(t, c, "msg-6")
	l.onEach(nil)
	call(t, c, "msg-7")
	closed(t, c)
	var told []int
	nonces := map[string]bool{}
	for _, claim := range l.claims() {
		if !nonces[claim.Nonce] { // each claim once, and not its repetitions
			told = append(told, claim.Missed)
		}
		nonces[claim.Nonce] = true
	}
	if want := []int{0, 0, 1, 2, 2, 2, 3}; !slices.Equal(told, want) {
		t.Errorf("the claims tell of %v missed operations, not %v", told, want)
	}
	if present := lastOf(t, l.presents()); present.Missed != 3 {
		t.Errorf("the close tells of %d missed operations, not 3", present.Missed)
	}
}

func TestGO2_ALostSettlementIsNoMissedOperation(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	l.on("settle", func(request) move { return lose })
	c, _ := newClient(l.URL, "not-missed")
	call(t, c, "msg-1")
	l.onEach(nil)
	call(t, c, "msg-2")
	closed(t, c)
	if present := lastOf(t, l.presents()); present.Missed != 0 {
		t.Errorf("the close tells of %d missed operations, and all were claimed", present.Missed)
	}
}

// deaf is an address where nothing listens. It stays taken for as long as the test runs, so nobody else can begin to.
func deaf(t *testing.T) string {
	t.Helper()
	socket, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_STREAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = syscall.Close(socket) })
	if err := syscall.Bind(socket, &syscall.SockaddrInet4{Addr: [4]byte{127, 0, 0, 1}}); err != nil {
		t.Fatal(err)
	}
	name, err := syscall.Getsockname(socket)
	if err != nil {
		t.Fatal(err)
	}
	return fmt.Sprintf("http://127.0.0.1:%d", name.(*syscall.SockaddrInet4).Port)
}

func TestGO2_WorkRunsWhenThereIsNoLedgerAtAll(t *testing.T) {
	t.Parallel()
	told := &problems{}
	for name, options := range map[string]forkex.Options{
		"nothing listens":     {URL: deaf(t), Run: "alone", OnProblem: told.add},
		"nobody is told":      {URL: deaf(t), Run: "alone"},
		"the address is none": {URL: "http://[nowhere", Run: "alone"},
		"no address":          {Run: "alone"},
		"the handler panics":  {URL: deaf(t), Run: "alone", OnProblem: func(error) { panic("a careless handler") }},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			c := forkex.New(options)
			if key := call(t, c, "msg-1"); key != "" {
				t.Errorf("the work was given the key %s, and there is no ledger", key)
			}
			_, err := forkex.Do(context.Background(), c, "chat", chat, func(context.Context, forkex.Operation) (reply, error) { return reply{}, errProvider })
			if err != errProvider {
				t.Errorf("Do returned the error %v, not the one of the work", err)
			}
		})
	}
	t.Cleanup(func() {
		if told.count() < 2 {
			t.Errorf("%d problems told, and two operations had one", told.count())
		}
	})
}

func TestGO2_ALedgerThatNeverAnswersDoesNotHoldTheWork(t *testing.T) {
	t.Parallel()
	release := make(chan struct{})
	var asked atomic.Int32
	silent := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		asked.Add(1)
		<-release
	}))
	t.Cleanup(silent.Close)
	t.Cleanup(func() { close(release) })
	told := &problems{}
	c := forkex.New(forkex.Options{URL: silent.URL, Run: "silent", OnProblem: told.add}) // gives up by itself
	if key := call(t, c, "msg-1"); key != "" {
		t.Errorf("the work was given the key %s, and nothing was granted", key)
	}
	if asked.Load() > 3 {
		t.Errorf("the claim was sent %d times, not at most 3", asked.Load())
	}
	if told.count() == 0 {
		t.Error("nobody was told of the problem")
	}
}

func TestOptions_WithoutAClientOfItsOwnNoConnectionIsKept(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c := forkex.New(forkex.Options{URL: l.URL, Run: "connections"})
	for range 4 {
		call(t, c, "")
	}
	closed(t, c)
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.connections < len(l.seen) {
		t.Errorf("%d requests came over %d connections: one was kept", len(l.seen), l.connections)
	}
}

type counting struct {
	http.RoundTripper
	sent atomic.Int32
}

func (c *counting) RoundTrip(r *http.Request) (*http.Response, error) {
	c.sent.Add(1)
	return c.RoundTripper.RoundTrip(r)
}

func TestOptions_TheGivenHTTPClientSendsEveryRequest(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	through := &counting{RoundTripper: &http.Transport{DisableKeepAlives: true}}
	c := forkex.New(forkex.Options{URL: l.URL, Run: "own-client", HTTP: &http.Client{Transport: through}})
	call(t, c, "msg-1")
	closed(t, c)
	if sent, seen := int(through.sent.Load()), len(l.all()); sent != seen || seen < 3 {
		t.Errorf("the given client sent %d of %d requests", sent, seen)
	}
}

type contextKey struct{}

func TestGO10_TheWorkGetsTheCallersContext(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, _ := newClient(l.URL, "context")
	ctx, cancel := context.WithCancel(context.WithValue(context.Background(), contextKey{}, "trace-7"))
	_, err := forkex.Do(ctx, c, "chat", chat, func(ctx context.Context, _ forkex.Operation) (reply, error) {
		if ctx.Value(contextKey{}) != "trace-7" {
			t.Error("the work's context lacks a value of the caller's")
		}
		if ctx.Err() != nil {
			t.Errorf("the work's context has ended before the caller's: %v", ctx.Err())
		}
		cancel()
		<-ctx.Done()
		return reply{}, ctx.Err()
	})
	if err != context.Canceled {
		t.Errorf("Do returned the error %v, not the one of the work", err)
	}
	closed(t, c)
	if settle := lastOf(t, l.settles()); settle.Outcome != "error" {
		t.Errorf("the cancelled call is settled as %s, not as error", settle.Outcome)
	}
}

func TestGO10_ACallThatWasSentIsSettledAlthoughItsContextIsCancelled(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, told := newClient(l.URL, "cancelled")
	ctx, cancel := context.WithCancel(context.Background())
	got, err := forkex.Do(ctx, c, "chat", chat, func(context.Context, forkex.Operation) (reply, error) {
		cancel()
		return reply{ID: "msg-1"}, nil // the answer came all the same
	})
	if got.ID != "msg-1" || err != nil {
		t.Errorf("Do returned %v and %v, not what the work returned", got, err)
	}
	closed(t, c)
	settles := l.settles()
	if len(settles) != 1 || settles[0].Outcome != "ok" || settles[0].response() != "msg-1" {
		t.Errorf("the call was settled %d times, not once as ok with its id", len(settles))
	}
	if told.count() != 0 {
		t.Errorf("%d problems told, and the ledger can be reached", told.count())
	}
}

func TestGO10_OnlyTheWorkDecidesWhatACancelledContextMeans(t *testing.T) {
	t.Parallel()
	for name, during := range map[string]bool{"cancelled before": false, "cancelled during the claim": true} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			l := newLedger(t)
			c, _ := newClient(l.URL, "cancelled-early")
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			if during {
				l.on("claim", func(request) move { cancel(); return answer })
			} else {
				cancel()
			}
			runs := 0
			got, err := forkex.Do(ctx, c, "chat", chat, func(ctx context.Context, op forkex.Operation) (reply, error) {
				runs++
				if op.Key == "" {
					t.Error("the work ran without a claim, and the ledger can be reached")
				}
				if ctx.Err() == nil {
					t.Error("the work was not told that its context is cancelled")
				}
				return reply{ID: "msg-1"}, nil
			})
			if got.ID != "msg-1" || err != nil || runs != 1 {
				t.Errorf("Do returned %v and %v after %d runs of the work", got, err, runs)
			}
			closed(t, c)
			if settle := lastOf(t, l.settles()); settle.Outcome != "ok" || settle.response() != "msg-1" {
				t.Errorf("the call is settled as %s with %s", settle.Outcome, settle.response())
			}
		})
	}
}
