package forkex_test

import (
	"context"
	"crypto/rand"
	"testing"

	forkex "github.com/Zen-cronic/forkex/go"
)

func TestGO4_ARequestThatIsSentAgainKeepsItsNonce(t *testing.T) {
	t.Parallel()
	for _, path := range []string{"claim", "settle", "present"} {
		for name, first := range map[string]move{"it never arrived": lose, "its answer was lost": unheard} {
			t.Run(path+", "+name, func(t *testing.T) {
				t.Parallel()
				l := newLedger(t)
				l.on(path, func(r request) move {
					if r.N == 1 {
						return first
					}
					return answer
				})
				c, _ := newClient(l.URL, "again")
				if key := call(t, c, "msg-1"); key == "" {
					t.Error("the work ran without a claim, and only one answer was lost")
				}
				closed(t, c)
				var sent []request
				for _, r := range l.all() {
					if r.Path == path {
						sent = append(sent, r)
					}
				}
				if len(sent) != 2 {
					t.Fatalf("%d requests, not the first and one more", len(sent))
				}
				if sent[0].Nonce != sent[1].Nonce {
					t.Error("the request that was sent again has another nonce")
				}
				if epochs, granted, _ := l.books(epochOf("again", 1)); granted != 1 || epochs != 1 {
					t.Errorf("the ledger has %d operations in %d epochs, not one in one", granted, epochs)
				}
			})
		}
	}
}

func TestGO4_EveryOtherRequestHasANonceOfItsOwn(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, _ := newClient(l.URL, "nonces")
	allClaimed(t, callAll(t, c, "one", 40))
	closed(t, c)
	allClaimed(t, callAll(t, c, "two", 40))
	closed(t, c)
	known := map[string]bool{}
	for _, r := range l.all() { // nothing was lost, so nothing was sent again
		if known[r.Nonce] {
			t.Errorf("a %s has the nonce of an earlier request", r.Path)
		}
		known[r.Nonce] = true
	}
	if len(known) != 162 {
		t.Errorf("%d nonces, not 80 of claims, 80 of settlements and 2 of closes", len(known))
	}
}

type zeros struct{}

func (zeros) Read(p []byte) (int, error) { clear(p); return len(p), nil }

// Not parallel: it takes the process's own source of random bytes away while it runs.
func TestGO4_NoncesDoNotComeFromARandomSourceInTheProcess(t *testing.T) {
	real := rand.Reader
	rand.Reader = zeros{}
	defer func() { rand.Reader = real }()
	l := newLedger(t)
	known := map[string]bool{}
	for range 2 { // two processes in the same state
		c, _ := newClient(l.URL, "kernel")
		call(t, c, "msg-1")
		call(t, c, "msg-2")
		closed(t, c)
	}
	for _, r := range l.all() {
		if known[r.Nonce] {
			t.Fatalf("a %s has the nonce of another request: it was made of crypto/rand.Reader, not read from /dev/urandom", r.Path)
		}
		known[r.Nonce] = true
	}
}

func TestGO5_AClaimWithoutAnAnswerIsTriedThreeTimes(t *testing.T) {
	t.Parallel()
	for name, lost := range map[string]move{"it never arrives": lose, "its answer is lost": unheard} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			l := newLedger(t)
			l.on("claim", func(request) move { return lost })
			c, _ := newClient(l.URL, "three")
			if key := call(t, c, "msg-1"); key != "" {
				t.Errorf("the work was given the key %s, and no answer arrived", key)
			}
			claims := l.claims()
			if len(claims) != 3 {
				t.Fatalf("the claim was sent %d times, not 3", len(claims))
			}
			if claims[0].Nonce != claims[1].Nonce || claims[1].Nonce != claims[2].Nonce {
				t.Error("one claim has several nonces")
			}
		})
	}
}

func TestGO5_TheThirdTryCounts(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	l.onEach(func(r request) move {
		if r.N <= 2 {
			return lose
		}
		return answer
	})
	c, _ := newClient(l.URL, "third")
	if key := call(t, c, "msg-1"); key == "" {
		t.Error("the work ran without a claim, and the third try was answered")
	}
	closed(t, c)
	if present := lastOf(t, l.presents()); present.Missed != 0 {
		t.Errorf("the close tells of %d missed operations, and none was", present.Missed)
	}
}

func TestGO5_ALostAnswerOnBothSidesOfAForkStillEndsInAClaim(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, _ := newClient(l.URL, "both-sides")
	call(t, c, "msg-1")
	l.becomeCopy()
	// Two are lost, the third says that this is a copy, two are lost again, and the sixth is granted.
	l.on("claim", func(r request) move {
		if (r.N-1)%3 != 0 { // the claim before was the first
			return lose
		}
		return answer
	})
	if key := call(t, c, "msg-2"); key == "" {
		t.Error("the work ran without a claim, and each request was answered at its third try")
	}
	if sent := len(l.claims()) - 1; sent != 6 {
		t.Errorf("the claim took %d requests, not 6", sent)
	}
}

func TestGO5_OneClaimSendsAtMostEightRequests(t *testing.T) {
	t.Parallel()
	for name, lossy := range map[string]bool{"each answer names another epoch": false, "and most answers are lost": true} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			l := newLedger(t)
			c, told := newClient(l.URL, "restless")
			call(t, c, "msg-1")
			l.mu.Lock()
			l.restless = true
			l.mu.Unlock()
			if lossy {
				l.on("claim", func(r request) move {
					if (r.N-1)%3 != 0 {
						return lose
					}
					return answer
				})
			}
			runs := 0
			_, err := forkex.Do(context.Background(), c, "chat", chat, func(_ context.Context, op forkex.Operation) (reply, error) {
				runs++
				if op.Key != "" {
					t.Errorf("the work was given the key %s, and nothing was granted", op.Key)
				}
				return reply{ID: "msg-2"}, nil
			})
			if err != nil || runs != 1 {
				t.Errorf("Do returned %v after %d runs of the work", err, runs)
			}
			if sent := len(l.claims()) - 1; sent > 8 || sent < 2 {
				t.Errorf("one claim sent %d requests, not 2 to 8", sent)
			}
			if told.count() == 0 {
				t.Error("nobody was told of the problem")
			}
			l.mu.Lock()
			l.restless, l.script = false, nil
			l.mu.Unlock()
			if key := call(t, c, "msg-3"); key == "" {
				t.Error("the next operation has no claim, and the ledger has settled down")
			}
			if claim := lastOf(t, l.claims()); claim.Missed != 1 {
				t.Errorf("the next claim tells of %d missed operations, not 1", claim.Missed)
			}
		})
	}
}
