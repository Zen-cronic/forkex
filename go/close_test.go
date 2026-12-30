package forkex_test

import (
	"context"
	"slices"
	"sync"
	"testing"
	"time"

	forkex "github.com/Zen-cronic/forkex/go"
)

func TestGO7_CloseWaitsForTheOperationsUnderWay(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, _ := newClient(l.URL, "waits")
	first, second := open(t, c), open(t, c)
	done := make(chan error, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), patience)
		defer cancel()
		done <- c.Close(ctx)
	}()
	early := func(when string) {
		t.Helper()
		time.Sleep(100 * time.Millisecond) // a close that doesn't wait has the time to show it
		if len(l.presents()) != 0 || len(done) != 0 {
			t.Errorf("the machine said it is done %s", when)
		}
	}
	early("with two operations under way")
	first("msg-1")
	early("with one operation under way")
	second("msg-2")
	if err := <-done; err != nil {
		t.Fatalf("Close returned %v", err)
	}
	var order []string
	for _, r := range l.all() {
		order = append(order, r.Path)
	}
	if want := []string{"claim", "claim", "settle", "settle", "present"}; !slices.Equal(order, want) {
		t.Errorf("the ledger heard %v, not %v", order, want)
	}
}

func TestGO7_CloseGivesUpOnAnOperationThatNeverEnds(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, _ := newClient(l.URL, "stuck")
	finish := open(t, c)
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if c.Close(ctx) == nil {
		t.Error("Close returned nil with an operation under way")
	}
	finish("msg-1")
	closed(t, c)
}

func TestGO7_CloseSendsAgainWhatTheLedgerDidNotAcknowledge(t *testing.T) {
	t.Parallel()
	for name, wrong := range map[string]move{
		"it never arrived":    lose,
		"its answer was lost": unheard,
		"a proxy answered":    say(200, "<html>Please sign in</html>"),
		"an empty object":     say(200, "{}"),
		"a failure":           say(500, `{"error":"forkex failed; its log says why"}`),
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			l := newLedger(t)
			l.on("settle", func(request) move { return wrong })
			c, told := newClient(l.URL, "unacknowledged")
			call(t, c, "msg-1")
			_, _ = forkex.Do(context.Background(), c, "chat", chat, func(context.Context, forkex.Operation) (reply, error) { return reply{}, errProvider })
			l.onEach(nil)
			call(t, c, "msg-3")
			closed(t, c)
			nonces, results := map[string]map[string]bool{}, map[string]string{}
			for _, settle := range l.settles() {
				if nonces[settle.operation()] == nil {
					nonces[settle.operation()] = map[string]bool{}
				}
				nonces[settle.operation()][settle.Nonce] = true
				results[settle.operation()] = settle.Outcome + " " + settle.response()
			}
			for operation, want := range map[string]string{epochOf("unacknowledged", 1) + "#1": "ok msg-1", epochOf("unacknowledged", 1) + "#2": "error null", epochOf("unacknowledged", 1) + "#3": "ok msg-3"} {
				if results[operation] != want || len(nonces[operation]) != 1 {
					t.Errorf("%s was settled last as %q with %d nonces, not as %q with one", operation, results[operation], len(nonces[operation]), want)
				}
			}
			if _, _, settled := l.books(epochOf("unacknowledged", 1)); settled != 3 {
				t.Errorf("the ledger knows what came of %d operations, not of 3", settled)
			}
			all := l.all()
			if all[len(all)-1].Path != "present" {
				t.Errorf("the last word is a %s, not that the machine is done", all[len(all)-1].Path)
			}
			if told.count() == 0 {
				t.Error("nobody was told of the problem")
			}
		})
	}
}

func TestGO7_WhatWasAcknowledgedIsNotSentAgain(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, _ := newClient(l.URL, "acknowledged")
	call(t, c, "msg-1")
	closed(t, c)
	closed(t, c)
	if sent := len(l.settles()); sent != 1 {
		t.Errorf("one operation was settled %d times", sent)
	}
}

func TestGO7_CloseSaysItAgainUntilTheLedgerConfirms(t *testing.T) {
	t.Parallel()
	for name, wrong := range map[string]move{
		"no answer":        lose,
		"an empty object":  say(200, "{}"),
		"an empty epoch":   say(200, `{"epoch":""}`),
		"a proxy answered": say(200, "<html>Please sign in</html>"),
		"a failure":        say(500, `{"error":"forkex failed; its log says why"}`),
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			l := newLedger(t)
			l.on("present", func(r request) move {
				if r.N <= 5 {
					return wrong
				}
				return answer
			})
			c, _ := newClient(l.URL, "confirms")
			call(t, c, "msg-1")
			closed(t, c)
			if sent := len(l.presents()); sent != 6 {
				t.Errorf("Close returned after %d requests, not after the first that was confirmed, the 6th", sent)
			}
		})
	}
}

func TestGO7_CloseFailsWhenItsTimeEndsFirst(t *testing.T) {
	t.Parallel()
	for name, wrong := range map[string]move{"no answer": lose, "an answer that is not the ledger's": say(200, "{}")} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			l := newLedger(t)
			l.on("present", func(request) move { return wrong })
			c, _ := newClient(l.URL, "in-vain")
			call(t, c, "msg-1")
			ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
			defer cancel()
			if c.Close(ctx) == nil {
				t.Error("Close returned nil, and the ledger confirmed nothing")
			}
			l.onEach(nil)
			closed(t, c) // it can be tried again
		})
	}
}

func TestGO7_CloseEndsWithItsContextWhileTheLedgerIsSilent(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	l.on("present", func(request) move {
		cancel()
		<-release
		return answer
	})
	// This client would wait for an hour.
	c := forkex.New(forkex.Options{URL: l.URL, Run: "silent-close", HTTP: patientFor(time.Hour)})
	call(t, c, "msg-1")
	done := make(chan struct{})
	go func() {
		defer close(done)
		if c.Close(ctx) == nil {
			t.Error("Close returned nil, and the ledger confirmed nothing")
		}
	}()
	await(t, done, "Close to end with its context")
}

func TestGO7_WithoutADeadlineCloseTriesForThirtySeconds(t *testing.T) {
	if testing.Short() {
		t.Skip("takes 30 seconds")
	}
	t.Parallel()
	l := newLedger(t)
	l.on("present", func(request) move { return lose })
	c, _ := newClient(l.URL, "thirty")
	call(t, c, "msg-1")
	start := time.Now()
	if c.Close(context.Background()) == nil {
		t.Error("Close returned nil, and the ledger confirmed nothing")
	}
	if took := time.Since(start); took < 29*time.Second {
		t.Errorf("Close gave up after %v, not after 30 s", took.Round(time.Second))
	}
	if sent := len(l.presents()); sent <= 8 {
		t.Errorf("Close asked %d times, and a pause is at most 1 s", sent)
	}
}

func TestGO7_AnOperationAfterCloseOpensTheMachineAgain(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, _ := newClient(l.URL, "reopened")
	keys := []string{call(t, c, "msg-1")}
	closed(t, c)
	keys = append(keys, call(t, c, "msg-2"))
	allClaimed(t, keys)
	if claim := lastOf(t, l.claims()); claim.epoch() != epochOf("reopened", 1) || claim.Last != 1 {
		t.Errorf("the claim after the close is at %s and %d, not at the first epoch and 1", claim.epoch(), claim.Last)
	}
	closed(t, c)
	presents := l.presents()
	if len(presents) != 2 || presents[1].Last != 2 {
		t.Errorf("%d closes, the last at %d, not two and at 2", len(presents), presents[len(presents)-1].Last)
	}
}

func TestGO7_AClientThatDidNothingCanBeClosed(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, _ := newClient(l.URL, "idle")
	closed(t, c)
	if present := lastOf(t, l.presents()); present.Epoch != nil || present.Last != 0 || present.Came != nil {
		t.Errorf("the close is %s", present.Raw)
	}
}

func TestGO7_AnOperationAfterAnIdleCloseStaysInItsEpoch(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, _ := newClient(l.URL, "idle-first")
	closed(t, c)
	allClaimed(t, []string{call(t, c, "msg-1")})
	closed(t, c)
	if claim := lastOf(t, l.claims()); claim.epoch() != epochOf("idle-first", 1) {
		t.Errorf("the claim is made in %s, not in the epoch that the close was answered with", claim.epoch())
	}
	if present := lastOf(t, l.presents()); present.Came != nil {
		t.Errorf("the close says that this machine is a copy of %v, and it is none", present.Came)
	}
}

func TestGO7_AnIdleCloseAndAFirstOperationBeginOneEpoch(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, _ := newClient(l.URL, "both-first")
	arrived, release := make(chan struct{}), make(chan struct{})
	l.on("present", func(r request) move {
		if r.N == 1 {
			close(arrived)
			<-release
		}
		return answer
	})
	var both sync.WaitGroup
	both.Add(2)
	go func() {
		defer both.Done()
		ctx, cancel := context.WithTimeout(context.Background(), patience)
		defer cancel()
		if err := c.Close(ctx); err != nil {
			t.Errorf("Close returned %v", err)
		}
	}()
	await(t, arrived, "the close to be sent")
	go func() { defer both.Done(); allClaimed(t, []string{call(t, c, "msg-1")}) }()
	time.Sleep(100 * time.Millisecond) // a claim that doesn't wait for the epoch's name has the time to arrive
	close(release)
	both.Wait()
	closed(t, c)
	if epochs, _, _ := l.books(epochOf("both-first", 1)); epochs != 1 {
		t.Errorf("one process began %d epochs, not one", epochs)
	}
}

func TestGO7_OperationsAndClosesMayMeet(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, _ := newClient(l.URL, "meet")
	for range 10 {
		var all sync.WaitGroup
		all.Add(2)
		go func() { defer all.Done(); allClaimed(t, callAll(t, c, "msg", 5)) }()
		go func() {
			defer all.Done()
			ctx, cancel := context.WithTimeout(context.Background(), patience)
			defer cancel()
			if err := c.Close(ctx); err != nil {
				t.Errorf("Close returned %v", err)
			}
		}()
		all.Wait()
	}
	closed(t, c)
	if epochs, _, _ := l.books(epochOf("meet", 1)); epochs != 1 {
		t.Errorf("one process began %d epochs, not one: its first claim and its close must agree on it", epochs)
	}
	if present := lastOf(t, l.presents()); present.Last != 50 || len(present.Open) != 0 {
		t.Errorf("the last close is at %d with %d open operations, not at 50 with none", present.Last, len(present.Open))
	}
}
