# The website

The page is plain HTML, CSS and JavaScript in `public/`. Any static host can serve that folder.

```sh
node site/serve.mjs          # http://localhost:5473
node site/build.mjs          # after changing src/page.html, site.json, public/chart.js or the recorded runs
node site/build.mjs --check  # fails if the committed page is out of date
```

- **Name and links:** `site.json`. The build writes them into the page.
- **Text:** `src/page.html`. Numbers and times come from `evidence/`, and the build stops if the ledger, the receipts and the machines' own answers disagree.
- **Colours and typefaces:** `public/tokens.css`. The page is dark and has one theme. The logo is one file, `public/logo.svg`, with the same colours as plain values. The page, the drawings and the preview all take it from there.
- **Widths of the pens:** `PEN` and `COPY` in `public/chart.js`, because the lines are placed by them.
- **The other drawings, and the names of the four groups of runs:** `figures.mjs`, for the build only. The page and the README's picture use the same names.
- **Code samples:** their words are the main README's, and the build stops when one is no longer there. Only the line breaks differ. It also stops when the README's counts of runs differ from `evidence/`, or its list of what a live run needs from `site.json`.
- **The chart and its three figures:** `public/chart.js` draws the chart and says what the figures read, for the build and for the browser. `public/page.js` turns it, at the speed of the recorded run.

## What the chart shows

All times are recorded ones. A call stands at the time on the provider's receipt. The blue pen falls when the new machine first told us what it remembers, after the old one was stopped, so a moment after Virtax had rolled back. A copy's line starts the same way, at its own first answer. The build checks that each receipt falls within its call on the machine that made it, so the clocks can be compared.

Adding `?at=2000` to the address holds the animation at that many milliseconds, for a recording. It lasts just over 6 seconds. `?run=copy` opens the run with the copies.

The typefaces are Encode Sans, B612 and B612 Mono, under the SIL Open Font License. The round brackets in code come from Sometype Mono, because B612 Mono draws them almost like square ones. It also puts the full stop, comma, colon, semicolon, exclamation mark and apostrophe at the left of their place, as if a space came after them. In the file here they stand in the middle. The licences are beside the files in `public/fonts/`.

## The pictures

`node site/images.mjs` draws the six pictures that `site/images.mjs` lists in `docs/images/`, for the main README, and `public/preview.png`, which a shared link shows. Run it after the build. It also writes their words for screen readers into the README, and stops when a recording no longer fits a drawing. The lines under the pictures are written by hand. It needs Google Chrome, and `CHROME` can name another copy of it.
