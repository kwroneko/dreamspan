# Using Dreamspan

Dreamspan is a browser-based roleplay app. You can play one or more characters, try different versions of a reply, and branch a story to see where it goes.

## Start Dreamspan on your computer

Install [Node.js 24](https://nodejs.org/) (24.11 or later, with npm), then clone Dreamspan or download and extract its source ZIP. Open `Start.bat` on Windows or `Start.command` on macOS. On Linux run `./start.sh` in the Dreamspan folder. You can also run `npm start` from that folder on any platform.

The first launch installs dependencies and builds the app. Leave the launcher running and open `http://127.0.0.1:8080` in your browser. If a one-click update is available, the launcher lets Dreamspan restart automatically once the update is ready.

By default Dreamspan listens only on your computer (`127.0.0.1`). To reach it from a phone, another device on your local network, or a remote server (such as setting `HOST=0.0.0.0`), follow [Network access and LAN hosting](NETWORKING.md).

## Sign in and write your first turn

Open the address your host gave you and sign in with your handle and password. If your host uses a separate sign-in page, follow that page. For a fresh local install, Dreamspan opens as admin on the same machine until you set a password under **Settings → Account**.

Home walks you through connecting a model, bringing in a character, and starting a chat. Open a character from the library to start. You can also create a card or browse a card source.

## Connect a model

1. In **Settings → Connections → New connection**, pick your provider. For a hosted model, create a key in the provider's dashboard. For example, use **API keys** in the OpenAI Platform, **API Keys** in the Anthropic Console, **API Keys** in Google AI Studio, or **Keys** in OpenRouter settings.
2. Under **API key**, enter a new key or choose one you saved in **Settings → Keys**. For a local model server, enter its base URL and leave the key blank if the server runs without one. Check the destination address before using a saved key.
3. Run **Test** to list models. If you haven’t picked an **Account model** yet, choose one from the list or enter its ID. Select **Create connection**. Testing a model on another connection leaves your account choice unchanged.

New and unlocked chats use your account model. Choosing a model in any unlocked chat updates that choice across your account. To use a different model in just one chat, lock that chat’s model first.

To adjust a model, open its connection, select **Models**, then **Edit**. **Generation** holds reasoning and reply length. **Sampling** and **Routing** appear where supported. **Advanced** includes capabilities, message formatting and caching.

Your model provider receives the context needed to answer, which may include messages, card details, lore and summaries. Your provider bills the account associated with the key.

## Import from SillyTavern

- **On a computer**, open **Import → Import a SillyTavern folder → Choose the folder**. Select your SillyTavern profile folder and review the import. This brings over supported characters, personas, chats, groups, lorebooks and chat-completion presets. Set up the provider key separately.
- **On a phone**, use **Import → Import files** for individual character cards (PNG, JSON or CHARX), lorebooks and chat-completion presets. To bring over existing chat history, use the folder importer from a desktop browser.

## Change settings for a story

Open **This chat** in the side panel to switch personas, choose the next reply or turn summaries on or off. Select a row to change its settings, then use **← This chat** to return.

- **Who sees what** controls whether characters share the whole conversation or only see scenes they were in. Merged chats also have a layout choice here.
- **Thinking across turns** controls how much prior reasoning goes back to the model. Open it to review any warnings.
- **Model access** appears for workflows with applicable tools. Check what the model can edit, restore individual permissions with **Reset**, or choose a read-only reference folder when supported.
- **Prompt details** controls card swap, HTML in older messages, names in prompts and message roles.
- **Decision models** lets you turn configured decisions off for this branch. Set up new ones in **Settings → Connections**.

The cover image and **External media** setting apply across branches. Allowing external media means that loading images or audio contacts other sites.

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
