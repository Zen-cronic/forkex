// Package forkex counts the model calls of an agent whose machine may be forked or rolled back.
//
// Each call is claimed at a ledger outside the machine before it is made, and settled there after it. A fork copies the
// whole memory, this client included, so the copy learns from the ledger that it is one, and goes on under a name of
// its own.
//
// The agent comes first: when the ledger can't be reached the work still runs, and the run is left unverified.
package forkex

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	mostSends  = 8 // requests one claim may send, however often it is told that it is a copy
	mostTries  = 3 // of a request that gets no answer, while the agent waits
	mostFirsts = 2 // first claims of others that an operation waits for
	closeLimit = 30 * time.Second
)

// Options say where the ledger is and which run this machine works for.
type Options struct {
	// URL is the address of the Forkex service, such as http://10.64.255.201:4318.
	URL string
	// Run is the name of the run, the same on every machine that works for it.
	Run string
	// OnProblem is told what went wrong between this client and the ledger. None of it reaches the work. It may be nil,
	// and it may be called by several goroutines at once. A panic in it is dropped.
	OnProblem func(error)
	// HTTP sends the requests. It may be nil: then each request has 1 second. Give one of your own a Timeout, because
	// the work waits for the claim. No connection is kept with either.
	HTTP *http.Client
}

// Client is the connection of one machine to the ledger, for one run. Share it between goroutines: the ledger takes a
// second one for a process that was restarted. Make it with [New].
type Client struct {
	url, run  string
	onProblem func(error)
	http      *http.Client

	// mu guards what follows. It is never held during a request or while code of the caller runs.
	mu    sync.Mutex
	epoch string // where the ledger counts this machine's operations. "" until it has named it
	last  int64  // the latest operation this memory knows of in epoch
	came  *place // where this memory was when it last learned that it is in a copy
	first *first // the claim under way that will name the epoch
	// Claimed operations whose settlement the ledger hasn't acknowledged, by key. A fork inherits them.
	open    map[string]*operation
	running int // calls of Do under way
	missed  int // operations that ran without a claim. It only grows, so that no report of it can be lost to another
	// Whether a request that says this machine is done is on its way. No operation begins until that has ended.
	closing bool
	// Names the close under way, so that the ledger knows it when it arrives twice. An operation makes the next close another one.
	closeNonce string
	// The nonce of a close that nobody answered. If it arrived, it has begun an epoch, and a claim with it finds the same one.
	begunBy string
	changed chan struct{} // closed, and made anew, when running or closing changes
}

// first is a claim that others wait for.
type first struct {
	done chan struct{}
	err  error // set before done is closed
}

// operation is one that the ledger granted. How it ended is set once, before its first settlement.
type operation struct {
	epoch                    string
	seq                      int64
	outcome, response, nonce string
}

func (o *operation) key() string { return fmt.Sprintf("%s#%d", o.epoch, o.seq) }

// New makes the client. It sends nothing yet.
func New(options Options) *Client {
	c := &Client{
		url:       strings.TrimSuffix(options.URL, "/"),
		run:       options.Run,
		onProblem: options.OnProblem,
		http:      options.HTTP,
		open:      map[string]*operation{},
		changed:   make(chan struct{}),
	}
	if c.http == nil {
		c.http = &http.Client{Timeout: time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
	}
	return c
}

// Operation is what the work learns about its claim.
type Operation struct {
	// Key names the operation in the ledger. It is "" when the work runs without a claim.
	Key string
}

// Describe says what the ledger may know about an operation that gives a T.
type Describe[T any] struct {
	// Input is what is asked. Only the SHA-256 of its JSON leaves the machine. A request that is already JSON can be
	// given as a [json.RawMessage].
	Input any
	// ResponseID finds the provider's own id for its answer, such as a message id. It may be nil, but a call that was
	// under way when the machine was forked can only be verified by its id.
	ResponseID func(T) string
}

// Do runs work as one counted operation: claimed before it starts and settled when it ends, also when it panics. It
// returns exactly what work returned.
//
// The work must send one request to the provider: turn off the retries of the SDK it calls, and retry around Do
// instead. When the ledger can't be reached the work still runs, once, with an empty Key.
//
// ctx is for the work alone. When it is cancelled the operation is still claimed and settled, and the work decides what
// that means.
func Do[T any](ctx context.Context, c *Client, name string, d Describe[T], work func(context.Context, Operation) (T, error)) (result T, err error) {
	input := c.hash(d.Input)
	c.begin()
	defer c.end()
	own := context.WithoutCancel(ctx)
	op := c.claim(own, name, input)
	if op == nil {
		return work(ctx, Operation{})
	}
	// It stays an error when the work never returns, because it panicked or ended its goroutine.
	outcome, response := "error", ""
	defer func() { c.finish(own, op, outcome, response) }()
	result, err = work(ctx, Operation{Key: op.key()})
	if err == nil {
		outcome = "ok"
		if d.ResponseID != nil {
			c.try("the answer's id can't be read", func() error { response = d.ResponseID(result); return nil })
		}
	}
	return result, err
}

// Close says that this machine is done, once the operations under way have ended. A run is verified only when every
// machine in it has said so, also one that did nothing since it was forked.
//
// It first sends again what the ledger didn't acknowledge, and then asks until the ledger confirms or ctx ends, or for
// 30 seconds when ctx has no deadline. It returns nil only when the ledger confirmed the close and knows how each
// claimed operation ended. After an error it can be called again.
//
// Call it when the work is over, and not from within the work. An operation after it opens the machine again, and then
// it takes another Close.
func (c *Client) Close(ctx context.Context) error {
	if _, has := ctx.Deadline(); !has {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, closeLimit)
		defer cancel()
	}
	resent := map[*operation]bool{} // once each, because one that was refused is refused for ever
	var last error
	for try := 1; ; {
		// Looked for each time: an operation may have come and gone in a pause.
		unsent, err := c.quiet(ctx, resent)
		if err != nil {
			return errors.Join(err, last)
		}
		if unsent != nil {
			resent[unsent] = true
			c.settle(ctx, unsent, 0)
			continue
		}
		open, err := c.present(ctx)
		switch {
		case err == nil && open > 0:
			return fmt.Errorf("forkex: the machine is closed, but the ledger did not acknowledge how %d operation(s) ended", open)
		case err == nil:
			return nil
		case try == 1:
			c.problem(err)
		}
		last = err
		pause(ctx, try)
		try++
	}
}

// quiet waits until no operation is under way. Then it gives one that is still to be settled and not in resent, or,
// when there is none, holds back new operations until present has ended.
func (c *Client) quiet(ctx context.Context, resent map[*operation]bool) (*operation, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for ctx.Err() == nil {
		if c.closing || c.running > 0 {
			c.wait(ctx)
			continue
		}
		for _, op := range c.open {
			if !resent[op] {
				return op, nil
			}
		}
		c.closing = true
		return nil, nil
	}
	return nil, fmt.Errorf("forkex: this machine was not closed, with %d operation(s) under way: %w", c.running, ctx.Err())
}

// present says once that this machine is done, and gives the number of operations that the ledger doesn't know the end of.
func (c *Client) present(ctx context.Context) (open int, err error) {
	defer func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		c.closing = false
		c.wake()
	}()
	c.mu.Lock()
	if c.closeNonce == "" {
		c.closeNonce, err = newNonce()
	}
	request := &presentRequest{common: common{Nonce: c.closeNonce, Last: c.last}, Epoch: orNull(c.epoch), Came: c.came}
	c.mu.Unlock()
	if err != nil {
		return 0, fmt.Errorf("forkex: close: %w", err)
	}
	a, err := c.send(ctx, "present", request)
	if err == nil && a.Epoch == "" {
		err = errors.New("the answer doesn't say which epoch is closed")
	}
	if err != nil {
		return 0, fmt.Errorf("forkex: close: %w", err)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.epoch != a.Epoch {
		c.move(a.Epoch)
	}
	c.closeNonce = ""
	return len(c.open), nil
}

// begin counts an operation as under way, once no close is.
func (c *Client) begin() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for c.closing {
		c.wait(context.Background())
	}
	c.running++
	if c.epoch == "" && c.closeNonce != "" {
		c.begunBy = c.closeNonce
	}
	c.closeNonce = ""
}

func (c *Client) end() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.running--
	c.wake()
}

// wait gives up mu until something changed or ctx ended.
func (c *Client) wait(ctx context.Context) {
	changed := c.changed
	c.mu.Unlock()
	defer c.mu.Lock()
	select {
	case <-changed:
	case <-ctx.Done():
	}
}

func (c *Client) wake() {
	close(c.changed)
	c.changed = make(chan struct{})
}

// claim is nil when nothing was granted. The work then runs all the same, and every later request tells of it.
func (c *Client) claim(ctx context.Context, name, input string) *operation {
	lead, err := c.awaitEpoch()
	var op *operation
	if err == nil {
		op, err = c.ask(ctx, name, input)
	}
	c.mu.Lock()
	if op == nil {
		c.missed++
	}
	if lead != nil {
		c.first, lead.err = nil, err
		close(lead.done)
	}
	c.mu.Unlock()
	if err != nil {
		c.problem(fmt.Errorf("forkex: %q runs without a claim: %w", name, err))
	}
	return op
}

// awaitEpoch waits while another operation makes the first claim, for a second one beside it would begin a second epoch.
// When no other does, this one must, and lead is what the others wait for. After two that failed it gives up, so that
// a crowd doesn't queue for a ledger that is away.
func (c *Client) awaitEpoch() (lead *first, err error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for range mostFirsts {
		if c.epoch != "" {
			return nil, nil
		}
		if c.first == nil {
			c.first = &first{done: make(chan struct{})}
			return c.first, nil
		}
		other := c.first
		c.mu.Unlock()
		<-other.done
		c.mu.Lock()
		err = other.err
	}
	if c.epoch != "" {
		return nil, nil
	}
	return nil, fmt.Errorf("others asked in vain: %w", err)
}

// ask sends a claim, and once more under its new name each time the ledger says that this process is a copy.
func (c *Client) ask(ctx context.Context, name, input string) (*operation, error) {
	for left := mostSends; left > 0; {
		nonce, err := newNonce()
		if err != nil {
			return nil, err
		}
		c.mu.Lock()
		if c.epoch == "" && c.begunBy != "" {
			nonce, c.begunBy = c.begunBy, ""
		}
		from := c.epoch
		request := &claimRequest{common: common{Nonce: nonce, Last: c.last}, Epoch: orNull(from), Name: name, Input: input}
		c.mu.Unlock()
		a, err := c.post(ctx, "claim", request, min(left, mostTries))
		if err != nil {
			return nil, err
		}
		left -= request.sent
		if op := c.granted(a, from); op != nil {
			return op, nil
		}
		if a.Forked.Epoch == "" {
			return nil, errors.New("the answer doesn't say what is granted")
		}
	}
	return nil, fmt.Errorf("after %d requests the ledger still takes this process for another copy", mostSends)
}

// granted takes in the answer to a claim that was made in the epoch `from`. It is nil when nothing was granted.
func (c *Client) granted(a answer, from string) *operation {
	c.mu.Lock()
	defer c.mu.Unlock()
	if a.Forked.Epoch != "" {
		// Another claim beside this one may have learned it first.
		if c.epoch == from {
			c.move(a.Forked.Epoch)
		}
		return nil
	}
	if a.Granted.Epoch == "" || a.Granted.Seq < 1 {
		return nil
	}
	op := &operation{epoch: a.Granted.Epoch, seq: a.Granted.Seq}
	if c.epoch == "" {
		c.epoch = op.epoch
	}
	if c.epoch == op.epoch {
		c.last = max(c.last, op.seq)
	}
	// Noted before the work starts, so that no fork can have sent the call and not know that it holds it.
	c.open[op.key()] = op
	return op
}

// move goes on in the epoch that the ledger gave this process. The caller holds mu.
func (c *Client) move(epoch string) {
	if c.epoch != "" {
		c.came = &place{Epoch: c.epoch, Last: c.last}
	}
	c.epoch, c.last = epoch, 0
}

func (c *Client) finish(ctx context.Context, op *operation, outcome, response string) {
	c.mu.Lock()
	op.outcome, op.response = outcome, response
	c.mu.Unlock()
	c.settle(ctx, op, mostTries)
}

// settle tells the ledger how an operation ended. Until the ledger has acknowledged it, the operation stays open.
func (c *Client) settle(ctx context.Context, op *operation, tries int) {
	c.mu.Lock()
	var err error
	if op.nonce == "" {
		op.nonce, err = newNonce()
	}
	request := &settleRequest{common: common{Nonce: op.nonce, Last: c.last}, Epoch: op.epoch, Seq: op.seq, Current: c.epoch, Outcome: op.outcome, Response: orNull(op.response)}
	c.mu.Unlock()
	var a answer
	if err == nil {
		a, err = c.post(ctx, "settle", request, tries)
	}
	if err == nil {
		switch a.Settled {
		case "recorded", "copy", "separate", "unresolved", "conflict":
			c.mu.Lock()
			delete(c.open, op.key())
			c.mu.Unlock()
			return
		}
		err = errors.New("the answer doesn't say how it is settled")
	}
	c.problem(fmt.Errorf("forkex: %s is not settled: %w", op.key(), err))
}

// hash is the SHA-256 of the input's JSON, in hex. The Node client gives the same for the same JSON, so <, > and & stay
// as they are.
func (c *Client) hash(input any) string {
	sum := "unreadable"
	c.try("the input can't be hashed", func() error {
		var text bytes.Buffer
		encoder := json.NewEncoder(&text)
		encoder.SetEscapeHTML(false)
		if err := encoder.Encode(input); err != nil {
			return err
		}
		raw := sha256.Sum256(bytes.TrimSuffix(text.Bytes(), []byte("\n")))
		sum = hex.EncodeToString(raw[:])
		return nil
	})
	return sum
}

// try runs code of the caller. What goes wrong in it is a problem to tell, and never one of the work.
func (c *Client) try(what string, run func() error) {
	defer func() {
		if caught := recover(); caught != nil {
			c.problem(fmt.Errorf("forkex: %s: panic: %v", what, caught))
		}
	}()
	if err := run(); err != nil {
		c.problem(fmt.Errorf("forkex: %s: %w", what, err))
	}
}

func (c *Client) problem(err error) {
	if c.onProblem == nil {
		return
	}
	defer func() { _ = recover() }()
	c.onProblem(err)
}
