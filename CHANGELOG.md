# Changelog

## Unreleased

## 0.13.0 — 2026-12-24

- New `refresh_metadata` tool: asks Plex to refresh the metadata of up to 20
  items by ratingKey, so extras or artwork added beside an existing item show
  up. Plex can replace unlocked metadata on those items. The safety
  model used to say nothing here modifies metadata. It now says no tool sets
  a metadata field, and names the refresh as the one way metadata can change.
  `PLEX_READ_ONLY=1` removes the tool with the other writes.

## 0.12.0 — 2026-12-09

- **Breaking:** the server no longer reads `MCP_PATH_SECRET`. Rename it to
  `PLEX_MCP_PATH_SECRET`, which takes the same value. In http mode with only
  the old name set, the server refuses to start with the error that names
  `PLEX_MCP_PATH_SECRET`. With `MCP_ALLOW_NO_AUTH=1` as well, it starts with
  no secret at all, so rename it before you upgrade.

## 0.11.1 — 2026-12-09

- The path secret is now `PLEX_MCP_PATH_SECRET`. `MCP_PATH_SECRET` still
  works when the new name is unset or empty, and logs a line at startup
  naming its replacement. It is deprecated and goes away in a later breaking
  release. The startup errors and the listening line name the new variable,
  and so do the registry entry's endpoint URL and environment variable.
- mcp-kit moved to `dustinhansen/mcp-kit`, and `release.yml` calls its
  release workflow there, so this release's image is signed under the new
  name. Verify it with `--signer-repo dustinhansen/mcp-kit`. The 0.10.2
  image was signed before the move, so it still verifies only with
  `--signer-repo dustinhansen-homelab/mcp-kit`.

## 0.11.0 — 2026-12-09

- Tagged but never published, because its release run couldn't find
  mcp-kit's release workflow at the kit's old path. Use 0.11.1, which carries
  the same changes.

## 0.10.2 — 2026-12-08

- Releases now run through mcp-kit's release workflow, which `release.yml`
  calls once CI passes, so the image's build provenance is signed by that
  workflow rather than this repository's. From this release on, verify the
  image with `--signer-repo dustinhansen-homelab/mcp-kit` added:
  `gh attestation verify oci://ghcr.io/dustinhansen/plex-mcp:vX.Y.Z --repo dustinhansen/plex-mcp --signer-repo dustinhansen-homelab/mcp-kit`.
  Images from 0.10.1 and earlier still verify with the old command. The npm
  package, its provenance and the registry entry don't change.

## 0.10.1 — 2026-12-08

- The `set_watched` description no longer says marking watched records a
  play. A mark changes `viewCount` and `lastViewedAt`, but adds no play to
  `watch_history`.
- The `.env` blocks in the README and `docs/docker.md` are plain
  `KEY=value` lines. They used to set `MCP_PATH_SECRET` to
  `$(openssl rand -hex 32)`, which neither compose nor
  `docker run --env-file` runs, so the server got the literal text and
  refused to start. They also put a comment after each value, and
  `--env-file` kept that comment in the value.
- The lockfile moves `hono` to 4.13.24, `@hono/node-server` to 2.1.11 and
  `cross-spawn` to 7.1.2, which clears the advisories `npm audit` reported
  against the versions the lockfile held. plex-mcp loads both hono packages
  on every start (the SDK's HTTP transport imports them), but it never
  reaches `cross-spawn`. The container image installs from the lockfile,
  so it picks these up. Installing plex-mcp from npm already gets the
  fixed versions, because the SDK's ranges allow them.

## 0.10.0 — 2026-11-06

- `get_item` returns a `labels` array naming the item's Plex labels. It's
  empty when the item has none.
- `list_media` and `random_pick` take a `label` filter, which works with
  `kind: "episode"` as well as a library's default kind. It resolves a name
  the way `genre` does and shows up in `filters`. A label that no library has
  is an error. One used only in another library returns no items, because Plex
  lists every label under every library.
- `list_media` and `random_pick` return a `filters` object naming what
  each `genre`, `collection`, `country` or `studio` filter matched. A name
  that matches nothing exactly (ignoring case) falls back to the first one
  that contains it, so `genre: "Action"` can match "Action & Adventure",
  and `filters` now shows that. A call with none of those filters has no
  `filters` key.
- `list_media` and `random_pick` with a `collection` and no `kind` list the
  kind the collection holds. An episode collection in a TV library used to
  return `total: 0` unless you passed `kind: "episode"`.
- `list_media` and `random_pick` refuse a smart collection with no tag, with
  an error naming its ratingKey and `get_children`. They used to answer
  `No collection`, or list a different collection whose tag contained the
  title.
- `plex-mcp login --write` refuses a value that starts with `-`. It prints
  its usage line and exits 2, as it already did when nothing followed it.
  It used to take the value as the file name, so `login --write --foo`
  appended your token to a file called `--foo`.
- `get_children` lists the members of an episode collection and of a smart
  collection. It used to return `total: 0` for most of them.
- `get_children` on a movie, an episode or a track fails with an error saying
  the item has no children and naming the kinds that do. It used to fail with
  `Plex 400 on /library/metadata/<ratingKey>/children`.

## 0.9.1 — 2026-11-02

- npm versions are now staged when a release is published, and go live
  once I approve them. Nothing about how the server behaves changes with
  this.
- CI now tests the packed npm package on Node 26 as well as Node 22 and 24.
- In http mode with `MCP_PATH_SECRET` set, the startup line names the
  endpoint as `/<MCP_PATH_SECRET>/mcp`. It used to name `/mcp`, which
  answers 404 whenever a secret is set. The secret's value stays out of the
  log.

## 0.9.0 — 2026-10-28

Initial public release.

- Full-library browsing with watched state on every record, all-user watch
  history, person credits, library stats and change feeds. A blank tag filter
  (`genre`, `collection`, `country` or `studio`) or `person_credits` `name`
  fails with an error naming the parameter, and nothing is sent to Plex.
- `library_changes` takes every `kind` but `collection`, because the listing
  it reads holds no collections. `list_media` with `kind: "collection"` lists
  a library's collections.
- `list_media` and `random_pick` filter on when an item was last watched:
  `lastViewedBefore` and `lastViewedAfter` take an ISO date or a relative
  value like `-3y`. Plex counts a never-watched item as last viewed before
  any date, so `watched: "watched"` with `lastViewedBefore` leaves those out.
- `search` takes `externalId` (`imdb:`, `tmdb:` or `tvdb:`) to look a movie
  or show up by the id Plex already holds for it.
- Discovery: `similar_items`, `random_pick` and `continue_watching`, the
  prompts `movie_night` and `whats_new`, and the resource `plex://libraries`.
  `continue_watching` reports how far into each item you are, or full item
  records with `detail: true`.
- `plex-mcp login` (plex.tv PIN sign-in) and per-Plex-Home-user views. Each
  machine that runs `login` is its own device on plex.tv, identified by
  `plex-mcp-` plus a hash of its hostname and user name.
  On macOS and Linux, a new file that `login --write` creates is readable
  by its owner only, and an existing one keeps its mode.
  A PIN-protected Home user is refused before plex.tv is asked to switch,
  and the error points at `watch_history`. Calls that view the library as
  the same Home user at the same time share one switch.
  `random_pick` takes the same `user` as `list_media`, so its watched
  filter reads that Home user's watched state.
- A library, account or Plex Home user added or renamed while the server
  runs is found without a restart: a name missing from the cached list reads
  the list again once before the call fails. Libraries and accounts are read
  from Plex, and the Home-user list from plex.tv. A Home user whose token
  Plex answers with 401 is switched again on the next call.
- Curation writes: playlists, collections, watched state, ratings, scans.
  Every write names its targets, and `manage_collection` `create` names the
  library the collection goes in. When `kind` is left out, it comes from
  that library: movie, show, or album for a music library. A `kind`
  that contradicts the library, or a library type with no collection kind,
  is refused before anything is written. If Plex fails partway through
  `set_watched`, the error names the keys already marked. A playlist or
  collection `remove_items` that fails partway names the keys already
  removed. `manage_playlist` `remove_items` lists under `skipped` any matched
  item Plex returns without its playlist item id, since there is no id to
  delete it by. A playlist or collection `create` or `add_items` is refused
  before anything is written when the server reports no machine identifier.
- The server owner's plex.tv watchlist: `get_watchlist` lists it and says
  which titles are in a library here, and `manage_watchlist` adds or removes
  library movies and shows by ratingKey. Every key is checked before plex.tv
  is called, so one unknown key fails the call and nothing is sent. If
  plex.tv fails partway, the error names the keys already changed.
- Opt-in playback (`PLEX_ALLOW_PLAYBACK=1`) and optional Tautulli tools.
  `play_item` puts the item in a play queue and plays that on the player,
  and refuses an item it cannot queue, such as a playlist.
  The Tautulli tools need Tautulli 2.18.0 or later, because the API key goes
  in the `X-Api-Key` header and never in the request URL.
- `PLEX_READ_ONLY=1` registers no write or playback tools, whatever
  `PLEX_ALLOW_PLAYBACK` says. The startup line reports the smaller count.
- Every tool has a `title` and all four MCP annotations: `readOnlyHint` is
  true for the reads, `destructiveHint` only for `manage_playlist` and
  `manage_collection`, and `openWorldHint` is false throughout.
- stdio and streamable-HTTP transports, MCP protocol revision 2025-11-25.
  HTTP listens on `127.0.0.1:8627` by default. `MCP_HOST` and `PORT`
  override it, and the container image sets `MCP_HOST=0.0.0.0`. HTTP mode
  answers 403 to a browser `Origin` that is not loopback, the specific address
  `MCP_HOST` names, or `null`. It answers 400 to a request line whose target
  it cannot parse, such as `GET //[::1`, and keeps serving. A request body
  over 1 MiB gets a 413 once the client has sent all of it, and the
  connection stays usable for the next request. Past 8 MiB it drops the
  connection without answering. A server error after start-up, such as
  `EMFILE` when the process runs out of file descriptors, is logged as 1 line
  on stderr and does not stop the server.
  On SIGTERM or SIGINT, HTTP mode stops accepting connections, finishes the
  requests it already has and exits 0, so `docker stop` returns at once
  instead of waiting out its kill timer. If those requests take more than 5
  seconds, it exits 1 and cuts them off.
- A tool call whose arguments hold more than 1000 array elements and object
  members combined is refused with a tool error before its arguments are
  validated, on either transport, so a request under the body cap can't
  exhaust memory during validation. The longest ratingKeys list any tool takes
  is 500.
- Startup refuses a bad setting with 1 line on stderr and exit code 1:
  a `PLEX_URL` or `TAUTULLI_URL` that is not an `http` or `https` URL,
  `MCP_TRANSPORT` other than `stdio` or `http`, `PORT` that is not an integer
  from 0 to 65535, an HTTP address it cannot listen on (the line names
  the address and the cause, such as `EADDRINUSE`), and an `MCP_PATH_SECRET`
  shorter than 16 characters or holding anything but letters, digits, `-`,
  `_`, `.` and `~` (the line leaves the value out). An empty `PORT` means
  8627, as an unset one does. `TAUTULLI_URL` or `TAUTULLI_API_KEY` set
  without the other is refused the same way, since one alone would leave the
  Tautulli tools unregistered without a word on stderr.
- The npm package `@dustinhansen/plex-mcp` needs Node 22 or later. It ships
  the compiled `dist/` runtime, not the TypeScript sources. It is a CLI,
  not a library: it has a `bin` and no `main`, so `import`ing it fails
  rather than starting a server.
- The container image `ghcr.io/dustinhansen/plex-mcp` is built for
  `linux/amd64` and `linux/arm64`. It declares a `HEALTHCHECK` that probes
  `/health` with Node's `fetch`. Don't override it with a `wget` or `curl`
  check, since the slim base image has neither.
- Every release publishes an exact `:vX.Y.Z` image tag. `:latest` moves only
  on a release that is not a prerelease.
- Each platform image carries the OCI labels `org.opencontainers.image.revision`,
  `.source` and `.version`. `docker inspect` reads the commit an image was
  built from, once it is pulled:
  ```sh
  docker pull ghcr.io/dustinhansen/plex-mcp:v0.9.0
  docker inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' ghcr.io/dustinhansen/plex-mcp:v0.9.0
  ```
- The npm package is published with provenance, and the image carries a
  build provenance attestation that `gh attestation verify` checks.
- The MCP registry entry `io.github.dustinhansen/plex-mcp` lists both install
  paths: the npm package over stdio, and the image over streamable HTTP. The
  image's entry publishes the port on `127.0.0.1` only and puts
  `MCP_PATH_SECRET` in the endpoint URL.
