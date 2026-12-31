# Forkex for Go

Forkex counts an agent's model calls when its machine is forked or rolled back. A fork copies the whole memory, so both copies believe they are the original, and calls get counted twice or not at all. This client registers each call with Forkex, outside the machine, before the call is made, and sends the answer's ID after it. From Forkex it also learns when it is a copy, and goes on under a name of its own. It behaves like the [Node client](../README.md#3-wrap-each-model-call), and uses the same Forkex.

## Install

```sh
go get github.com/Zen-cronic/forkex/go
```

It needs Go 1.23 and `/dev/urandom`.

## Example

An illustration with the OpenAI SDK, which this module does not depend on:

```go
package main

import (
	"context"
	"fmt"
	"log"
	"net/http"

	forkex "github.com/Zen-cronic/forkex/go"
	"github.com/openai/openai-go/v3"
	"github.com/openai/openai-go/v3/option"
)

func main() {
	ctx := context.Background()
	// Share one client per machine and run.
	calls := forkex.New(forkex.Options{
		URL:       "http://10.64.255.201:4318",
		Run:       "nightly-review",
		OnProblem: func(err error) { log.Print(err) },
	})
	model := openai.NewClient(
		option.WithMaxRetries(0), // Forkex can't see a retry inside the SDK
		// A connection that is kept open is dead in a fork.
		option.WithHTTPClient(&http.Client{Transport: &http.Transport{DisableKeepAlives: true}}),
	)
	question := openai.ChatCompletionNewParams{
		Model:    openai.ChatModelGPT4o,
		Messages: []openai.ChatCompletionMessageParamUnion{openai.UserMessage("Say hello")},
	}
	answer, err := forkex.Do(ctx, calls, "chat", forkex.Describe[*openai.ChatCompletion]{
		Input:      question, // only its hash leaves the machine
		ResponseID: func(a *openai.ChatCompletion) string { return a.ID },
	}, func(ctx context.Context, _ forkex.Operation) (*openai.ChatCompletion, error) {
		return model.Chat.Completions.New(ctx, question)
	})
	if err != nil {
		log.Print(err)
	} else {
		fmt.Println(answer.Choices[0].Message.Content)
	}
	if err := calls.Close(ctx); err != nil { // this machine is done
		log.Print(err)
	}
}
```

To retry, call `Do` again. If Forkex can't be reached, the call is still made. A call that couldn't be registered makes the run `UNVERIFIED`. An answer ID that couldn't be sent is sent again at `Close`, and the run can still be `VERIFIED`.

For traces, `otelfork.IDGenerator()` gives span IDs that differ between copies, and `otelfork.HTTPClient()` is a client for the OTLP exporter that keeps no connection open.

## What it can't do

- It counts only calls wrapped in `Do`, and takes each `Do` for one request.
- It can't fork or roll back a machine, declare the machines of a run or read the report. Use the [Node helper](../README.md#how-forkex-identifies-each-calling-machine) or [HTTP](../docs/HTTP.md) on the worker.
- It can't say which workers it was on, so keep all machines of its runs on one worker. A run that it takes to several ends `UNVERIFIED`.
- A call under way at a fork is counted exactly only if each copy gets an answer with the provider's ID.
- It can't tell whether a call was registered when Forkex gives no answer. The call is made all the same, and the run ends `UNVERIFIED`. `Close` asks for the missing answer first, and fails if it gets none.
- It keeps up to 10,000 such calls to ask for. If there were more, `Close` always returns an error. After a long outage, give `Close` more than its 30 seconds: it asks for them one by one.
- More than 10,000 calls at once that haven't ended yet make the run `UNVERIFIED`.
- If Forkex loses its ledger while the agent runs, all later calls run uncounted.
- If you pass an HTTP client without a `Timeout`, a silent Forkex can hold up the agent's calls.
- Forkex refuses an answer ID over 512 characters. It then never learns how that call ended, and `Close` always returns an error.
- It takes 502, 503 and 504 for no answer, and any other error status for a refusal by Forkex. If something in between sends another one after Forkex registered the call, `Close` can return nil while Forkex still waits for that call.
- If a call after `Close` can't reach Forkex, nothing shows it until the next call or `Close` that does.
- Forkex reads traces as JSON only. Go's OTLP exporter can send it from version 1.46 on, with `otlptracehttp.WithEncoding(otlptracehttp.EncodingJSON)`. An older one needs a collector between them.

[All limits](../docs/LIMITS.md)
