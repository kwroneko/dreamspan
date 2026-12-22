// What `read_board` answers with help: true: every field of a map and worked calls. Kept out of the
// tools' definitions, which every request of a stage carries. docs/BOARD-TOOLS.md says it for people.

/** `edit_board`'s arguments for a new map, as the help shows them; boardEdits.test.ts makes it. */
export const BOARD_EXAMPLE = {
  revision: "",
  board: "chapel",
  set: { name: "Ruined chapel", width: 14, height: 10 },
  put: [
    { id: "nave", kind: "rect", x: 2, y: 1, width: 10, height: 8, fill: "#6d7067" },
    {
      id: "north",
      kind: "wall",
      points: [
        [2, 1],
        [11, 1],
        [11, 8]
      ]
    },
    {
      id: "south",
      kind: "wall",
      points: [
        [2, 1],
        [2, 8],
        [11, 8]
      ]
    },
    { id: "door", kind: "door", x: 6, y: 8, label: "Oak door" },
    { id: "altar", kind: "prop", mark: "altar", x: 6, y: 2 },
    { id: "mira", kind: "token", x: 6, y: 9, label: "Mira", fill: "#7aa2f7" },
    { id: "guard", kind: "token", x: 9, y: 3, label: "Guard", hidden: true }
  ],
  active: true
}

export const BOARD_HELP = `How to make and change a map.

Positions are cells [x,y] from the top left: x goes right, y down. [0,0] is A1, [2,3] is C4. A position is the middle of its cell; fractions are fine. A rect starts at the top-left corner of cell x,y and covers width × height cells.

Map fields (set): name, width and height (1 to 256 cells), scale (story units per cell, 5), unit ("ft"), grid (true), theme (stone, parchment, forest, night), summary, background {mediaId, x, y, width, height, rotation, opacity}. A background covers the map unless placed; its x, y, width and height are in cells, and its rotation is in degrees around its middle.

Items have an id you choose and a kind. Keep ids when things move. The map is drawn in this order: background, floor shapes (rect, circle, polygon and line, in the order of the items), grid, walls, doors, props, text, tokens. So among floor shapes put the largest first.
- rect: x, y, width, height. circle: x, y, radius. line, wall: points [[x,y],…], 2 or more. polygon: points, 3 or more.
- door: x, y on a wall, and open (false). prop: x, y, and mark: pillar, altar, torch, tree, rock, chest, stairs, tent, tower, well.
- token: x, y. text: x, y, label. A prop or token may have radius and a mediaId for a picture.
- Any: label, detail, fill and stroke ("#rrggbb"), weight (line width in cells), opacity (0 to 1), hidden, blocksMove, blocksSight.
Walls, pillars and closed doors block movement and sight unless you say otherwise. A door makes its own gap in the wall it stands on.
The player can read the map's name and summary, and the label and detail of every item that isn't hidden. Secrets belong only on items with hidden: true, which keeps the whole item off the player's map. It can't hide what is painted in a background picture.

A new map, shown at once:
edit_board(${JSON.stringify(BOARD_EXAMPLE)})

Then only what changes, with the revision the last call gave:
edit_board({"revision":"…","patch":[{"id":"door","open":true},{"id":"mira","x":6,"y":6},{"id":"guard","hidden":null}]})

To check a map before the player sees it, give the same set, put, patch and drop to preview_board. It answers with a draft; edit_board({"revision":"…","draft":"draft-…","active":true}) saves exactly that.

With ask_helper you can leave a large map to the helper: say what is where and what is hidden, and ask for its draft. It can only preview; you save the draft it reports in the same way.

To use a picture, find one with list_assets and look at it with inspect_image, or make one with generate_image if you have it. Give its mediaId as the background, preview with the grid, and adjust its x, y, width and height until walls and doors line up.`
