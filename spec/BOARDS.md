# Story boards and maps

**Status — Obsolete, implemented 2026-12-22.** See [Story maps in the architecture](../ARCHITECTURE.md#19-story-maps), [playing on a map](../docs/GUIDE.md#play-on-a-map) and [the map tools](../docs/BOARD-TOOLS.md).

The player needs a persistent map beside play. A DM should be able to make one from code, use a supplied image, check the alignment visually and run an encounter across turns. These were requested. The specific controls, formats and limits below are implementation choices.

The implementation uses a square grid that can be hidden, a shared vector illustrator, a map library on the story branch and a single active scene. A measured route defaults to four directions. The editor keeps one unfinished new map per branch and a separate draft for each saved map. Map changes follow the selected reply. Chat exports, imports and chat merges do not transfer the maps. Verification uses synthetic chats and scripted providers. How often a particular model chooses to prepare or update a map in ordinary play remains unmeasured.

## A playable encounter

A party approaches a ruined chapel. The GM prepares a board named Chapel, without switching away from the travel map. One script lays out a stone nave, columns, an altar and a closed door, places two heroes and a hidden guard, checks a path and asks to see the player view. It adjusts the door, then activates the board. The Writer tells the story without receiving the preparation trace. No mapmaker runs on ordinary turns.

The player opens the map above the composer. They can look around, select a hero and the far side of the door, and put that destination or a measured route in a message. The player chooses when to send. The GM can resolve movement, a roll, opening the door and revealing the guard with its normal tools. The scene updates in open tabs. Reload keeps it. Changing the reply's swipe or taking a different branch shows the corresponding map. A city or travel map works without a visible grid.

## Coordinates and artwork

- Each story branch may have several named boards, at most one active. A prepared board stays offstage until selected. Deactivate without deleting it. Keep board ids and object ids stable over moves. Allow a new revision to be based on a saved board. Use the same positions and units for the player, script queries and image previews.
- Origin is the top left. x increases right, y down. Cell [0,0] is A1. Positions of point features and tokens are cell centres, so [2,3] is drawn at (2.5,3.5). Integer cells cover the grid, with fractional placements for free layouts. Rectangles start at their top-left edge and count whole cells by width and height. Lines and polygons connect centres. World bounds are fixed regardless of the image. A square grid can be hidden or shown. The scale is in story units per cell. Use straight, four-way and eight-way measurements as appropriate. A board supplies geometry, leaving game rules to the DM.
- Combine a map image and declarative layers of floor, ink, props, annotations and tokens. Background placement is in board units with optional rotation about the image centre. Accept only usable story media, including player imports and generated images. Align an existing picture by shifting and scaling it under a numbered grid. A procedural map works without an image provider. Basic primitives, a small illustrated symbol set, textures, styled strokes, labels, tokens with initials or portraits, and saved JS functions let agents reuse designs. No executable image markup, remote URLs, client scripts or custom shaders.
- A single source of geometry drives rendering and movement or sight tests. Doors can open. Make movement and sight blocking independent. Provide a bounded shortest path around obstacles, distances and line-of-sight queries with blocker ids. No diagonal corner cutting. Keep the results useful to a script. No mandatory game system, turn scheduler, terrain cost model or rules for attacks.
- Hidden objects never appear on the player map, in its labels, hit targets, navigation, references or player previews. The owner can explicitly enter a spoiler view to inspect or edit them. A public path or measurement must use public geometry. Hidden flags are for play on the owner's account, like DM notes. They cannot hide marks already painted into a background. There is no separate multiplayer account model.

## Agent workflow

- Supply story tools for compact board reads, structured inspection, editing, geometry queries and rendered previews. Make them usable directly and in both script modes. Include them in a built-in GM workflow and leave ordinary chats and the plain Writer alone. Preserve the existing per-stage tool choices. No unconditional research, background polling by a model, or image sent on every turn.
- The agent can prepare an inactive board, replace an image, adjust origin, scale and rotation, draw and change features in batches, move tokens, open doors, reveal objects and switch boards. A short change should only require the changed objects and the board's revision. Read an exact revision before editing. Reject stale actions with a useful conflict. Stable receipts make retry safe. Tell the next stage only what the workflow chooses and a concise account of visible changes.
- Map preparation can be delegated on demand. A read-only story helper can prepare and preview a candidate in its own context and return a reference. Only a permitted parent can adopt it. Keep the reference scoped to the task or turn and avoid putting a large drawing through the parent model. A stage with write access can also prepare an inactive board for a later turn. No new scheduler or automatic stage is required.
- Preview a candidate before publishing or inspect a saved board. The vision path uses the same drawing and optional grid as the player, with a choice of player or GM view. Return an image through Dreamspan's image result path so JS can call showImage. Text-only agents get coordinates and useful status. Support authoring an image with the existing image tools and using it as a base, as well as importing or reusing an existing map. Document representative calls and the coordinate convention for tool discovery.

## State and recovery

- The server owns board state at the displayed story position. Use the existing branch and version machinery. Bind agent writes to their actual generating swipe, including current-turn reads, interruption and Resume. Keep user edits on their own branch. Reconcile concurrent tabs using revision checks. Keep hidden maps out of automatic model context. Never copy a board into every prompt, cast or change notification. The UI can request it on demand. Validate ownership and availability of every referenced image, including images from previous turns. Keep referenced media alive. Bound document size, shapes, coordinates, image work and search work. Reject invalid changes atomically.
- An edit is one transaction. Follow the normal state and receipt rules, including swipe/branch recovery, Undo where supported, and client notifications. No DB work on the main thread. Avoid migration churn unless storage needs it. Restrict changes to story chats. A Workshop can still author reusable functions. Files from an export or import cannot grant tool access.

## Player interface

The UI lives in the story, beside the HUD. With no active board it stays out of the way. A story action always opens the map library, including before the first map exists. The active button shows the scene name. The desktop workspace can remain open alongside chat or expand, with a full-width phone view. The main surface is the map. A compact toolbar provides selection, pan and zoom, fit, coordinates, route measurement and authoring. Support pointer, touch and keyboard use. Keep the location and distance visible as the player works. A reference inserts readable text in the composer without sending or losing the existing draft.

Separate looking from editing. The owner can create, switch and put away scenes, import a background, align it, place and edit objects, and reveal hidden pieces deliberately. Keep draft changes until saved or discarded, handle conflicts without overwriting an incoming turn, and let the user undo a change. Use existing theme controls for the interface. Map pigments belong to the artwork and remain consistent in the agent preview.

## Delivery and evidence

1. Shared geometry, board documents, validation, illustration and spatial queries. Test paths, blockers, disclosure, coordinates and size limits.
2. Versioned storage, media, RPC and live updates. Test two users with synthetic data, competing writes, forks, swipes and replay.
3. Story tools, JS, preview and delegation. Use a scripted provider with a real GM turn, preview, roll, changes and a subsequent turn. Verify text-only and vision behavior.
4. Player workspace and authoring. Verify an actual encounter, desktop and phone layouts, input, persistence and updates through the real client. Independent reviews check the implementation against the same encounter. Document the shipped behavior and limitations in the architecture and user guide.

The earlier [JavaScript work](JAVASCRIPT.md) supplies code execution and reusable functions. This feature adds their map destination.
