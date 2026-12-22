# Story maps for agents

A story can have maps: a grid with walls, doors, props and tokens that the Game Master draws and the player sees. This page describes the tools an agent makes and changes them with. The same item format, with worked calls, is what an agent gets from `read_board` with `help: true`.

## Which modes have them

| Mode | Who has the map tools |
| --- | --- |
| Plain chat and the other built-in workflows | Nobody. Their requests don't grow. |
| Game Master workflows (with and without the Illustrator) | The Game Master stage. The Writer after it has no tools and is told in a line what changed on the map. |
| Research Game Master | The Game Master's reply itself. |
| Your own workflow | Each stage whose tools include `read_board`, `edit_board`, `preview_board` or `query_board`. |

A map is only worth its upkeep when positions matter to play, and the Game Master is told so. While a map is shown, each request of a stage with the map tools ends with a reminder of its name. The reminder says nothing of what is on the map, and other stages don't get it.

## The four tools

| Tool | What it does |
| --- | --- |
| `read_board` | Lists the maps, gives the current revision, and describes one map's items, 80 at a time. `items: ["door"]` gives those exactly; `help: true` explains the format. |
| `edit_board` | Makes or changes one map in a single batch, and shows it, puts it away or deletes it. Needs the current revision. |
| `preview_board` | Shows a map as a picture, saved or with changes that aren't saved yet. Changes come back as a draft reference. |
| `query_board` | Measures the straight distance between two places, what blocks sight, and the shortest route. It knows no game rules: speed and cover are the agent's to decide. |

### Positions

Positions are `[x, y]` in cells from the top left: `[0,0]` is A1 and `[2,3]` is C4. A position is the middle of its cell, and fractions are allowed. A `rect` starts at the top-left corner of its cell.

Token labels appear next to their pieces. Labels on walls, props and other shapes identify them on selection. Place a `text` item to print an annotation directly on the map.

### Make a map and show it

```json
{
  "revision": "",
  "board": "chapel",
  "set": { "name": "Ruined chapel", "width": 14, "height": 10 },
  "put": [
    { "id": "nave", "kind": "rect", "x": 2, "y": 1, "width": 10, "height": 8, "fill": "#6d7067" },
    { "id": "north", "kind": "wall", "points": [[2, 1], [11, 1], [11, 8]] },
    { "id": "south", "kind": "wall", "points": [[2, 1], [2, 8], [11, 8]] },
    { "id": "door", "kind": "door", "x": 6, "y": 8, "label": "Oak door" },
    { "id": "altar", "kind": "prop", "mark": "altar", "x": 6, "y": 2 },
    { "id": "mira", "kind": "token", "x": 6, "y": 9, "label": "Mira", "fill": "#7aa2f7" },
    { "id": "guard", "kind": "token", "x": 9, "y": 3, "label": "Guard", "hidden": true }
  ],
  "active": true
}
```

The revision is `""` before the story's first map. A new map stays unseen until `active` is true. `edit_board` answers with the next revision.

### Change it on a later turn

Give only what changes. A batch is made whole or not at all.

```json
{
  "revision": "…from read_board…",
  "patch": [
    { "id": "door", "open": true },
    { "id": "mira", "y": 6 },
    { "id": "guard", "x": 8 }
  ]
}
```

- `set` changes the map's own fields, such as `name`, `theme`, `scale` or `background`.
- `put` adds whole items, or replaces those with the same id.
- `patch` changes fields of items that are there; `null` clears one, so `{"id": "guard", "hidden": null}` reveals the guard.
- `drop` takes items off by id.

If the maps changed since the revision, for example because you moved a token yourself, nothing is saved. The agent is told to look again.

### Look before the player does

`preview_board` takes the same `set`, `put`, `patch` and `drop`. It saves nothing and answers with a reference:

```json
{ "revision": "…", "draft": "draft-0123456789abcdef0123", "active": true }
```

Given to `edit_board`, the reference saves exactly what was previewed, without sending the map again. If the saved map changed in the meantime, the draft is refused. A draft can be used in the reply that made it, also after Resume, and not in a later one.

The picture shows the player's view unless `view` is `"gm"`. A model that can't see pictures gets the positions as text instead.

### Measure

```json
{ "from": "mira", "to": "G7" }
```

On the map above, before the door is opened, this answers that G7 is 15 ft away in a straight line and that the oak door blocks sight. `from` and `to` take an item id, a cell or `[x, y]`. Hidden items count, unless `view` is `"player"`.

### Pictures

A background, prop or token can have a `mediaId`. The built-in Game Masters have two tools to find one:

- `list_assets` lists the images attached to recent messages, the backgrounds and saved images of the chat, your own backgrounds, and the characters' card images.
- `inspect_image` shows one to a model with vision.

To let the Game Master make art as well, bind an image model: choose **Tools** by the message box, open the **Image tools** slot and add one or more under **Image models**. It is optional in both TTRPG workflows with a Game Master, and `generate_image` is offered only when an image model is bound. TTRPG + Illustrated needs the slot for its Illustrator anyway, and its Game Master uses the same one. The slot is shared by all built-in workflows, and image servers (MCP) bound to it are offered to the Game Master too. In your own workflow, add an `images` tool slot to the stage that has the map tools, and `list_assets` and `inspect_image` to its tools.

A Game Master's requests don't carry the list of the story's images on each turn, as an Illustrator's do. It asks for the list when a map needs art.

Preview the map with its grid and adjust the background's `x`, `y`, `width` and `height` until walls and doors line up.

### What is drawn over what

The order is fixed: background, floor shapes (`rect`, `circle`, `polygon` and `line`), grid, walls, doors, props, text, tokens. Only among items of one of these groups does their order in the list count, so put the largest floor shape first.

## What is hidden

- The player can read the map's name and summary, and the label and detail of every item that isn't hidden. Secrets belong only on hidden items.
- `hidden: true` keeps an item off the player's map. It can't hide something painted in a background picture.
- The Writer is told what the player can see of a change, such as “Oak door at G9 opened; Mira moved G10 → G7.” Changes to hidden items aren't handed on, and steps in the chat don't show ids.
- What a stage read, previewed or measured on a map is never handed on, even when it names the call in `include_call_ids`. The same goes for a script that used a map tool. The stage is told to put what the Writer needs in its brief.
- A character that replies from its own knowledge sees only the shown map, without hidden items, and can't change it.

## In scripts

With JavaScript tool calls on, a stage can do all of this in one script:

```js
const made = await tools.preview_board({ board: "chapel", set, put })
showImage(made.images[0].handle)
const { data } = await tools.read_board({})
const saved = await tools.edit_board({ revision: data.revision, draft: made.data.draft, active: true })
const way = await tools.query_board({ from: "mira", to: [6, 6] })
return { blockers: way.data.blockers, change: saved.data.change }
```

`set` and `put` are those of the map above. Without vision `made.images` is absent, so leave out `showImage`.

## Leaving a map to the story helper

No built-in workflow does this. To allow it, add `ask_helper` to the tools of a stage that has the map tools. The helper can then draw and check a map in its own context and report a draft reference, which the stage saves with `edit_board`. The stage never carries the drawing or its pictures, and the helper can't change the story's maps. If the helper reaches its limit, fails or forgets the reference, its result still gives the last draft it previewed. Pick a model with vision for the helper if it should look at the picture.
