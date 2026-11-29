# Growing the latest summary in a running chat

**Status**: Proposed, 2026-11-29 (job lcm-extend). Nothing here is built. Items are marked as in DESIGN.md: **[D]** the owner stated or confirmed it, **[P]** proposed here and not confirmed, **[O]** open. The only [D] items new to this document are the owner's words quoted in §0; every other [D] cited is an existing entry of DESIGN §8 and binding.

Scope: the running-chat case. A chat with summaries on keeps recent messages as written up to a maximum (default 20,000 tokens) and, past it, summarizes back down to a target (12,000). So each steady-state **round** has about 8,000 tokens to summarize. Two related changes are being made in another job, and this document builds on them: the backlog (older history caught up when summaries are switched on) uses 32,000-token chunks, and a running chat makes one level-1 summary per round instead of two 4,000-token ones. This document covers what happens after that: the latest level-1 summary is **remade over its range plus the new round** instead of a new small one being added, until it reaches the backlog's chunk size.

Terms used below:
- **Open summary:** the latest level-1 summary on a path, which the next round may still remake.
- **Sealed summary:** any other level-1 summary. It's never remade by growth (re-summarizing a stale one stays as built).
- **Seal size:** the most messages, in tokens, that one level-1 summary covers. Proposed default: the backlog's chunk size, 32,000.

---

## 0. What the owner asked

- **[D]** (owner, 2026-11-29) "Aside from resets, and chats that didn't have summaries enabled and are already long, which SHOULD work, this should also work in the other cases. The latest L1 summary can be remade with an extended context. Mikuswarm, which this is modelled on, does that to optimize summaries. Of course, the way this works exactly needs to be carefully designed to optimize cache usage and costs; we don't want to be wasteful. But making individual summaries of 4000 tokens IS wasteful."

Two inputs from a live test on the dev instance (2026-11-29, coordinator):
- A level-2 condensation of five level-1 summaries (messages #1–#33, Opus 5.5) came out at 980–1,015 tokens, about the combined length of the five it replaced. Condensation compressed almost nothing (§6).
- A summary that was written again shows one revision: the old text isn't recoverable in the app (§7).

---

## 1. What mikuswarm does

Read from the public mikuswarm source at `systemvi/master` `e5c9970a` (source files only).

**It doesn't remake level-1 summaries.** Its level-1 chunks are fixed: the indexer takes the oldest uncovered events until the running total reaches `leaf_input_tokens` (default 4,000) and enqueues one job (`src/summarization/indexer.ts:234-241`, `:264-273`; defaults `config/00-defaults.toml:926-928`: threshold 6,000, chunk 4,000, length 600). A level-1 summary, once written, is never extended.

**What it remakes is a level-2-or-higher parent**, and only under budget pressure. This is "absorb-and-regenerate" (`spec/SUMMARY-LAYER-BUDGET.md:88-99`, ARCHITECTURE §9b "Budget-driven eager condensation"):
- **When.** Only while the summary layer is over its maximum (an "episode", `indexer.ts:329-349`; off by default, `00-defaults.toml:442-448`), one job per pass, lowest level first, oldest run first (`indexer.ts:370-385`).
- **Never the newest.** "Live-edge guard: skip a run containing the timeline's newest summary" (`indexer.ts:475-476`). The freshest band is never absorbed (`SUMMARY-LAYER-BUDGET.md:190-193`).
- **What the request contains.** The parent P's *original children* plus the adjacent run's members, sorted by time (`indexer.ts:569-583`), stored as an explicit child list (`indexer.ts:600-611`). The worker loads exactly those (`src/summarization/worker-pool.ts:895-897`, `:936`), and the build renders only them as the layer, reading no timeline state (`src/context/builder.ts:432-433`). P's own text is not sent: "the regeneration re-reads the original children, never P's prose, so there is no paraphrase-of-paraphrase compounding at all" (`SUMMARY-LAYER-BUDGET.md:94-97`).
- **Size bound.** A parent may hold at most `eager_absorb_max_children` children, default 2 × fanout = 10 (`indexer.ts:354-357`, `:545-549`, `00-defaults.toml:940-945`). A full parent stops absorbing and the next run starts a new parent beside it. A guard requires the inputs to be worth at least twice the condensation target (`indexer.ts:550-560`).
- **The old summary.** When P′ lands, P and the absorbed run members are set to `superseded` in the same transaction (`src/storage/database.ts:6757-6782`). They stay stored and expandable, excluded from selection and search.
- **Cache.** The condensation request shares only the system prompt with the chat (its layer is just the children). Each job changes the layer and so the next session's prefix; the max/target band concentrates these rewrites into bursts (`SUMMARY-LAYER-BUDGET.md:121-126`, `:247-250`).

So the owner's premise is half right. Mikuswarm does remake a summary over a wider range, re-reading the original material and superseding the old one, but it does this one level up and never for the newest summary. Dreamspan already has the same mechanism for condensations (ARCHITECTURE §16 "Condensation, absorption and stale summaries": budget absorption re-reads the parent's own parts). What follows applies mikuswarm's principle (re-read the originals, supersede, bound the size) to the newest level-1 summary, which mikuswarm leaves alone.

---

## 2. Trigger and size

- **[P] One rule per round.** When a round is planned (the planner's existing trigger: uncovered recent tokens past the midpoint of target and maximum), take the round's new messages, R. If the path's newest level-1 summary is open and its range plus R is at most the seal size, the round's job **remakes** it over its range plus R. Otherwise the open summary is sealed (nothing is written; it just stops being open) and the round's job is an ordinary new level-1 summary over R, which becomes the new open summary.
- **[P] Open, exactly.** The newest level-1 summary whose chain ends right where the path's uncovered messages begin, and which is: generated (not the user's text, not imported), fresh or stale only through an edit or swipe in its own range (§5), not a part of any condensation, and not followed by a branch point with two or more live children inside the new round (§5). Being open is worked out from these facts when planning; it isn't stored.
- **[P] Seal size.** Default 32,000 tokens, the same as the backlog's chunk, so a sealed level-1 summary from a running chat and one from a backlog have the same shape. At the owner's defaults that's four rounds: 8k, 16k, 24k, 32k, then a new open summary starts. A remake that would pass the seal size seals instead. The 128-message bound on a chunk (ARCHITECTURE §16 planner) has to rise with the backlog's 32k chunks; whatever that job sets applies here too.
- **[P] Length.** A sealed summary is as long as a backlog chunk's summary (proposed 2,000 tokens, about 1,500 words; the backlog job decides the number and this one follows it). An open summary is asked for its share: length × its range ÷ seal size, at least 500. At the defaults: 500, 1,000, 1,500, 2,000 tokens.
- **[P] Ending a chat or turning growth off** needs nothing: an open summary is a normal summary.
- **[P] Over the maximum.** If a send arrives over the maximum while a remake is running, it waits for it as for any summary job (use / wait / omit, built). A remake that misses the deadline leaves the old version and raw messages as they are, and the send proceeds as it does today.

---

## 3. The summarization request

Numbers in this section are input-token equivalents: an uncached input token costs 1; a cache read, a cache write and an output token cost their provider's multiples (§3.4). They're estimates from the assembler's 4-characters-a-token rule.

### 3.1 The options

- **(a) Remake from the messages [P, recommended].** The request is the chat's normal summary request cut where the open summary starts: preset prefix, then the sealed summaries as continuity, then all the open summary's messages plus R as the chat sends them, then the instruction naming the whole range ("Summarize only the N chat messages after the last summary, from the one beginning … to the one beginning …", the built summaryscope wording, unchanged). The old version isn't sent. Each version is a single pass over the real messages, as in mikuswarm's absorb.
- **(b) Extend the previous version.** The request is today's request shape exactly: prefix, the whole layer including the open summary's current text, then R, then an instruction to rewrite the last summary so it also covers R. It's the cheapest request, since it is a prefix of the reply the chat just sent. But every version rewrites the previous version's prose: up to three rewrites of a rewrite before sealing, the paraphrase-of-paraphrase drift mikuswarm rejected (`SUMMARY-LAYER-BUDGET.md:66-73`, `:94-97`). Early details blur or merge, and a mistake in one version is copied into the next. It also can't fix a stale version (an edited message inside its range), since the old prose describes the old text.
- **(c) Append.** Ask only for a paragraph about R and add it to the open summary's text. Output is small and the open summary's earlier bytes stay the same, but it's two small summaries printed as one: none of the quality the owner asked for. Rejected [P].
- **(d) Small summaries, one raw pass at the seal.** Keep one summary per round, and when four have gathered, replace them with one summary from the 32k of messages (mikuswarm's absorb moved down a level). It throws away four small summaries every time, and it isn't cheaper than (a): on providers with automatic caching (a) reads the earlier rounds' messages from its own previous request, while (d)'s single pass reads none of them (§3.4: 166k against 188k on Anthropic, 171k against 164k on OpenAI). Rejected [P].

### 3.2 Where the cache is

What each request can read from a cache, per provider:

| | Reply between rounds | Remake (a) | Extend (b) |
|---|---|---|---|
| Preset prefix | read | read | read |
| Sealed summaries | read | read (needs (b′), §4.2) | read |
| Open summary's text | read | not sent | read |
| Open summary's messages | not sent | Anthropic 5 min: uncached. Anthropic 1 hour: read from the previous remake. OpenAI, DeepSeek: read from the previous remake | not sent |
| The new round R | read | uncached (it follows other messages than in the reply) | Anthropic: uncached. OpenAI, DeepSeek: read (a prefix of the reply) |

- **Anthropic (explicit markers, lookback of about 20 blocks).** Markers on (a)'s request: the prefix and the sealed summaries' end, both written by every reply (§4.2), so both are reads. Rounds are longer than five minutes, so with the 5-minute lifetime the open summary's messages are sent uncached every time; no marker is put on them. With a 1-hour lifetime on the connection, a marker goes after the messages, so the next remake reads them. Anthropic requires longer lifetimes before shorter ones in a request, so this only applies when the chat's own lifetime is an hour, not as a summary-only setting.
- **OpenAI and DeepSeek (automatic prefix caching).** Nothing to place. Each remake's request starts with the previous remake's request minus its instruction, so the earlier rounds' messages are reads while the provider keeps them (GPT-5.6 and later at least 30 minutes; DeepSeek hours to days; older OpenAI models 5–10 minutes, then uncached). The chat's `prompt_cache_key` is reused, as it is today.
- **Bedrock (Anthropic models; no lookback).** A read needs a marker at exactly the earlier position. The sealed summaries' end sits at the same position for the open summary's whole life, so it's an exact repeat and a read. Otherwise as Anthropic with 5 minutes.
- **OpenRouter** follows its upstream (Anthropic's layout for `anthropic/claude*`, automatic otherwise), as built.

### 3.3 The worked chat

Owner defaults: recent messages 12,000/20,000, summary block 14,000/18,000. Messages of about 250 tokens, so a round of 8,000 tokens is 32 messages (16 exchanges). Preset and cards 6,000 tokens. The summary block before the new material is about 13,000 tokens. The instruction is 300. After a landing the reply's history is about 12,000 tokens. Lengths: 600 per summary for the current 4k chunks and for one-per-round; 500 / 1,000 / 1,500 / 2,000 for a growing summary. Condensation every five level-1 summaries: 1.6 per 32k of story today, 0.8 with one per round, 0.2 with 32k summaries.

What happens over five rounds with (a), at Anthropic, 5-minute lifetime:

| Round | The summary job sends | It writes | The first reply after it lands rewrites |
|---|---|---|---|
| 1 (messages 1–32 of the stretch) | prefix + sealed (read 19k), messages 1–32 (8k uncached) | S, 500 tokens, open | S (500) + history (12k) |
| 2 (33–64) | read 19k, messages 1–64 (16k uncached) | S′, 1,000, over 1–64 | S′ (1,000) + history |
| 3 (65–96) | read 19k, 1–96 (24k uncached) | S″, 1,500 | S″ + history |
| 4 (97–128) | read 19k, 1–128 (32k uncached) | S‴, 2,000, sealed by size | S‴ + history |
| 5 (129–160) | read 19k (S‴ now among the sealed), 129–160 (8k) | T, 500, open | S‴ once more at its new marker (2,000) + T + history |

Between rounds every reply sends the current version and the raw messages after it, and reads everything up to its history marker, as now (§4.1).

### 3.4 Cost per 32,000 tokens of story

Four rounds, everything counted: the summary requests, the first reply after each landing, condensations and the reply rewrite each condensation causes. Multiples: Anthropic Opus/Sonnet 5.5 read 0.05, write 1.25 (5 min) or 2 (1 hour), output 5; OpenAI GPT-5.6 and later read 0.1, write 1.25, output 8; DeepSeek read 0.033, no write premium, output taken as 2. In thousands of input-token equivalents:

| | Today (4k chunks) | One per round (8k) | (a) remake from messages | (b) extend the old version |
|---|---:|---:|---:|---:|
| Anthropic, 5 min | 183 | 136 | 188 | 143 |
| Anthropic, 1 hour | 246 | 185 | 218 | 190 |
| OpenAI GPT-5.6+ | 202 | 122 | 164 | 132 |
| DeepSeek | 126 | 79 | 101 | 77 |

Where it goes, Anthropic 5 minutes:
- **Summary requests:** today 69, one per round 49, (a) 110, (b) 66. (a) resends 8k + 16k + 24k + 32k = 80k of messages over a summary's life, against 32k for one per round; (b) and one per round send each message once.
- **First replies after landings:** 63–69 for all four. Nearly all of it is the history rewrite (12k × 1.25 per landing), which happens whatever the summaries do, because the history's start moves.
- **Condensations:** today 13 for the requests plus 36 for the reply rewrites they cause; (a) and (b) 4 + 5. Fewer, larger level-1 summaries condense a fifth as often as one per round, and each condensation that lands between rounds costs the next reply a full history rewrite (about 20k).

So:
- **(a) costs about 35–40% more than one summary per round.** It costs about the same as today on Anthropic with 5 minutes (188 against 183), and less than today on OpenAI (164 against 202) and DeepSeek (101 against 126). The extra is the resent messages, quadratic in the number of steps to the seal: sealing at 24,000 instead of 32,000 would send 48k instead of 80k.
- **(b) costs within 5–10% of one per round** and less than today everywhere, but drifts (§3.1).
- **Output** is a small part of either: (a) and (b) write 5,000 tokens per 32k of story (500 + 1,000 + 1,500 + 2,000), against 2,400 for one per round and 4,800 today.

**[O] Owner decision 1: remake from the messages (a) or extend the old version (b).** *Recommendation:* (a). It's the quality the owner asked for ("to optimize summaries"), mikuswarm's own rule, it repairs edits inside the range for free (§5), and its cost is today's cost or less. (b) is the cheaper fallback if the extra 35–40% over one-per-round matters more than drift.

---

## 4. The reply's context while a summary grows

### 4.1 What a reply sends between rounds

- **[P] The current version, not raw messages.** Until a remake lands, replies send the open summary as it is and the raw messages after its range, exactly as for any summary. Sending the open summary's messages raw instead would undo the summarizing (they'd take the recent window's room) and change nothing about the cache.
- **[P] One change per round.** The new version and the cursor move land in the same step, as a batch does today (a batch's summaries become selectable together, ARCHITECTURE §16). The cursor moving already rewrites the reply's history after the summary block, so replacing the open summary at that moment adds only its own text to the rewrite.

### 4.2 Keeping the earlier summaries cached

- **[D]** Summaries are separate blocks placed like the chat history, so a new summary never invalidates the ones before it (DESIGN §8, owner 2026-10-28). Remaking the open summary keeps this: the summaries before it are unchanged bytes. But the open block itself changes, and everything after it is rewritten from there.
- **[P] Marker (b′).** While the last summary is open, the summary block's marker (b) moves from the end of the block to the end of the last sealed summary. It replaces (b), so the marker count doesn't change (Anthropic's four: history, prefix, older-tier split, block). Every reply then refreshes the cache entry ending at the sealed summaries, and the landing reads it and writes only the new version and the history. Without (b′), the entry ending before the open summary is never marked and expires, so each landing rewrites back to the older-tier split: the up to four sealed level-1 summaries in front of the open one (up to 8,000 tokens at 1.25, about 10k a round).
- **What it costs.** At each landing, the open summary's new text is written (500–2,000 tokens, 1,250 on average) where one per round writes a new 600-token summary: about 650 × 1.25 ≈ 0.8k more per round, about 1% of the landing's history write. Once per summary's life, the round after it seals writes it again at its new marker position (2,000 × 1.25 = 2.5k).
- **Bedrock** uses (b′) as an exact repeat (§3.2). **Automatic caches** need nothing: the longest common prefix ends at the sealed summaries anyway.
- **[P] Related, cheaper for every option: land condensations with the next cursor move.** A condensation that lands between rounds changes the block and costs the next reply a full history rewrite (about 20k equivalents; 36k per 32k of story today). Holding a finished condensation until the next landing (or using it at once while the block is over its maximum) removes that cost. It's independent of growing summaries and can be built first.

---

## 5. Condensation, freshness, edits, branches and failures

- **[P] An open summary is never a part of a condensation.** It's left out of the condensation pool, out of budget absorption, and out of a new level's runs, like mikuswarm's live-edge guard. So "a remade summary that's already condensed" can't happen: a summary is condensed only once sealed, and a sealed summary is never grown. A rerun request on a sealed summary stays as built.
- **[P] The remake is a new summary row.** It has its own inputs and lineage, like any level-1 summary (summary rows and inputs are immutable, ARCHITECTURE §16). It records the summary it grew from (`extends_summary_id`, for the panel, §7). The old version isn't marked superseded. Selection prefers, among fresh level-1 summaries starting at the same message and ending on the path, the one reaching furthest. Snapshots pin the version they used, so replays and the inspector are unchanged.
- **[P] Edits and swipes inside the range.** An edit or swipe inside the open summary's range makes it stale, as now. Its re-summarizing (with the next reply, never from the edit itself, DESIGN §8.1 [D]) is a remake: over its range, plus the next round's messages if a round is due. With (a) that's the same request as an ordinary remake, so the stale version is repaired at no extra cost when a round is due. A swipe back makes the old version fresh again with no request, as built.
- **[P] A summary the user edited stops growing.** It's sealed: their text stays (the built rule: a hand-written summary is never replaced automatically), and the next round starts a new open summary.
- **[P] Branches.** A remake on one branch never changes another's summaries. The remake's range ends on the branch where it was made, so the new version is on that branch's path only; other branches through the same messages keep the version they had, since nothing is superseded. Each branch grows its own from there. Following the built rule that chunks end at branch points (LCM §2.1), the open summary is sealed when the new round would cross a message with two or more live children, so the shared stretch keeps one sealed summary both branches use. Per-fork choices and per-view summaries (summaries kept per view, ARCHITECTURE §3) each grow their own open summary, inside their own fork or view.
- **[P] Failures.** A remake that fails after its retries and the fallback model leaves the old version in use: its messages stay covered, and nothing is lost. The planner then seals the old version and plans the round's messages as an ordinary new summary, which follows the built failure rules (a failed row, raw messages kept while they fit, Retry). The failed remake is a failed row in the Summaries tab with Retry, which retries it as a remake. It doesn't hold the old version's range from the planner.
- **[P] Cut short.** A remake that stops at its output limit isn't used: its text would end early and so drop the newest events, the very ones it was made for, while the old version is complete. It's kept as a failed attempt; the remake retries once, then is handled as a failure (above). An ordinary new summary that's cut short stays as built.
- **[P] Refusals** follow the built rules: never saved, retried, then the fallback model, then a failure as above.

---

## 6. How condensation sizes its output

The dev test: five level-1 summaries of messages #1–#33 condensed to 980–1,015 tokens, about the five's combined length. Today a condensation asks for a fixed target (800 tokens, 600 words) whatever its parts add up to. Early in a chat the parts are short, so the target was larger than the input and the model filled it. With larger level-1 summaries the opposite happens: five sealed 2,000-token summaries squeezed into 800 tokens lose too much.

- **[P] A ratio with a cap.** A condensation asks for one third of its parts' combined length, at most a sixth of the summary block's target (2,333 tokens at the default 14,000), and at least the sealed level-1 length (2,000), so a higher level is never shorter than one summary below it. Five sealed 2,000-token summaries (10,000) give 2,333. Five of those (11,667) give 2,333 again: higher levels cover more story in the same room, which is the point of the levels.
- **[P] Only when it's worth it.** A run is condensed only when its parts add up to at least twice what the condensation would write (the guard budget absorption already has, and mikuswarm's `indexer.ts:550-560`). The dev test's run (about 1,000 tokens) waits for more parts (up to twice the fanout, as absorption allows) instead of being rewritten at the same size.
- **[P] Checked.** A condensation that comes back longer than two thirds of its parts is retried once with its actual length named in the instruction, then used. It always counts against the block either way.
- **How it fits the summary block's target and maximum (built, unchanged).** The pair decides *when* condensation runs: below the target only ordinary fanout condensation; above the maximum, budget absorption and new levels until the block is back at the target. The ratio and cap decide *how much* each condensation writes, and the cap keeps any one condensation to a share of the block. At the defaults, a typical block holds the open summary (500–2,000), two or three sealed level-1 summaries (4,000–6,000), two or three level-2 summaries (4,700–7,000) and a few higher ones: about the 14,000 target. When all levels are full at once it passes the 18,000 maximum, and the built budget absorption brings it back.
- **[O] Owner decision 2: the ratio (one third) and the cap (a sixth of the block's target).** These replace the hidden fixed condensation target (800). *Recommendation:* as proposed, kept out of the settings UI like the fanout.

---

## 7. Keeping old versions recoverable

The Revisions list shows the revisions of one summary row, and a summary written again is a new row, so Revisions stays at 1 and the old text can't be seen in the app. It isn't lost: summary rows and revisions are never deleted ("Nothing lost", LCM §4 invariant 4), and old contexts replay from them.

- **[P] Keep every version, and show them.** A grown summary's panel lists its **earlier versions**: the rows it grew from (through `extends_summary_id`) and earlier rows over the same range (re-summarized ones), newest first, each with its range ("Messages 1–96, 1,500 tokens") and when it was written. Each can be read and copied. Storing them costs almost nothing: the four versions of a sealed summary are about 5,000 tokens of text.
- **[P] "Use this version"** only for a version over the same messages (a re-summarized one), through the built per-fork summary choice. Using an earlier, shorter version of a grown summary would move the cursor back and bring raw messages into the context; that's left out.
- **[O] Owner decision 3:** keep the previous versions viewable as above. *Recommendation:* yes. A remake replaces text the user may have read, and "Nothing is ever lost" (OVERVIEW) means they can find it again.

---

## 8. Settings

- **[P] One new setting**, in Advanced beside chunk size and summary length (DESIGN §8 [D] puts those under Advanced): **"Largest summary"**, the most messages one summary covers, in tokens. Default 32,000 (the backlog's chunk). Explanation: "Each new summary grows with the story until it covers this much, instead of starting a new one every few messages. Larger summaries read better and need condensing less often, but each regrowth sends its messages again." Set to the chunk size or below, it turns growth off: one summary per round. Per chat over the account default, like the other sizes.
- **[P] "Summary length" means the full summary's length**, default 2,000 (from 600, matching the backlog's chunk summaries). Its explanation: "How long a summary is once it covers the largest range; a growing one is shorter in proportion." Chats holding a copy of the old default move with a migration, as `0051_lcm_new_defaults` did for the sizes; a length the user set stays.
- **[P] Nothing else.** The method (§3, owner decision 1), the marker (§4.2) and the condensation ratio (§6) are not settings.

---

## 9. Migration and rollout

- **[P] Existing summaries keep working unchanged.** No summary row is rewritten. A nullable `extends_summary_id` is added to summary rows and summary jobs; old rows have none.
- **[P] The first round after the update** may grow a chat's newest existing level-1 summary, if it's open by §2's rules (generated, not condensed, under the seal size). With (a), that remake re-reads its 4,000 tokens of messages once. Older small summaries stay as they are and condense as they do today.
- **[P] Marker (b′)** changes the reply's request layout, so it bumps the assembler semantics version. Each chat with summaries rewrites its summary block's cache once, on its first reply after the update. Snapshots from before replay with their own pins.
- **[P] Order.** After the other job's one-summary-per-round and 32k backlog chunks, since this builds on both: (1) land condensations with the next cursor move (§4.2), which helps every option; (2) condensation sizing (§6); (3) marker (b′); (4) growing the open summary, with the setting; (5) earlier versions in the panel. Each moves its part into ARCHITECTURE.md §16 when built.
- **Tests [P].** In the LCM model test: growth steps (a round remakes, seals at the size, starts anew), edits and swipes inside an open range, a branch made inside or at the end of an open range (the other branch's summary unchanged), failed and cut-short remakes (the old version stays). Invariants 1–9 stay. A summary request compared message by message with the live one through the sealed summaries. The cache simulator (`test/support/cacheStudy.ts`) gets growing summaries and checks §3.4's comparison and that (b′) holds a read at every landing.

---

## 10. Existing decisions this touches

All DESIGN §8 [D] entries stay binding. The ones to recheck with the owner:
- **"Summarizing must hit the chat's cache prefix"** (owner, 2026-10-27). (a) reads the preset prefix and every summary before the open one from the chat's cache, but the open summary's messages aren't in the chat's cache (replies send its summary instead), so they're uncached on Anthropic with 5 minutes. Owner decision 1 is the trade.
- **Summaries as separate blocks, a new one never invalidating those before it** (owner, 2026-10-28). Kept (§4.2), but the latest block now changes each round, which costs its own text at each landing.
- **The settings list** (owner confirmed 2026-10-27: "under Advanced: chunk size and summary length"). One Advanced setting is added and summary length changes meaning (§8).
- **Default sizes** (owner, 2026-10-28). Unchanged; the round size follows from them.

## 11. Questions for the owner

1. Remake from the messages (a), or extend the old version (b)? *Recommendation:* (a) (§3.4).
2. Condensation sizes by ratio (one third of its parts, at most a sixth of the block's target, only when worth twice its output) instead of a fixed 800? *Recommendation:* yes (§6).
3. Keep earlier versions of a grown summary viewable in the panel? *Recommendation:* yes (§7).
