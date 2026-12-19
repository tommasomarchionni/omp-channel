# Changelog

All notable changes are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com),
and the project uses [Semantic Versioning](https://semver.org) once it reaches 1.0.

## [Unreleased]

## [0.22.0] - 2026-12-19

### Added

- The `reply` tool takes an optional `suggestion`: the next message the person would most likely send, one line of at most 200 characters (`SUGGESTION_MAX_LENGTH`, the limit of the console chat of voice-translations). It reaches only a service that takes it: an adapter module declares `suggestions: true`, an HTTP service sets `service.suggestions: true`. A bad suggestion is left out and the reply is sent; a second one for the same message, one with an outcome after the answer and one for a turn that fails are not shown, and the tool result says why. A service may answer `suggestionRefused`. With plain-text answers the model calls `reply` with only `messageId` and `suggestion` before it writes the answer: nothing is sent then, the call is not a second plain reply, and the suggestion goes with the final text of the run.

## [0.21.1] - 2026-12-15

### Fixed

- With plain-text answers, a second plain call of the reply tool for the same message in the same run does not leave and tells the model to stop; a model that kept calling the tool answered one greeting many times. The result of a stored summary also says there is nothing more to do.

## [0.21.0] - 2026-12-14

### Changed

- A compaction summary is cut at 26000 characters, not 15000.

## [0.20.0] - 2026-12-14

### Added

- The compactions Oh My Pi does on its own are reported when they start and how they end, and so
  is the start of a requested one (`compaction` method of an adapter, `service.paths.compaction`
  over HTTP, protocol section 14.1).

## [0.19.1] - 2026-12-14

### Changed

- A compaction summary is cut at 15000 characters, not 8000.

## [0.19.0] - 2026-12-13

### Added

- The `start` hook of an adapter gets `version`, the version of omp-channel, so an adapter can
  show the person which one they use.

## [0.18.1] - 2026-12-13

### Changed

- The `update` tool no longer promises one update every 30 seconds and 6 for each message: the
  service shows every update. The two refusals of an older service are still told in words.

## [0.18.0] - 2026-12-13

### Added

- The `conversation_context` and `conversation_summary` tools, for an adapter module with the new
  `history` method: a new session reads what was said before it and keeps a summary for the next
  one. A reply receipt with `summaryWanted` asks the model for the summary (docs/protocol.md
  section 20).

## [0.17.0] - 2026-12-11

### Added

- The `peer_status` tool: what another agent is doing, read-only, when the service lets this one see
  it. It calls `peer` with `{ action: "status", to }`; an adapter module that does not know the
  action refuses it like any other call (docs/protocol.md section 19).

## [0.16.0] - 2026-12-10

### Changed

- The `reply` tool description says that replying to a message which already has the final answer
  sends an outcome: a short report of how work that continued after the answer ended, text only,
  with the service's own limits. The service already accepted such a reply; the description says so
  now.

## [0.15.0] - 2026-12-10

### Added

- Messages between agents, for an adapter module with the new `peer` method: the `peer_list`,
  `peer_send` and `peer_read` tools, the `peer_notice` event (ids only, shown as a follow-up that
  owes no reply), `accepts: ["peers"]` in `start` and the setting `peers.enabled` (default true).
  What another agent wrote reaches the model as data that approves nothing (docs/protocol.md
  sections 3.8 and 19). Without the method nothing changes. Not offered over HTTP.

## [0.14.0] - 2026-12-10

### Added

- Subagents and background commands. A `jobs` report (`reports.jobs`, default true) tells the service
  which subagents and background commands of the session run, with name, state and times: the text
  of a command, its output and the prompt of a subagent never leave the machine. Each report is the
  complete list, sent at the start of the session, on changes (at most every 5 seconds) and every 30
  seconds while a job runs. New optional adapter method `jobs`, setting `service.paths.jobs`,
  `accepts: ["jobs"]` in `start`, the feature `jobs` in the `x-omp-channel-accepts` header and schema
  `jobs.schema.json` (docs/protocol.md section 18). Checked in a live Oh My Pi 19.4.3 session with a
  scripted model (docs/omp-verification.md). A job is sent with an id of omp-channel (`job-1`,
  `job-2`…), never with Oh My Pi's own: Oh My Pi names a background command after its command line.
- Short updates while the agent works. A new `update` tool sends one or two sentences to the person
  (at most 280 characters, as a message of its own kind and not the start of the answer). The service
  decides on the limits (6 for a message, one every 30 seconds, no repeat, none after the reply) and
  a refusal reaches the model with its reason in words; a service without updates is told in words,
  not as an error. New adapter method `update`, setting `service.paths.updates` and schema
  `update.schema.json` (docs/protocol.md section 7.3). Needs the `channel_update` tool of the service.

### Fixed

- A subagent session does not open the channel, so it never takes a message meant for the person's
  session.

## [0.13.0] - 2026-12-03

### Added

- Attachments of a message. A `message` can list `attachments` (1 to 8, closed list of types, at most
  10 MiB each; the text may be empty when there are attachments). A new `attachment` tool downloads a
  file through the transport (`service.paths.attachment` over HTTP, or the adapter's `attachment`
  method), checks its size, SHA-256 and real content type, writes it to a private per-process folder
  (0700, files 0600, `O_EXCL|O_NOFOLLOW`, name built from the id, never from the person's name) and
  returns the path (and the image itself, up to 5 MiB). The folder is removed when the conversation
  closes, the session ends or switches and at exit. `start` receives `accepts: ["attachments"]` and
  HTTP polls carry `x-omp-channel-accepts: attachments` only when attachments can be read, so a
  service without them sees the same traffic as before. New settings `attachments.enabled` and
  `service.paths.attachment` (docs/protocol.md sections 3.7 and 4.4).

## [0.12.0] - 2026-12-02

### Added

- Context use and compaction on request. A `context` report (`reports.context`, default true) tells the
  service the window, the tokens used and the model, throttled and never invented; an inbound `compact`
  event asks the agent to compact its context and the outcome comes back as `compacted` (done or failed,
  with a code, before and after sizes and the compaction summary). New optional adapter methods
  `context`, `compacted` and `start` (docs/protocol.md sections 13 and 14). Adapters and services
  that do not know them are not affected.

## [0.11.0] - 2026-12-01

### Added

- The order of the work of a message: activity reports carry `order`, reasoning reports carry `block`
  and `order` (optional integers, docs/protocol.md sections 10, 11 and 11.1). One counter per message
  numbers the steps and the thinking blocks in the order Oh My Pi reports them, so a chat can show
  them interleaved. A service that does not know the fields ignores them.

### Changed

- A reasoning piece never holds text of two blocks, and the rest of a block that ended is sent at the
  next sending without waiting for a word break. Joined in `seq` order the text is the same as before.
- The schemas of activity and reasoning declare the new fields and still refuse unknown ones: a
  service that validates against a copy of the 0.10.0 schemas must update it or accept unknown fields.

## [0.10.0] - 2026-12-01

### Added

- Drafts: the answer while the model writes it, before the reply (`ChannelAdapter.draft`,
  `DraftReport`, `schema/draft.schema.json`, docs/protocol.md section 12). The text comes from the
  `reply` call as Oh My Pi streams its arguments and, with the new `replies.plainText`, from the
  plain text of the model. Each source has its own `draftId` and ends with `final: true`; the text is
  cleaned like reasoning and never goes past `limits.maxReplyLength`. The reply is sent as before and
  never waits for a draft. Only adapter modules take drafts; `reports.drafts: false` turns them off.
- `replies.plainText` (default `false`): the model is asked to answer with plain text, which becomes
  the reply, and to use `reply` only for questions and images. It needs `replies.fromFinalText`. In
  TypeScript, a `ChannelConfig` built by hand now needs `replies.plainText` and `reports.drafts`.

## [0.9.0] - 2026-12-01

### Added

- `limits.maxReplyLength` (default and maximum 100000, minimum 200): the longest reply, from the
  `reply` tool and from the final text of the model. A final text longer than it ends with
  `[Cut here: the answer was longer than N characters.]`. A service that accepts less sets it. In
  TypeScript, a `ChannelConfig` built by hand now needs `limits.maxReplyLength`.

### Fixed

- A reply longer than 4000 characters is sent whole: before, the `reply` tool refused it and the
  final text of the model was cut with only a trailing `…`. `limits.maxTextLength` now bounds
  incoming messages only.

## [0.8.0] - 2026-11-30

### Added

- Images with a reply: the `reply` tool accepts `images` (the path of each file and an optional
  `alt`), and the outbound reply carries them as `images` with `mediaType` and base64 `data`. Up to
  four PNG, JPEG or WebP files of at most 5 MiB, read only from the working folder of the session and
  the temporary folders. A refused image never holds back the text. The service says what it showed
  with `images` in its answer (`ReplyReceipt.images`); without it the model is told that no image was
  shown. `replies.images: false` turns them off. In TypeScript, a `ChannelConfig` built by hand now
  needs `replies.images`.

## [0.7.1] - 2026-11-30

### Fixed

- A message removed from the session by a compaction is closed at the end of the run like any
  other: the final text of the model becomes its reply, or a failure is reported. Before, the
  service kept showing the agent at work.

## [0.7.0] - 2026-11-30

### Added

- Reasoning reports: the thinking of the model for a message, in pieces as it is written
  (`reasoning` event, `ChannelAdapter.reasoning`, `service.paths.reasoning`,
  `schema/reasoning.schema.json`). Pieces end where no secret can be split; known secret shapes and
  the home folder name are hidden; at most 4000 characters a report and 64 KiB a message. The last
  piece is sent before the reply or the failure report. They are sent when the transport takes
  them; `reports.reasoning: false` turns them off.

## [0.6.0] - 2026-11-29

### Added

- Questions for the person: the `reply` tool accepts an optional `question` (text, up to six options,
  and whether a free answer is allowed). The service decides how it is shown and answered.

## [0.5.0] - 2026-11-29

### Added

- Questions to the chat: the built-in `ask` tool is blocked, because it opens a dialog in the terminal
  that nobody in the chat can answer. The model receives the reason and asks the question as text
  with the `reply` tool.

## [0.4.0] - 2026-11-27

### Added

- Message context: an optional `context` object of the message, shown to the model for the keys listed in `context.include`

## [0.3.0] - 2026-11-27

### Added

- Activity reports: for each tool used for a message, a report when it starts and one when it ends
  (`activity` event, `ChannelAdapter.activity`, `service.paths.activity`,
  `schema/activity.schema.json`). A report carries the tool name and the stated intent, never
  commands, paths, arguments or results. They are sent when the transport takes them;
  `reports.activity: false` turns them off. Oh My Pi asks the model for intents in the interactive
  terminal interface by default, so other modes report mostly tool names.

## [0.2.1] - 2026-11-27

### Fixed

- The `reply` tool is now among the tools sent to the model (`loadMode: "essential"`). Before,
  Oh My Pi left it out, so the model could not answer and the message waited for ever.
- No message is left waiting. A run that ends without a `reply` call sends the final text of the
  model as the reply (`replies.fromFinalText`, on by default), with secrets hidden. A stopped
  turn, a closed or switched session and an answer the service refuses are reported as a
  `failure`. Refused calls are tried again.

### Changed

- An aborted turn is now reported as a `failure`.

## [0.2.0] - 2026-11-27

### Added

- Failed turn report: when a run ends in a model error, each message it left unanswered is
  reported to the service (`failure` event, `ChannelAdapter.failure`, `service.paths.failures`,
  `schema/failure.schema.json`). `failures.includeReason` controls the error text, which is
  cleaned of known secret shapes.

### Fixed

- The state stays `working` while Oh My Pi retries a request, instead of turning `free` between
  attempts.

## [0.1.0] - 2026-11-27

### Changed

- Configuration errors name the unknown key, the allowed keys or values, and the allowed range.
  A configuration file that is a JSON array is refused.
- `package.json` publishes with `provenance` and public access, ships the changelog, and builds
  before packing.
- CI runs the pack check and a dependency audit; the release workflow has an opt-in npm publish job
  that uses trusted publishing.
- Oh My Pi types now come from the exact devDependency `@oh-my-pi/pi-coding-agent@19.2.1`; the
  hand-written declaration subset was removed.
- `attribution` is required on every message and has no configuration default. The example server
  sends `"user"`. The effect of each value in Oh My Pi is not verified; see docs/protocol.md,
  section 3.4.

### Fixed

- The Oh My Pi check gives the extension a valid configuration. Before, the extension disabled
  itself and the check never exercised it.
- The Oh My Pi check waits up to `OMP_E2E_TURN_TIMEOUT_MS` (default 600000 ms) for each turn, so a
  slow local model is not reported as a failure.

### Added

- `/channel-status` command: shows the transport in use and the optional `describe()` text of the
  adapter (`ChannelAdapter`, docs/protocol.md section 6).
- Initial alpha: extension for Oh My Pi with MCP push, an HTTP transport with leases and
  acknowledgements, a custom adapter module interface, a validated configuration file,
  `reply` tool, agent status reports, and interrupt and close handling.
- Integration protocol version 1 (`docs/protocol.md`) with JSON Schemas in `schema/`.
- Oh My Pi verification script (`npm run omp:e2e`), opt-in: needs `OMP_E2E=1` and a model.
- Example MCP server (`examples/mcp-server`), example configuration and example adapter module.
