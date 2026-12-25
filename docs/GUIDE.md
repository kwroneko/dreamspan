# Using Dreamspan

Dreamspan is a browser-based roleplay app. You can play one or more characters, try different versions of a reply, and branch a story to see where it goes.

## Start Dreamspan on your computer

Install [Node.js 24](https://nodejs.org/) (24.11 or later, with npm), then clone Dreamspan or download and extract its source ZIP. Open `Start.bat` on Windows or `Start.command` on macOS. On Linux run `./start.sh` in the Dreamspan folder. You can also run `npm start` from that folder on any platform.

The first launch installs dependencies and builds the app. Leave the launcher running and open `http://127.0.0.1:8080` in your browser. If a one-click update is available, the launcher lets Dreamspan restart automatically once the update is ready.

By default Dreamspan listens only on your computer (`127.0.0.1`). To reach it from a phone, another device on your local network, or a remote server (such as setting `HOST=0.0.0.0`), follow [Network access and LAN hosting](NETWORKING.md).

## Sign in and write your first turn

Open the address your host gave you and sign in with your handle and password. If your host uses a separate sign-in page, follow that page. For a fresh local install, Dreamspan opens as admin on the same machine until you set a password under **Settings → Account**.

Home walks you through connecting a model, bringing in a character, and starting a chat. Open a character from the library to start. You can also create a card or browse a card source.

## Open links in Dreamspan tabs

By default, your browser handles middle-clicks. To open internal links in the background, turn on **Middle-click to open links in Dreamspan tabs** under **Settings → Interface → Layout & input**. The setting follows your account. Middle-click a Dreamspan tab to close it.

Ctrl-click or Cmd-click still opens a browser tab. Dreamspan keeps one tab per item in each pane, so middle-clicking another branch of the chat you’re viewing also opens a browser tab.

## Connect a model

1. In **Settings → Connections → New connection**, pick your provider. For a hosted model, create a key in the provider's dashboard. For example, use **API keys** in the OpenAI Platform, **API Keys** in the Anthropic Console, **API Keys** in Google AI Studio, or **Keys** in OpenRouter settings.
2. Under **API key**, enter a new key or choose one you saved in **Settings → Keys**. For a local model server, enter its base URL and leave the key blank if the server runs without one. Check the destination address before using a saved key.
3. Run **Test** to list models. If you haven’t picked an **Account model** yet, choose one from the list or enter its ID. Select **Create connection**. Testing a model on another connection leaves your account choice unchanged.

New and unlocked chats use your account model. Choosing a model in any unlocked chat updates that choice across your account. To use a different model in just one chat, lock that chat’s model first.

To adjust a model, open its connection, select **Models**, then **Edit**. **Generation** holds reasoning and reply length. **Sampling** and **Routing** appear where supported. **Advanced** includes capabilities, message formatting and caching.

Your model provider receives the context needed to answer, which may include messages, card details, lore and summaries. Your provider bills the account associated with the key.

### UnoRouter supplier blocks

In **Managed** mode, Dreamspan skips certain supplier groups by default. Its maintainers suspect these suppliers may have served a different model, added their own instructions, or engaged in other dishonest behavior. The list applies to specific models. In **Auto** mode, UnoRouter picks the supplier and Dreamspan cannot enforce the list.

Open **Suppliers**, expand a model and select **Dreamspan block** or the **excluded** badge to see why. Choose **Allow supplier** for that model or for all models on this connection. The exception takes effect immediately. Select the exception to remove it. Personal blocks, RouteGuard quarantines and price limits still apply.

Under **Routing**, select **View list** to review the built-in blocks and your exceptions. You can remove exceptions there or turn off **Use Dreamspan’s built-in blocklist** for the connection. Select **Save** to apply changes made on this tab.

## Import from SillyTavern

- **On a computer**, open **Import → Import a SillyTavern folder → Choose the folder**. Select your SillyTavern profile folder and review the import. This brings over supported characters, personas, chats, groups, lorebooks and chat-completion presets. Set up the provider key separately.
- **On a phone**, use **Import → Import files** for individual character cards (PNG, JSON or CHARX), lorebooks and chat-completion presets. To bring over existing chat history, use the folder importer from a desktop browser.

## Change settings for a story

Open **This chat** in the side panel to switch personas, choose the next reply or turn summaries on or off. Select a row to change its settings, then use **← This chat** to return.

New swipes and **Continue** use your current generation settings. When you swipe the last message, Dreamspan keeps your changes, including notes you just edited or enabled, and undoes the reply’s own actions. When you swipe an earlier message, Dreamspan uses the history, chat notes, note switches, cast, presence, maps and variables from just before that message. This applies even if the only message after it is your own response. Selecting an existing swipe brings back its changes and keeps its original request in the inspector.

- **Who sees what** controls whether characters share the whole conversation or only see scenes they were in. Merged chats also have a layout choice here.
- **Thinking across turns** controls how much prior reasoning goes back to the model. Open it to review any warnings.
- **Model access** appears for workflows with applicable tools. Check what the model can edit, restore individual permissions with **Reset**, or choose a read-only reference folder when supported. It also has the chat's setting for [JavaScript](#javascript-for-tool-calls).
- **Prompt details** controls card swap, HTML in older messages, names in prompts and message roles.
- **Decision models** lets you turn configured decisions off for this branch. Set up new ones in **Settings → Connections**.

The cover image and **External media** setting apply across branches. Allowing external media means that loading images or audio contacts other sites.

## Play on a map

After the first message in a roleplay chat, open **Chat actions → Maps**. Try **Ruined chapel** and choose **Save**. The map opens between the messages and the composer, including on a phone. You can scroll the story and write a reply while measuring a route.

- Drag the top edge of the map to resize it, or focus the grip and use the up and down arrows. Double-click the grip to reset. **Close maps** folds it down to the map name. Tap the name to reopen it.
- Choose **Open map in new tab** to give the map the whole frame. On desktop, **Open map beside chat** puts the map in a neighbouring frame when there is room. You can pin the tab, drag it between frames or resize the split. The regular chat panel works in either layout.
- The map tab stays with the branch you opened it from, even if you switch the chat to another branch or close its tab. Edits to the active scene appear in every view of that branch. When editing from inside the chat, the editor temporarily fills that frame.

### Try the chapel encounter

1. Choose **Bram** or tap his piece at G12. Tap again to select something underneath. Drag to pan, pinch or scroll to zoom, and press the percentage to fit the map. With the map focused, use the arrows and Enter to choose a cell, + and − to zoom and 0 to fit.
2. Choose **Measure route** and tap H10, just inside the chapel. The closed door blocks the way. Switch between four directions and diagonals to compare routes. The ruler starts with four directions, the same default the GM uses. The map reports direct distance, walking distance and line of sight. It leaves movement allowances, rolls and initiative to the GM.
3. Choose **Add to chat** to put the destination and measurement in your draft. Add what you want to try and send it when ready. Selecting a destination leaves the pieces where they are.
4. To try the change yourself, open **Edit map**, select the oak door and check **Open door**. Choose **Save**, then measure again. The entrance is clear.

### Let the Game Master draw

Choose **TTRPG (GM + Writer)**, **TTRPG + Illustrated** or **TTRPG (Research + GM Writer)**. Try asking the GM to draw the next encounter, check the routes and show the scene when you enter. On a later turn, ask to open a door or move a token. The GM can draw with shapes and symbols alone. The GM can also use images you attached or saved as backdrops.

To let the GM create new images, choose **Tools** by the message box and add an image model to **Image tools**. The GM can use any image models and MCP servers already assigned to that slot. In **TTRPG + Illustrated**, the GM and Illustrator share the slot.

For a custom workflow, open the stage's **Built-in tools → Maps**. Enable reading, previewing, measuring and editing as needed. To create background images with a provider, also give the stage a tool slot and add an image model to it. To ask a separate helper to prepare a map, enable the story helper under **Subagents**. The GM chooses whether to ask and whether to save the result. The [agent guide](BOARD-TOOLS.md) shows how a script can draw and test a map in one call.

### Make and manage scenes

- **Map library** lists the maps on this branch. Start with **Blank or image** or customize a scene. Clear **Show in chat after saving** to prepare a second scene offstage. Choose **Use map** when the party arrives. **Put away** hides the current scene and keeps it available.
- **Map setup** controls the dimensions, scale and grid. **Import background** takes a picture from your device. Line it up under the grid by adjusting the offsets and size in cells, rotation and opacity. Hide the grid during play for a town or region.
- Choose a drawing tool above the map and tap to place a piece. Walls and lines take two endpoints, rectangles two corners and circles a centre and an edge. For a polygon tap each corner, then **Finish**. Select a piece to rename it, change its appearance or blocking rules, or choose **Move** and tap its destination.
- **The editor can reveal spoilers.** Use **Player view** to check what will appear in play. Hidden pieces stay out of public measurements too. Keep secrets out of the background image, map name, summary and visible descriptions. The owner can inspect all pieces in the editor.
- **Undo map edit** steps back through unsaved edits. Use **Close and keep draft** to leave and return later. For a new map, open the library and choose **Continue editing**. Each branch keeps one unfinished new map. Save it offstage to start another. If another turn or tab changes a saved map while you edit, **Save copy** keeps your work offstage without replacing the new map. While the workspace is still open, **Undo last saved map change** can reverse your most recent save, switch or deletion until the maps change again.
- Maps follow the story branch and the selected reply. Chat exports, imports and chat merges do not transfer maps.

## Automatic summaries and costs

Dreamspan uses layered summaries, sometimes called LCM, to fit long stories into a model's context. Older messages are summarized, and groups of older summaries can be condensed again. You can still read the original messages in the chat. The model can miss details that a summary leaves out.

Use **This chat → Summarize older messages** to change a chat's setting. Imported chats start with summaries off. When you turn them on for a long chat, review the catch-up choices and any available estimate before starting. Set defaults, including the summary model, in **Settings → Chats → Summaries**.

Summarizing and condensing make separate model requests, which can add cost, especially during catch-up. Shorter context can save input tokens on later replies. The result depends on the models, their rates and how much context the provider caches. Open the chat's **Summaries** tab to see the summaries in use and jobs in progress. Use **Details** on a summary to see its requests, token usage and cost when available. **Settings → Costs** shows account usage.

## Workshops, MCP and plugins

Workshops are an experimental space for asking an assistant to work on cards, lore, prompts, stories or files. Review its changes and any permission requests. MCP lets you connect external tool servers. Only connect servers you trust with the data you allow them to receive. Plugins can change how Dreamspan works, and server plugins run trusted code. An admin reviews and approves the exact plugin version before turning it on.

### Working through a longer request

- **Change direction while the assistant works.** Type a correction and choose **Steer now**. The assistant sees it at its next model request, after the current group of tool calls. Use **Queue** for a separate turn or for attachments. If the reply finishes first, you can recover the unsent correction. **Stop** interrupts the reply. Check any changes already made before resuming.
- **Answer a question.** Choose a suggestion or write your own answer in the waiting step. This continues the reply. You still decide separately whether to grant access to tools.
- **Return to a helper.** Ask the assistant to give a helper a name, then refer to that name in a later message. A helper remembers its work on the selected conversation branch. You can ask the assistant to list helpers, check progress, wait for one or cancel it.
- **Allow work after a reply.** This is off by default. Allow both **Start subagents** and **Let subagents finish after the reply** to make it available. A detached helper can keep using model credits after the reply ends. You can stop it in Steps. Its report goes to a later reply on the branch. Finishing a task does not start another reply.
- **Track progress.** Open **Tasks** in the composer to add or edit tasks and working notes. You and the assistant can mark tasks pending, active, blocked or done. Each branch keeps its own list. Use references for the files or messages a task depends on.
- **Check the work.** Open Steps for command output and Changes for the files affected. Interactive commands close when their reply ends.

### Customizing the assistant

You can use a story preset in a workshop. Its Main prompt and writing instructions stay in place. Workshop adds its default purpose, autonomy and verification, tool use, delegation and communication before the chat history. These defaults follow updates automatically. Open **View request** to see each source labeled **Inherited from Workshop**.

In the preset editor, expand any item under **Workshop instructions** to read it. Choose **Customize instructions** to copy the defaults into the prompt order, then edit, move or disable them and save. Your copies stay as you saved them. Choose **Restore inherited defaults** to remove those copies and follow updates again. Review the confirmation before saving, especially if you have an older **Workshop turn** override. Main and **Workspace instructions** stay in place.

Choose **Make a variant** on the built-in Workshop preset to start with a dedicated assistant. For story replies, **Replies → Tool guidance** controls the default advice for RP agents. Workshop sections only apply in workshops.

For folder-specific instructions, open the working folder menu and choose **Project instructions…**. Read each `AGENTS.md` before choosing **Trust this version**. Trust applies to the exact contents at that path in this workshop, including other branches that use the same folder. Changes need fresh approval. Choose **Revoke trust** to stop including a file in future requests. These instructions cannot grant tool permissions.

## JavaScript for tool calls

An assistant or workflow agent can write a short script that calls several tools and works with their results before it answers. This helps when one result decides the next call, or when a search returns far more than the model needs. Without it, each such step takes another model request.

### Choose how agents call tools

**Tool calls** has three modes.

| Mode | What the model can do |
| --- | --- |
| **Off** | Call each tool directly. |
| **Direct + JavaScript** | Call tools directly or from a script, whichever suits the step. |
| **JavaScript only** | Reach its tools only through scripts. Posting a reply, finishing a stage and asking you a question stay direct. |

New workshops and chats, including ones you import, follow your account default. It starts as **Direct + JavaScript**. Chats and workshops from before this setting stay off until you change them.

- **For your account**, open **Settings → Assistant tools → JavaScript**. New replies use a change in every chat that follows the default.
- **For an older chat or workshop**, open **This chat → Model access** and turn on **Follow account default for JavaScript**. The switch works in newer chats too, if you want one to stay off. The choice belongs to the branch you're on and to branches you make from it later.
- **For one workshop**, set **Tool calls** in the same place. **Reset** goes back to inheriting.
- **For one workflow stage**, open the workflow, expand the stage and set **Tool calls**. Duplicate a built-in workflow to change it. A stage's own choice applies in every chat that uses the workflow, older chats included. **Inherit** shows the mode the stage gets.

The default only affects agents that already have tools. Plain replies, summaries and decision models stay as they are, so a Game Master can use scripts while the Writer still answers in one request. If you choose JavaScript for a stage without tools, it becomes a tool run that can only compute, and the preset's prefill isn't sent.

An imported workflow can suggest a mode. It has no effect until you choose **Use it** on the stage.

### What a script may do

A script can use only the tools its agent already has. It has no direct access to files, commands or the network.

- **In a workshop**, anything set to ask first still asks, one action at a time, and what you already allowed stays allowed. The question shows the script it comes from. If you decline, the script ends and anything it already did stays.
- **In a story**, scripts follow the tools you turned on for the workflow and never ask during play. An MCP server works only for a stage that has it in a tool slot. Choose **Tools** by the composer and add the server to that stage's slot.

### Save a function for reuse

Agents can save a script as a named function and call it again in later turns. In a story they do this without asking. You can also write one yourself. This example gives a Game Master a skill check.

1. In a new story that uses **TTRPG (GM + Writer)**, or an older one that follows your account default, open the workflow and expand **Game Master**. Check that **Tool calls** shows **Direct + JavaScript** or **JavaScript only**, by itself or after **Inherit**. Then choose **Functions** below it. In a workshop, **Functions** is beside **Tool calls** in **Model access**.
2. Choose **New**. Name it `check` and describe it as "Rolls a d20 skill check and reports the margin."
3. Fill in **Input**:

   ```json
   {
     "type": "object",
     "properties": { "target": { "type": "integer" }, "bonus": { "type": "integer" } },
     "required": ["target", "bonus"]
   }
   ```

4. Fill in **Code**:

   ```js
   const roll = await tools.roll_dice({ expression: "1d20", reason: "Skill check" })
   const margin = roll.data.total + args.bonus - args.target
   return { success: margin >= 0, margin }
   ```

5. To try it first, open **Test**. Enter `{"target": 14, "bonus": 3}` as the input, add a result for `tools.roll_dice` with `{"total": 12}` as its **Data**, and choose **Run test**. It returns a margin of 1. Tests use only the results you write, never real tools.
6. Choose **Create**, then mention it in your next message, for example "(OOC: use the check function for skill checks.)" The Game Master can now call `fn.check({ target: 14, bonus: 3 })` without writing the code again.

A function belongs to this branch from that point on. Earlier messages and other branches keep what they had, and a function an agent saves goes away with its swipe if you pick another. **History** has earlier revisions, **Archive** hides a function from agents, and **Remove** can be undone from the **Removed** list. Every agent in the chat can read a function's description and code, so don't put a character's secrets in one.

To use a function elsewhere, choose **Publish to library**. In the other chat, open **Functions → Library**, select it and choose **Attach to this story** or **Attach to this workshop**. The chat keeps that exact revision until you choose **Review update**. Deleting a library function stops it in every chat that attached it. **Settings → Assistant tools → Functions** opens your library without a chat. Chat exports and merges leave functions out.

A workshop's assistant can use your library too. By default it asks before it looks through your functions, but creates new ones without asking. To change this for the workshop, open **What the assistant may do** by the composer and set **Look through your functions** or **Create and edit library items** to **Off**, **Ask first** or **Allowed**.

### What is sent, saved and spent

- **Sent to your model provider:** the script the model wrote, what the script returned, any image it chose to show the model, and a short note of rolls, changes and problems. The names of saved functions the agent can call may be sent too, and their descriptions and code when it looks them up.
- **Passed on by a script:** results it used but didn't return aren't sent to that model automatically. A script can still put them in other calls, which send them to an image provider, a subagent's model or an MCP server. It can also save them, for example in a note, and later requests may include that.
- **Passed between stages:** the next stage gets the brief, along with rolls and saved changes where the workflow includes them. It doesn't get the script or its lookups unless the agent selects them.
- **Saved with the chat:** the script, its calls and results, its log and the functions it ran. An agent can also keep data between scripts while it works. Dreamspan holds those values in memory, clears them when the agent finishes or stops, and records only their names and sizes.
- **Cost:** JavaScript adds a short definition to each request from an agent that can use it, and scripts count as model output. It saves requests when several steps depend on each other, and can cost slightly more when one direct call would do. Running a script has no charge of its own. Image generation, subagents and paid services it calls cost what they usually do.

Choose **View request** before you send to see the mode, what scripts can call and the estimated size of the tool definitions. The request page of a finished reply shows what was actually sent.

By default a script can run for 15 seconds, not counting time spent waiting for tools or for you, use up to 256 MB of memory and make 256 tool calls. Your host can change the time and memory.

### When something goes wrong

Open **Steps** and expand the script to see its code, each call under **What it did**, any **Log** and its result.

- **A script failed or ran too long.** Changes and rolls it made before that stay. The model is told what was done and can correct the script. If it keeps failing, set **Tool calls** to **Off** for that stage or workshop and generate a new reply. The stages of a built-in workflow can't be edited. Turn off **Follow account default for JavaScript** in **This chat → Model access** instead, or duplicate the workflow first.
- **A call says "May have happened".** Dreamspan lost the answer, usually from an outside service. Check there before you ask for the action again.
- **A reply was interrupted.** Choose **Resume**. Once a script has called a tool, Dreamspan doesn't run it again. It keeps the finished calls and the model continues from there. A resumed reply keeps the JavaScript mode it started with, so it can't resume while the server has scripts turned off. Generate a new reply instead.
- **You want to take changes back.** Use **Undo** or **Revert** on a change where it's offered, or generate a new swipe to try the reply again with your current settings. A new swipe leaves out the discarded reply’s story changes. Neither action reverses what an outside service did.
- **Inherit shows Off.** The explanation beside the setting says why. The chat may not follow your account default, that default may be **Off**, or the stage may have no tools to call. If the server can't run scripts now, agents call their tools directly until it can.
- **A workshop can't reply, or a stage can't run.** It has a JavaScript mode of its own and the server can't run scripts. Set **Tool calls** to **Off** or **Inherit**, or ask your host.
- **A function can't be called.** Its row in **Functions** says why, such as an attached function with the same name or a deleted library original.

If you run the server, [JavaScript settings](NETWORKING.md#javascript-tool-calls) has the switch to turn scripts off and the limits.

## Web research and browsing

Dreamspan has no search engine or browser of its own. A workshop uses the ones you connect as MCP servers, and only while you keep them on. A **web** skill tells the assistant how to research with sources, work a page step by step and check it by eye.

1. Start a server, or get the address of a hosted one. Two you can run yourself:

   | What it adds | Start it with | Address |
   | --- | --- | --- |
   | Reading web pages as text (needs uv) | `uvx mcp-server-fetch@2026.12.11 --transport streamable-http` | `http://localhost:3001/mcp` |
   | A browser with screenshots (needs Chrome) | `npx @playwright/mcp@0.0.87 --headless --isolated --port 8931` | `http://localhost:8931/mcp` |

   These addresses work when the server runs on the same computer as Dreamspan. If Dreamspan runs in a container or on another machine, `localhost` means that one. For web search, use the MCP address and key your search service gives you.
2. Open **Settings → MCP servers → Add a server**. Enter a name, the address and, under **What it’s for**, words the assistant can go by, such as "Reads a web page I name" or "Opens pages in a browser and takes screenshots".
3. Choose **Add and check**, then look through **Tools** and turn off what you don't want used. For the browser, turn off `browser_run_code_unsafe`, `browser_evaluate` and `browser_file_upload` unless you need them.
4. Turn on **Workshops** under **Use it in**. To use it in one workshop only, leave that off and turn the server on in that workshop under **What the assistant may do**.

Then ask, for example:

- "Find the current rules for this contest on its official site and link each page you used."
- "Open http://localhost:5173 in the browser, press Save, and check from a screenshot that the message fits on a phone-sized page."

Open the reply's steps to see each call. Requested addresses show what the assistant sent to the server. If the call has no web address, the step may show unverified links found in the result. A page can supply these links itself. Check the host before opening one. Screenshots are kept in Dreamspan, and the assistant can look at one again later. A model that can't see images is told so and can only check a page's text.

What the assistant writes in a call goes to that server, and a browser sends what it types to the site. Don't point a browser server at a profile with your sign-ins, and don't make either server reachable from other computers: neither asks for a password. Text on a page can try to give the assistant instructions. It's told to treat page text as information only, but review what it does.

## Take your data with you

Use **Export…** in the chat menu for one branch or all branches, or **Export the whole library** on the Import page for a SillyTavern-style ZIP. Chat JSONL keeps the transcript, swipes and available thinking and generation details. The library ZIP also includes cards, personas, lorebooks, presets and supported card notes. Workshops export as plain text from the chat menu.

SillyTavern export leaves out chat images, chat notes, summaries, edit history, deleted items, and Dreamspan's swipe flags and statuses. Threads and separate character contexts flatten into the transcript, so the export loses who could see what. The library ZIP also leaves out workshops, saved card assets and account settings, including API keys.

Ask your host about backups and account removal. Disabling an account blocks sign-in and keeps its saved data. A host who restores a pre-upgrade backup returns the instance to that point, so changes made after the backup are absent from the restored copy.

## Report a problem

If a chat stalls, open **⋯ Chat actions → Debug info** in the chat header. Choose **Copy debug info** and paste it into your report. You can do this during the stall or shortly afterward, before you close the chat or reload. **Refresh** updates the preview if the chat starts moving again.

After five seconds, **Copy debug info** also appears above the message box for a slow send, message edit, swipe, continuation or wait for the box to become ready. The report keeps a snapshot of the latest delay, including which requests were still waiting. You can use the menu even if the shortcut never appears or you dismissed it.

While Dreamspan waits for editors to save, the menu and the shortcut both offer cancellation. **Cancel send** puts an unsent message back in the box. **Cancel reply** stops a pending reply request and leaves any posted message in the chat. The editors continue saving.

Reports include recent request names and timings across this browser tab, connection status and browser and build information. They exclude chat text and account details. Nothing is sent automatically.

Tell your tester contact or file an issue in the project repository. Include the version from **Settings → Server status**, your browser and device, the steps to reproduce it, what you expected, and the exact error if one appeared. Use a made-up chat or card to show the problem and remove keys, passwords and private content from screenshots and logs.
