package forkex_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	forkex "github.com/Zen-cronic/forkex/go"
)

// The close arrived and began the epoch, and nobody heard it. A claim that began another would look like a restart.
func TestAnIdleCloseWhoseAnswerIsLostBeginsTheOnlyEpoch(t *testing.T) {
	t.Parallel()
	s := newService(t)
	s.declare("unheard-close", alone("source"))
	ctx, cancel := context.WithTimeout(context.Background(), patience)
	defer cancel()
	var dropped atomic.Bool
	between := relay(t, s.Agent, func(path string) bool {
		if path != "present" || dropped.Swap(true) {
			return false
		}
		cancel()
		return true
	})
	c, _ := newClient(between, "unheard-close")
	if c.Close(ctx) == nil {
		t.Error("Close returned nil, and nobody confirmed it")
	}
	call(t, c, "msg-1")
	closed(t, c)
	if r := s.verified("unheard-close", "msg-1"); len(r.Epochs) != 1 {
		t.Errorf("one process began %d epochs, not one", len(r.Epochs))
	}
}

func TestACrowdDoesNotQueueForALedgerThatIsAway(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	l.on("claim", func(request) move { return lose })
	c, _ := newClient(l.URL, "queue")
	const many = 40
	callAll(t, c, "msg", many)
	if sent := len(l.claims()); sent > 3*many/2 {
		t.Errorf("%d operations sent %d claims to a ledger that is away", many, sent)
	}
	l.onEach(nil)
	closed(t, c)
	if present := lastOf(t, l.presents()); present.Missed != many {
		t.Errorf("the close tells of %d missed operations, not %d", present.Missed, many)
	}
}

func TestARefusedSettlementIsNamedByTheClose(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	l.on("settle", func(request) move { return say(400, `{"error":"response must be text of 1 to 512 characters"}`) })
	c, told := newClient(l.URL, "refused")
	call(t, c, "msg-1")
	ctx, cancel := context.WithTimeout(context.Background(), patience)
	defer cancel()
	if err := c.Close(ctx); err == nil || ctx.Err() != nil || !strings.Contains(err.Error(), "1 operation") {
		t.Errorf("Close returned %v, not at once that one operation is not settled", err)
	}
	if sent := len(l.settles()); sent != 2 {
		t.Errorf("the settlement was sent %d times, not once by Do and once by Close", sent)
	}
	if present := lastOf(t, l.presents()); len(present.Open) != 1 {
		t.Errorf("the close tells of %v open operations, not of the refused one", present.Open)
	}
	if told.count() != 2 {
		t.Errorf("%d problems told, not one for each refusal", told.count())
	}
}

func TestPanic_GoesOnThroughAHandlerThatPanics(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	l.on("settle", func(request) move { return say(500, "{}") })
	c := forkex.New(forkex.Options{URL: l.URL, Run: "two-panics", OnProblem: func(error) { panic("a careless handler") }, HTTP: patient()})
	thrown := errors.New("index out of range")
	defer func() {
		if caught := recover(); caught != thrown {
			t.Errorf("the panic arrived as %v, not as the one of the work", caught)
		}
	}()
	_, _ = forkex.Do(context.Background(), c, "chat", chat, func(context.Context, forkex.Operation) (reply, error) { panic(thrown) })
}

func TestWorkThatEndsItsGoroutineIsSettledAsAnError(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, _ := newClient(l.URL, "goexit")
	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = forkex.Do(context.Background(), c, "chat", chat, func(context.Context, forkex.Operation) (reply, error) {
			runtime.Goexit()
			return reply{}, nil
		})
	}()
	await(t, done, "the goroutine to end")
	closed(t, c)
	if settle := lastOf(t, l.settles()); settle.Outcome != "error" {
		t.Errorf("the operation is settled as %s, not as error", settle.Outcome)
	}
}

// What the Node client hashes for the same value: SHA-256 of JSON.stringify.
func TestTheInputIsHashedAsInNode(t *testing.T) {
	t.Parallel()
	const text = `{"prompt":"Is a < b && b > c?"}`
	sum := sha256.Sum256([]byte(text))
	for name, input := range map[string]any{"a value": map[string]string{"prompt": "Is a < b && b > c?"}, "its JSON": json.RawMessage(text)} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			l := newLedger(t)
			c, _ := newClient(l.URL, "hash")
			_, _ = forkex.Do(context.Background(), c, "chat", forkex.Describe[reply]{Input: input}, func(context.Context, forkex.Operation) (reply, error) { return reply{}, nil })
			if got := lastOf(t, l.claims()).Input; got != hex.EncodeToString(sum[:]) {
				t.Errorf("the hash is %s", got)
			}
		})
	}
}

func TestOptions_AClientThatKeepsConnectionsKeepsNoneHere(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	transport := &http.Transport{}
	defer transport.CloseIdleConnections()
	c := forkex.New(forkex.Options{URL: l.URL, Run: "keeps", HTTP: &http.Client{Transport: transport, Timeout: time.Minute}})
	for range 3 {
		call(t, c, "msg")
	}
	closed(t, c)
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.connections != len(l.seen) {
		t.Errorf("%d requests came over %d connections", len(l.seen), l.connections)
	}
}
