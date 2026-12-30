package forkex_test

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	forkex "github.com/Zen-cronic/forkex/go"
)

func TestGO6_ManyFirstOperationsShareOneEpoch(t *testing.T) {
	t.Parallel()
	const many = 60
	l := newLedger(t)
	arrived, release := make(chan struct{}), make(chan struct{})
	l.on("claim", func(r request) move {
		if r.N == 1 {
			close(arrived)
			<-release // the others have all the time to ask as well
		}
		return answer
	})
	c, _ := newClient(l.URL, "together")
	keys := make([]string, many)
	var started, all sync.WaitGroup
	for i := range many {
		started.Add(1)
		all.Add(1)
		go func() {
			defer all.Done()
			started.Done()
			keys[i] = call(t, c, fmt.Sprintf("msg-%d", i))
		}()
	}
	started.Wait()
	await(t, arrived, "the first claim")
	beside := len(l.claims()) - 1
	close(release)
	all.Wait()
	if beside != 0 {
		t.Errorf("%d claims were sent beside the first, before its epoch had a name", beside)
	}
	allClaimed(t, keys)
	closed(t, c)
	claims := l.claims()
	if len(claims) != many {
		t.Errorf("%d claims for %d operations", len(claims), many)
	}
	for i, claim := range claims {
		if want := map[bool]string{true: "null", false: "epoch-1"}[i == 0]; claim.epoch() != want {
			t.Errorf("claim %d is made in %s, not in %s", i+1, claim.epoch(), want)
		}
	}
	present := lastOf(t, l.presents())
	if present.Last != many || len(present.Open) != 0 {
		t.Errorf("the close is at %d with %d open operations, not at %d with none", present.Last, len(present.Open), many)
	}
}

func TestGO6_TheOthersGoOnWhenTheFirstClaimFails(t *testing.T) {
	t.Parallel()
	const many = 12
	l := newLedger(t)
	l.on("claim", func(r request) move {
		if r.N <= 3 {
			return lose
		}
		return answer
	})
	c, _ := newClient(l.URL, "first-fails")
	missed := 0
	for _, key := range callAll(t, c, "msg", many) {
		if key == "" {
			missed++
		}
	}
	if missed < 1 {
		t.Error("each operation has a claim, and the first one's three requests were lost")
	}
	closed(t, c)
	epochs, _, _ := l.books("epoch-1")
	if present := lastOf(t, l.presents()); present.Missed != missed || epochs != 1 {
		t.Errorf("the close tells of %d missed operations in %d epochs, not of %d in one", present.Missed, epochs, missed)
	}
	if settled := len(l.settles()); settled != many-missed {
		t.Errorf("%d settlements for %d claimed operations", settled, many-missed)
	}
}

func TestGO6_ManyOperationsWithoutALedgerAreAllMissed(t *testing.T) {
	t.Parallel()
	const many = 10
	l := newLedger(t)
	l.on("claim", func(request) move { return lose })
	c, _ := newClient(l.URL, "all-missed")
	for _, key := range callAll(t, c, "msg", many) {
		if key != "" {
			t.Errorf("work was given the key %s, and nothing was granted", key)
		}
	}
	l.onEach(nil)
	closed(t, c)
	if present := lastOf(t, l.presents()); present.Missed != many || present.Epoch != nil {
		t.Errorf("the close tells of %d missed operations in the epoch %s, not of %d in none", present.Missed, present.epoch(), many)
	}
}

func TestGO6_ManyOperationsLoseTheLedgerTogether(t *testing.T) {
	t.Parallel()
	const many = 20
	l := newLedger(t)
	c, _ := newClient(l.URL, "lost-together")
	call(t, c, "msg-before")
	l.on("claim", func(request) move { return lose })
	for _, key := range callAll(t, c, "msg", many) {
		if key != "" {
			t.Errorf("work was given the key %s, and nothing was granted", key)
		}
	}
	l.onEach(nil)
	closed(t, c)
	if present := lastOf(t, l.presents()); present.Missed != many {
		t.Errorf("the close tells of %d missed operations, not %d", present.Missed, many)
	}
}

// direct hands requests to the stand-in without a network between, so that the client's goroutines meet as often as they can.
type direct struct{ *ledger }

func (d direct) RoundTrip(r *http.Request) (*http.Response, error) {
	recorder := httptest.NewRecorder()
	d.serve(recorder, r)
	return recorder.Result(), nil
}

func TestGO6_TheRaceDetectorStaysQuietInACrowd(t *testing.T) {
	t.Parallel()
	const routines, each = 32, 25
	l := newLedger(t)
	told := &problems{}
	c := forkex.New(forkex.Options{URL: l.URL, Run: "crowd", OnProblem: told.add, HTTP: &http.Client{Transport: direct{l}}})
	l.onEach(func(r request) move {
		if r.Path != "present" && r.N%50 == 0 {
			return say(500, "{}") // now and then one is not answered
		}
		return answer
	})
	var all sync.WaitGroup
	for i := range routines {
		all.Add(1)
		go func() {
			defer all.Done()
			for j := range each {
				call(t, c, fmt.Sprintf("msg-%d-%d", i, j))
				if i == 0 && j == each/2 {
					l.becomeCopy()
				}
			}
		}()
	}
	all.Wait()
	closed(t, c)
	epochs, first, settledFirst := l.books("epoch-1")
	_, second, settledSecond := l.books("epoch-2")
	present := lastOf(t, l.presents())
	if epochs != 2 || first+second+present.Missed != routines*each {
		t.Errorf("%d operations in %d epochs and %d missed, not %d in two", first+second, epochs, present.Missed, routines*each)
	}
	if settledFirst != first || settledSecond != second || len(present.Open) != 0 {
		t.Errorf("%d of %d operations are settled, and %d are told as open", settledFirst+settledSecond, first+second, len(present.Open))
	}
}

func TestGO6_OperationsRunBesideEachOther(t *testing.T) {
	t.Parallel()
	const many = 20
	l := newLedger(t)
	c, _ := newClient(l.URL, "beside")
	var inside, all sync.WaitGroup
	inside.Add(many)
	everyone := make(chan struct{})
	go func() { inside.Wait(); close(everyone) }()
	for i := range many {
		all.Add(1)
		go func() {
			defer all.Done()
			_, err := forkex.Do(context.Background(), c, "chat", chat, func(context.Context, forkex.Operation) (reply, error) {
				inside.Done()
				await(t, everyone, "the other operations")
				if i%2 == 1 {
					return reply{}, errProvider
				}
				return reply{ID: fmt.Sprintf("msg-%d", i)}, nil
			})
			if (err == errProvider) != (i%2 == 1) {
				t.Errorf("operation %d returned %v", i, err)
			}
		}()
	}
	all.Wait()
	closed(t, c)
	outcomes := map[string]int{}
	for _, settle := range l.settles() {
		outcomes[settle.Outcome]++
	}
	if outcomes["ok"] != many/2 || outcomes["error"] != many/2 {
		t.Errorf("the settlements are %v, not half and half of %d", outcomes, many)
	}
}
