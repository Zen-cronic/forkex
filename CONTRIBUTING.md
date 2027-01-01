# Contributing

Bug reports, ideas and changes are welcome.

## Set up

You need Node 24.

```sh
git clone https://github.com/Zen-cronic/forkex
cd forkex
npm ci
```

## Check a change

```sh
npm run check   # the types
npm test        # the tests, which need no server
npm run replay  # checks the recorded runs against the test provider's receipts, and one against OpenAI's list
```

All three must pass. They run on your computer, without Virtax. `npm test` takes about two minutes.

If you changed the website or a number in the README, also run `node site/build.mjs --check`. [The website's README](site/README.md) says how to build it.

## Test on a real Virtax host

A change to forks, rollbacks or the host service needs a real run. Use a spare Linux computer, because a script installs Virtax on it. [Install Virtax and start Forkex](README.md#1-install-virtax-and-start-forkex) has what you need and the commands. [Repeat the runs](docs/RESULTS.md#repeat-the-runs) lists every kind of run, and how to clean up.

If you have no such computer, say so in the pull request.

## Report a bug

[Open an issue](https://github.com/Zen-cronic/forkex/issues/new?template=bug.md) with:

- what happened, and what you expected
- the steps or the code that show it
- the Forkex commit, and the versions of Virtax and Node
- the answer of `forkex report RUN --json`, if it is about a count

A run that says `VERIFIED` with a wrong count is the most serious bug there is. The cases that are known are in [Limits](docs/LIMITS.md#calls-that-can-go-uncounted).

## Send a change

Open a pull request with one change in it, and a test where the change can be tested.

Commit subjects have a type, a scope and what the commit does, in lower case and without a full stop at the end:

```text
fix(service): answer again as soon as the worker is back
```

The types in use are `feat`, `fix`, `docs`, `test`, `refactor`, `build`, `ci` and `chore`.

## License

Forkex is under the [Apache License 2.0](LICENSE). A change you send in is under the same license.
