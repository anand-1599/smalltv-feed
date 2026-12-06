# SmallTV feed generator

Run with Node 22 using `node gen.mjs` to build `feed.json`.
Run `node --test` to test entirely offline.
Build an offline sample with `node gen.mjs --offline test/fixtures --out out.json`.
Use `--date YYYY-MM-DD` to pin the UTC date and generation timestamp to midnight.

Add an RSS source with `type` and `url`, or a GDELT source with `type`, `query`, and `max`, to a category in `sources.json`.
Use an optional `match` regex string to filter stories by title and description, ignoring case. Optional `skip` drops matching titles (publisher suffix included), and `max` keeps only the newest N stories of a busy source.
Offline fixture names follow source order, using `<category>-<1-based source position>.xml` for RSS/Atom or `.json` for GDELT.

Each story has a headline (`h`), summary (`s`, empty when unavailable), source (`src`), and UTC timestamp (`t`).
The ESP8266 feed is capped at 3,600 bytes. The generator drops the oldest story in each category in turn, keeping at least two per category when possible.

## Publish

1. Create a public GitHub repository.
2. In **Settings → Pages**, set **Source** to **GitHub Actions**.
3. Push to the default branch. The workflow is scheduled every 10 minutes (GitHub may delay scheduled runs), and you can also run it manually from the Actions tab.

The feed will be at `https://<user>.github.io/<repo>/feed.json`.

## ATTRIBUTION

Headlines and summaries are short excerpts from publisher feeds, which link to the original stories. The quote list is hand-curated.
