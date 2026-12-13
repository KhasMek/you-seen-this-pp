# Starred

A searchable, static index of everything you've starred on GitHub. A scheduled
Action pulls your stars and your star Lists once a day, writes a `data.json`,
and publishes a single-page site to GitHub Pages. Nothing is fetched from the
browser at runtime, so there are no API rate limits for visitors.

## Setup

**1. Create the repository** and copy these files into it. Push to `main`.

**2. Make a token.** GitHub Actions' built-in `GITHUB_TOKEN` won't work here —
it authenticates as a bot, so `viewer` would return the bot's stars, not yours.
You need a personal access token:

- Go to Settings → Credentials → Personal access tokens → Tokens (classic)
- Generate a new token with only the **`read:user`** scope
- Copy it

**3. Add it as a secret.** In the repo: Settings → Secrets and variables →
Actions → New repository secret. Name it `STARS_TOKEN`.

**4. Turn on Pages.** Settings → Pages → Source: **GitHub Actions**.

**5. Run it.** Actions → "Build and deploy" → Run workflow. After it finishes,
the site is at `https://khasmek.github.io/<repo>/`.

It re-runs daily at 06:17 UTC. Change the `cron` line in
`.github/workflows/build.yml` if you want it more or less often.

## About star Lists

Lists have no REST API and the GraphQL side is only partly documented — the
types (`UserList`, `UserListItemsConnection`) are in the public schema, but the
read path isn't written up anywhere official.

So `scripts/fetch.mjs` doesn't hardcode field names. It introspects `User` and
`UserList` at runtime, builds its query from whatever fields actually exist, and
logs what it found:

```
lists: viewer.lists { id name description isPrivate }
lists: 12 found, 1 private skipped
```

If GitHub changes or removes this, the build doesn't break — you'll see
`lists: not exposed on this schema — skipping` or `lists: failed (...)` in the
Action log, and the site still publishes with everything except list grouping.
That's the one part of this worth keeping an eye on.

Private lists are never published. The token can read them, so `fetchLists()`
skips every list whose `isPrivate` flag is set, and the log reports the number
skipped. A repo from a private list still appears on the site as an ordinary
star. If GitHub ever removes the `isPrivate` field, the script cannot tell
private lists from public ones, so it publishes no lists at all.

## Local preview

```sh
GH_TOKEN=ghp_yourtoken node scripts/fetch.mjs
cd site && python3 -m http.server 8000
```

Then open `http://localhost:8000`. `site/data.json` is gitignored — the workflow
generates it fresh on each build.

## Layout

```
scripts/fetch.mjs   GraphQL fetch, list merge, writes site/data.json
site/index.html     the whole frontend: search, filters, sorting
```

The frontend has no build step and no dependencies. Search matches on name,
description, topics, language, and list name; results can be filtered by list,
language, and archived status, and sorted by star date, star count, last push,
or name. Press `/` to jump to the search box.

If your data.json gets large (roughly 5,000+ repos), consider swapping the
substring match in `filtered()` for a real index like MiniSearch.
