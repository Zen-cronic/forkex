package forkex

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"slices"
)

// ask sends a claim, and another under its new name each time the ledger says that this process is a copy.
func (c *Client) ask(ctx context.Context, name, input string) (*operation, error) {
	spent, err := c.learnEpoch(ctx)
	if err != nil {
		return nil, fmt.Errorf("the first request is not answered: %w", err)
	}
	for left := mostSends - spent; left > 0; {
		nonce, err := newNonce()
		if err != nil {
			return nil, err
		}
		c.mu.Lock()
		// A close that was refused may have made the first epoch all the same. The ledger finds it by the nonce.
		if c.epoch == "" && c.close != nil {
			nonce = c.close.Nonce
		}
		asked := &claimRequest{common: common{Nonce: nonce, Last: c.last}, Epoch: orNull(c.epoch), Name: name, Input: input}
		c.mu.Unlock()
		op, sent, err := c.submit(ctx, asked, min(left, mostTries))
		if op != nil || err != nil {
			return op, err
		}
		left -= sent
	}
	return nil, fmt.Errorf("after %d requests the ledger still takes this process for another copy", mostSends)
}

// learnEpoch sends an earlier claim or close again that may have made the first epoch, for another would make a second.
// What such a claim is granted stays its own. With no error, the way is free for another claim.
func (c *Client) learnEpoch(ctx context.Context) (sent int, err error) {
	c.mu.Lock()
	known, closed := c.epoch != "", c.close != nil
	var first *claimRequest
	if !known {
		for first = range c.unanswered { // one at most
		}
	}
	c.mu.Unlock()
	switch {
	case known:
		return 0, nil
	case first != nil:
		_, sent, err = c.submit(ctx, first, mostTries)
	case closed:
		sent, err = c.present(ctx, mostTries)
	default:
		return 0, nil
	}
	// One that the service will never take must not hold back every later claim.
	var refused *refusal
	if errors.As(err, &refused) && refused.provesUncounted() {
		return sent, nil
	}
	return sent, err
}

// submit sends a claim until there is an answer, at most `tries` times, or until ctx ends when tries is 0. With no error
// it gives the granted operation, or nil when this process is a copy.
func (c *Client) submit(ctx context.Context, asked *claimRequest, tries int) (op *operation, sent int, err error) {
	a, sent, err := c.post(ctx, "claim", asked, tries)
	c.mu.Lock()
	defer c.mu.Unlock()
	if asked.answered { // to another Close meanwhile
		return nil, sent, nil
	}
	if err == nil {
		op, err = c.accept(a, asked)
	}
	var refused *refusal
	switch {
	// Never sent, or refused at once, it was not counted.
	case err == nil, asked.sent == 0, errors.As(err, &refused) && (asked.sent == 1 || refused.provesUncounted()):
		asked.answered = true
		delete(c.unanswered, asked)
	case c.unanswered[asked]:
	case len(c.unanswered) < mostUnanswered:
		c.unanswered[asked] = true
	default:
		c.dropped++
	}
	return op, sent, err
}

// accept takes in the answer to a claim, or says why it is none. The caller holds mu.
func (c *Client) accept(a answer, asked *claimRequest) (*operation, error) {
	from := ""
	if asked.Epoch != nil {
		from = *asked.Epoch
	}
	if fork := a.Forked; fork != nil {
		if from == "" || fork.Parent != from || fork.Epoch == from || !c.namesEpoch(fork.Epoch) || fork.At == nil || *fork.At < 0 || *fork.At > mostNumber {
			return nil, errors.New("the answer doesn't name a fork of this claim's epoch")
		}
		// Another claim beside this one may have learned it first.
		if c.epoch == from {
			c.move(fork.Epoch)
		}
		return nil, nil
	}
	op := &operation{epoch: a.Granted.Epoch, seq: a.Granted.Seq}
	if !c.namesEpoch(op.epoch) || op.seq < 1 || op.seq > mostNumber {
		return nil, errors.New("the answer grants nothing that the ledger can have granted")
	}
	// A proxy may have kept the answer to another claim.
	if from != "" && op.epoch != from || op.seq <= asked.Last || !c.take(op) {
		return nil, fmt.Errorf("the answer grants %s, which this claim can't have", op.key())
	}
	if c.epoch == "" {
		c.epoch = op.epoch
	}
	if c.epoch == op.epoch {
		c.last = max(c.last, op.seq)
	}
	c.close = nil
	// Noted before the work starts, so that no fork can have sent the call and not know that it holds it. The work of a
	// claim that was unanswered has run without it.
	if !c.unanswered[asked] {
		c.open[op.key()] = op
		c.overflow()
	}
	return op, nil
}

// take notes what is granted. It is false when another claim had it before. The caller holds mu.
func (c *Client) take(op *operation) bool {
	if c.granted[op.epoch] == nil {
		c.granted[op.epoch] = &numbers{}
	}
	return c.granted[op.epoch].add(op.seq)
}

// move goes on in the epoch that the ledger gave this process. The caller holds mu.
func (c *Client) move(epoch string) {
	if c.epoch != "" {
		c.came = &place{Epoch: c.epoch, Last: c.last}
	}
	c.epoch, c.last, c.close = epoch, 0, nil
	if c.granted[epoch] == nil {
		c.granted[epoch] = &numbers{}
	}
}

// numbers is a set of whole numbers, kept as runs in order. It stays small however many operations there are: only one
// that the ledger counted and this process wasn't told of leaves a gap.
type numbers []run

type run struct{ from, to int64 }

// add is false when the number was there.
func (n *numbers) add(number int64) bool {
	runs := *n
	at, _ := slices.BinarySearchFunc(runs, number, func(r run, number int64) int { return cmp.Compare(r.to, number) })
	if at < len(runs) && runs[at].from <= number {
		return false
	}
	joinsBefore, joinsAfter := at > 0 && runs[at-1].to == number-1, at < len(runs) && runs[at].from == number+1
	switch {
	case joinsBefore && joinsAfter:
		runs[at-1].to = runs[at].to
		*n = slices.Delete(runs, at, at+1)
	case joinsBefore:
		runs[at-1].to = number
	case joinsAfter:
		runs[at].from = number
	default:
		*n = slices.Insert(runs, at, run{number, number})
	}
	return true
}
