package forkex

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"slices"
	"time"

	"github.com/Zen-cronic/forkex/go/internal/kernel"
)

// errNoAnswer marks a request that may be sent again as it was: the ledger knows it by its nonce.
var errNoAnswer = errors.New("the ledger gave no answer")

// refusal is an answer with another status than 200. It is final, whatever its body says, but for the three that a
// gateway gives when it has no answer of the ledger.
type refusal struct {
	status int
	text   []byte
}

func (r *refusal) Error() string {
	if r.status >= 400 && r.status < 500 {
		return fmt.Sprintf("the ledger refused with %d: %.300s", r.status, r.text)
	}
	return fmt.Sprintf("the ledger answered %d: %.300s", r.status, r.text)
}

// mostAnswer is more than any answer of the ledger, in bytes.
const mostAnswer = 1 << 20

// common is what every request says.
type common struct {
	Run    string   `json:"run"`
	Nonce  string   `json:"nonce"`
	Last   int64    `json:"last"`
	Open   []string `json:"open"`
	Missed int      `json:"missed"`

	sent int // how often it was sent
}

func (r *common) shared() *common { return r }

type message interface{ shared() *common }

type claimRequest struct {
	common
	Epoch *string `json:"epoch"`
	Name  string  `json:"name"`
	Input string  `json:"input"`

	answered bool
}

type settleRequest struct {
	common
	Epoch    string  `json:"epoch"`
	Seq      int64   `json:"seq"`
	Current  string  `json:"current"`
	Outcome  string  `json:"outcome"`
	Response *string `json:"response"`
}

type presentRequest struct {
	common
	Epoch *string `json:"epoch"`
	Came  *place  `json:"came"`
}

// place is a point in an epoch: the last operation this memory knew of there.
type place struct {
	Epoch string `json:"epoch"`
	Last  int64  `json:"last"`
}

// answer holds the fields of every answer the ledger gives. Something else may answer at its address, so whoever asked
// must check that the ones it needs are there.
type answer struct {
	Granted struct {
		Epoch string `json:"epoch"`
		Seq   int64  `json:"seq"`
	} `json:"granted"`
	Forked struct {
		Epoch  string `json:"epoch"`
		Parent string `json:"parent"`
	} `json:"forked"`
	Settled string `json:"settled"`
	Epoch   string `json:"epoch"`
	Error   any    `json:"error"`
}

// orNull is nil for an empty text, which the ledger wants as null.
func orNull(text string) *string {
	if text == "" {
		return nil
	}
	return &text
}

// newNonce is a name that no copy of this process draws as well.
func newNonce() (string, error) {
	var raw [16]byte
	if err := kernel.Read(raw[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(raw[:]), nil
}

// send makes one request. What is open and missed is told as it is now, not as it was when the request was first sent:
// this may be a copy, sending again what its source wrote.
func (c *Client) send(ctx context.Context, path string, m message) (a answer, err error) {
	c.mu.Lock()
	r := m.shared()
	r.sent++
	r.Run, r.Missed = c.run, c.missed
	r.Open = slices.AppendSeq([]string{}, maps.Keys(c.open)) // never nil: the ledger wants a list
	body, err := json.Marshal(m)                             // with mu held, because two closes may send the same request
	c.mu.Unlock()
	if err != nil {
		return a, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, c.url+"/forkex/"+path, bytes.NewReader(body))
	if err != nil {
		return a, err
	}
	request.Header.Set("Content-Type", "application/json")
	request.Close = true // a kept connection would be dead in a fork
	response, err := c.http.Do(request)
	if err != nil {
		return a, fmt.Errorf("%w: %w", errNoAnswer, err)
	}
	defer response.Body.Close()
	text, err := io.ReadAll(io.LimitReader(response.Body, mostAnswer+1))
	switch status := response.StatusCode; status {
	case http.StatusOK:
	case http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
		return a, fmt.Errorf("%w, only a %d: %.300s", errNoAnswer, status, text)
	default:
		return a, &refusal{status, text}
	}
	if err != nil {
		return a, fmt.Errorf("%w: %w", errNoAnswer, err)
	}
	if len(text) > mostAnswer {
		return a, fmt.Errorf("the answer is not the ledger's: it is longer than %d bytes", mostAnswer)
	}
	if err := json.Unmarshal(text, &a); err != nil {
		return answer{}, fmt.Errorf("the answer is not the ledger's: %w: %.300s", err, text)
	}
	// An answer that also names an error may not have reached the ledger, whatever else it says.
	if a.Error != nil {
		return answer{}, fmt.Errorf("the ledger answered with an error: %.300s", text)
	}
	return a, nil
}

// post sends a request until there is an answer, at most `tries` times, or until ctx ends when tries is 0.
func (c *Client) post(ctx context.Context, path string, m message, tries int) (answer, error) {
	for try := 1; ; try++ {
		a, err := c.send(ctx, path, m)
		if err == nil || !errors.Is(err, errNoAnswer) || try == tries || !pause(ctx, try) {
			return a, err
		}
	}
}

// pause waits after a try that failed: 50 ms after the first, then twice as long each time, up to 1 s. It is false
// when ctx ended first.
func pause(ctx context.Context, try int) bool {
	timer := time.NewTimer(min(50*time.Millisecond<<min(try-1, 5), time.Second))
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-ctx.Done():
		return false
	}
}
