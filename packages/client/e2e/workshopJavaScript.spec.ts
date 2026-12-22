// JavaScript tool calls in a Workshop (spec/JAVASCRIPT.md §10, JS2 and JS3), with the real server,
// runtime and journal: a script's own calls ask in the reply and show under its step, a second tab
// stops it while the first has no connection, and Resume goes on from what it did without doing any
// of it again. A declined call ends its script, the assistant asks natively, and a corrected script
// finishes. Both in Mixed and in JavaScript only. Synthetic data and a scripted loopback provider only.
import { expect, type Locator, type Page, test, type WebSocketRoute } from "@playwright/test"
import { Effect } from "effect"
import { asPage, type Client } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import { startWorkshopProvider } from "./support/workshopProvider.ts"

const server = serverPerFile({ ...withAdmin, JAVASCRIPT_TOOLS: "on" })

type Provider = Awaited<ReturnType<typeof startWorkshopProvider>>
type Calls = NonNullable<NonNullable<Parameters<typeof startWorkshopProvider>[0]>["calls"]>

const ANSWER = "The harbor cards are settled."
/** The requests and steps of a run on a loaded host. */
const SLOW = { timeout: 30_000 }

const runJs = (code: string) => ({ name: "run_js", arguments: { code } })
const createCard = (name: string) => `await tools.create_card(${JSON.stringify({ name })})`

/** One workshop on a provider of its own: it may read cards, and asks before it writes to the library. */
const workshopTest = (
  title: string,
  mode: "mixed" | "only",
  calls: Calls,
  body: (input: {
    readonly page: Page
    readonly provider: Provider
    readonly url: string
    /** The library's cards of that name, and every change the workshop's replies made. */
    readonly cards: (name: string) => Promise<number>
    readonly changes: () => Promise<number>
  }) => Promise<void>
) =>
  test(title, async ({ page }) => {
    test.setTimeout(120_000)
    const provider = await startWorkshopProvider({ offeredTool: "run_js", calls, answer: ANSWER })
    try {
      await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
      const rpc = <A>(use: (api: Client) => Effect.Effect<A, unknown>) => asPage(page, server(), use)
      const chat = await rpc((api) =>
        Effect.gen(function* () {
          const connection = yield* api.CreateConnection({
            kind: "openai-chat",
            settings: {
              providerSettings: { toolLoading: "every" },
              name: `Synthetic ${title}`,
              baseUrl: provider.baseUrl,
              compat: {},
              cacheTtlS: null,
              maxConcurrent: null,
              presetOverrideRefId: null
            }
          })
          const model = yield* api.AddUserModel({
            connectionId: connection.id,
            key: "workshop-small",
            overrides: { context: 131072, maxOutput: 4096 }
          })
          yield* api.SetGenerationDefaults({
            defaults: { model: { connection: connection.id, model: model.id }, preset: null, lcm: { enabled: false } }
          })
          yield* api.ChangeGenerationDefaults({ change: { javaScript: mode } })
          return yield* api.CreateWorkshop({
            title,
            grants: [
              { capability: "library.cards", mode: "allow" },
              { capability: "library.write", mode: "ask" }
            ]
          })
        })
      )
      await body({
        page,
        provider,
        url: `${server().url}/chats/${chat.id}`,
        cards: async (name) =>
          (await rpc((api) => api.ListLibrary({ kind: "card" }))).filter((card) => card.label === name).length,
        changes: async () => (await rpc((api) => api.ListRolloutEffects({ chatId: chat.id }))).length
      })
    } finally {
      await provider.stop()
    }
  })

/** The run's own requests: others (a title, say) aren't offered `run_js`. */
const requests = (provider: Provider) =>
  provider.bodies.filter((body) => body.tools?.some((tool) => tool.function.name === "run_js"))
const offered = (body: Provider["bodies"][number]) => body.tools!.map((tool) => tool.function.name)
/** Only offers scripts and the native question; Mixed offers them beside the direct tools. */
const expectOffer = (mode: "mixed" | "only", body: Provider["bodies"][number]) => {
  if (mode === "only") expect(offered(body).toSorted()).toEqual(["ask_user", "run_js"])
  else expect(offered(body)).toEqual(expect.arrayContaining(["list_library", "create_card", "ask_user", "run_js"]))
}
/** The tool results a request carried, as the model reads them. */
const results = (body: Provider["bodies"][number]) =>
  body.messages
    .filter((message) => message.role === "tool")
    .map(({ content }) =>
      typeof content === "string"
        ? content
        : (content as ReadonlyArray<{ readonly text?: string }>).map((part) => part.text ?? "").join("")
    )

const send = async (page: Page, text: string) => {
  await page.getByLabel("Message", { exact: true }).fill(text)
  await page.getByRole("button", { name: /^Send( as .+)?$/ }).click()
}
const reply = (page: Page) => page.getByRole("article").last()
const scripts = (page: Page) => reply(page).locator("li[data-script]")
/** The open question of a call a folded script made: under the script's step, not the step's own. */
const nested = (page: Page) => scripts(page).getByRole("list", { name: "What it asks" }).locator("[data-approval]")
/** An opened script's calls, in the order its code made them. */
const callsOf = (script: Locator) =>
  script.getByRole("list", { name: "Calls the code made" }).locator(":scope > li[data-step]")

const openScript = async (script: Locator) => {
  const toggle = script.locator("button[aria-expanded]").first()
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  await toggle.click()
  await expect(callsOf(script).first()).toBeVisible()
}
/** Opens an ended reply's steps. They fold by themselves shortly after its end, so wait for that. */
const openSteps = async (page: Page) => {
  await expect(reply(page).getByRole("button", { name: "Stop", exact: true })).toHaveCount(0, SLOW)
  const toggle = reply(page).locator("[data-workshop-trace] button[aria-expanded]").first()
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  await toggle.click()
  await expect(scripts(page).first()).toBeVisible()
}

/** Lets a test take a page's connection away and give it back. Called before the page loads. */
const severable = async (page: Page) => {
  let cut = false
  let unanswered = 0
  let heardStop = false
  const open = new Set<WebSocketRoute>()
  await page.routeWebSocket(/\/rpc$/, (socket) => {
    open.add(socket)
    if (cut) {
      // While cut, a new connection opens and never hears from the server.
      socket.onMessage((data) => {
        if (data.toString().includes('"SubscribeChat"')) unanswered++
      })
      return
    }
    const upstream = socket.connectToServer()
    open.add(upstream)
    upstream.onMessage((data) => {
      if (data.toString().includes('"status":"stopped"')) heardStop = true
      socket.send(data)
    })
  })
  const endAll = async () => {
    const ending = [...open]
    open.clear()
    await Promise.all(ending.map((end) => end.close()))
  }
  return {
    cut: async () => {
      cut = true
      await endAll()
    },
    restore: async () => {
      cut = false
      await endAll()
    },
    /**
     * How often the page asked for the chat's events on a connection opened while cut. It opens one
     * only after its last has ended, so from the first of these on nothing reaches it.
     */
    unanswered: () => unanswered,
    /** Whether the server told the page of anything stopped, as an event or in a read. */
    heardStop: () => heardStop
  }
}

for (const mode of ["mixed", "only"] as const) {
  const [kept, never] = [`Mara Quill ${mode}`, `Tobin Reed ${mode}`]
  const code = `const found = await tools.list_library({ kind: "card" })
${createCard(kept)}
${createCard(never)}
return { made: 2, looked: found.text.length > 0 }`

  workshopTest(
    `a script stopped from another tab goes on without repeating itself, in ${mode}`,
    mode,
    [runJs(code)],
    async ({ page, provider, url, cards, changes }) => {
      const connection = await severable(page)
      await page.goto(url)
      await send(page, "Make the two harbor cards.")

      // The script's first change asks, inside its step, with the code it comes from beside it.
      const asked = nested(page)
      await expect(asked).toContainText(`Create the card “${kept}”`, SLOW)
      await expect(reply(page).locator("[data-approval]")).toHaveCount(1)
      await expect(scripts(page)).toHaveAttribute("data-script-status", "running")
      await scripts(page).getByText("The code this comes from", { exact: true }).click()
      await expect(scripts(page).locator("pre").filter({ hasText: "tools.list_library" })).toBeVisible()
      expect(await cards(kept)).toBe(0)

      const [first] = requests(provider)
      expectOffer(mode, first!)

      // Allowed once: that card is made, and the same script goes on to ask about the next.
      await asked.getByRole("button", { name: "Allow", exact: true }).click()
      await expect(asked).toContainText(`Create the card “${never}”`, SLOW)
      expect(await cards(kept)).toBe(1)
      expect(await changes()).toBe(1)

      // A second tab, opened while it runs, shows the same question among the script's calls.
      const other = await page.context().newPage()
      await other.goto(url)
      await expect(nested(other)).toContainText(`Create the card “${never}”`, SLOW)
      await openScript(scripts(other))
      const running = callsOf(scripts(other))
      await expect(running).toHaveCount(3)
      await expect(running.nth(0)).toContainText("Looked in your library")
      await expect(running.nth(0).locator('[data-step-status="done"]')).toHaveCount(1)
      await expect(running.nth(1)).toContainText(kept)
      await expect(running.nth(1)).toContainText("You allowed it")
      await expect(running.nth(2).locator("[data-approval]")).toContainText(never)
      await expect(scripts(other).getByRole("region", { name: "Code", exact: true })).toContainText("found.text.length")
      expect(requests(provider)).toHaveLength(1)

      // It is stopped there once the first tab has lost its connection and hears nothing on its next.
      await connection.cut()
      await expect.poll(connection.unanswered, SLOW).toBeGreaterThan(0)
      await reply(other).getByRole("button", { name: "Stop", exact: true }).click()
      await expect(reply(other).getByText("stopped", { exact: true })).toBeVisible(SLOW)
      await expect(reply(other).locator("[data-approval]")).toHaveCount(0)

      // The first tab missed it: it was never told, and still shows the question.
      expect(connection.heardStop()).toBe(false)
      await expect(reply(page).getByText("stopped", { exact: true })).toHaveCount(0)
      await expect(nested(page)).toContainText(`Create the card “${never}”`)

      // Connected again, the first tab shows the same end: one change made, one not, nothing to answer.
      await connection.restore()
      await expect(reply(page).getByText("stopped", { exact: true })).toBeVisible(SLOW)
      expect(connection.heardStop()).toBe(true)
      await expect(reply(page).locator("[data-approval]")).toHaveCount(0)
      const showsOutcome = async (tab: Page) => {
        await openSteps(tab)
        const script = scripts(tab)
        await expect(script).toHaveCount(1)
        await expect(script).toHaveAttribute("data-script-status", "stopped", SLOW)
        await expect(script.locator("[data-script-facts]")).toHaveText(/3 calls · 1 not done/)
        await openScript(script)
        const calls = callsOf(script)
        await expect(calls).toHaveCount(3)
        await expect(calls.nth(1).locator("[data-effect]")).toContainText(`Created the card ${kept}`)
        await expect(calls.nth(2)).toContainText(never)
        await expect(calls.nth(2)).toContainText("Not done")
        await expect(script.locator("[data-effect]")).toHaveCount(1)
      }
      await showsOutcome(page)
      await showsOutcome(other)
      expect(requests(provider)).toHaveLength(1)
      expect(await changes()).toBe(1)

      // Resume tells the model what the script did. It isn't run again, and asks nothing again.
      await reply(page).getByRole("note").getByRole("button", { name: "Resume", exact: true }).click()
      await expect(reply(page)).toContainText(ANSWER, SLOW)
      const sent = requests(provider)
      expect(sent).toHaveLength(2)
      expect(offered(sent[1]!)).toEqual(offered(first!))
      const [result, ...more] = results(sent[1]!)
      expect(more).toEqual([])
      expect(result).toContain("was stopped before it returned")
      expect(result!.match(/create_card \(/g)).toHaveLength(1)
      expect(result).toContain("Lookups finished: 1")
      expect(result).toContain("Not done: 1")
      // What the lookup found stays with the script.
      expect(result).not.toContain("Assistant")

      // The resumed reply, read again from storage, has the one script and its one change.
      await page.reload()
      await expect(reply(page)).toContainText(ANSWER, SLOW)
      await expect(reply(page).locator("[data-approval]")).toHaveCount(0)
      await showsOutcome(page)
      expect(await changes()).toBe(1)
      expect(await cards(kept)).toBe(1)
      expect(await cards(never)).toBe(0)
      expect(requests(provider)).toHaveLength(2)
    }
  )

  const [declined, fallback, corrected] = [`Wrenna Holt ${mode}`, `Unasked Holt ${mode}`, `Pell Harrow ${mode}`]
  workshopTest(
    `a declined call ends its script, the assistant asks natively, and a new script finishes, in ${mode}`,
    mode,
    [
      // Catching the refusal must not let it try something else.
      runJs(`try {
  ${createCard(declined)}
} catch {
  ${createCard(fallback)}
}
return "went on"`),
      { name: "ask_user", arguments: { question: "Which name should the card have?", choices: ["None"] } },
      runJs(`${createCard(corrected)}
return { made: ${JSON.stringify(corrected)} }`)
    ],
    async ({ page, provider, url, cards, changes }) => {
      await page.goto(url)
      await send(page, "Make a harbor card.")
      await expect(nested(page)).toContainText(`Create the card “${declined}”`, SLOW)
      await nested(page).getByRole("button", { name: "Decline", exact: true }).click()

      // The native control pauses the reply itself, outside any script.
      const question = reply(page).getByRole("group", { name: "Assistant question" })
      await expect(question).toContainText("Which name should the card have?", SLOW)
      await expect(reply(page).locator("[data-approval]")).toHaveCount(0)
      expect(results(requests(provider)[1]!)).toEqual([expect.stringContaining("The user declined create_card")])
      expect(await changes()).toBe(0)
      await question.getByLabel("Your answer").fill("Use the harbor master's own name.")
      await question.getByRole("button", { name: "Send answer" }).click()

      await expect(nested(page)).toContainText(`Create the card “${corrected}”`, SLOW)
      expect(JSON.stringify(requests(provider)[2]!.messages)).toContain("Use the harbor master's own name.")
      await nested(page).getByRole("button", { name: "Allow", exact: true }).click()
      await expect(reply(page)).toContainText(ANSWER, SLOW)

      // Every request had the same tools, and each script gave the model one result.
      const sent = requests(provider)
      expect(sent).toHaveLength(4)
      expectOffer(mode, sent[0]!)
      for (const body of sent) expect(offered(body)).toEqual(offered(sent[0]!))
      expect(results(sent[3]!)).toHaveLength(3)
      expect(results(sent[3]!)[2]).toContain(corrected)

      await openSteps(page)
      await expect(scripts(page)).toHaveCount(2)
      await expect(
        reply(page).locator('li[data-step="tool"]:not([data-script])').filter({ hasText: "Asked you" })
      ).toHaveCount(1)
      const refused = scripts(page).nth(0)
      await expect(refused).toHaveAttribute("data-script-status", "failed")
      await openScript(refused)
      await expect(callsOf(refused)).toHaveCount(1)
      await expect(callsOf(refused)).toContainText("Refused")
      await expect(callsOf(refused)).toContainText("You declined it")
      const done = scripts(page).nth(1)
      await expect(done).toHaveAttribute("data-script-status", "completed")
      await openScript(done)
      await expect(callsOf(done)).toHaveCount(1)
      await expect(callsOf(done)).toContainText("You allowed it")
      await expect(callsOf(done).locator("[data-effect]")).toContainText(`Created the card ${corrected}`)
      await expect(done.getByRole("region", { name: "Result", exact: true })).toContainText(corrected)

      expect(await changes()).toBe(1)
      expect(await cards(corrected)).toBe(1)
      expect(await cards(declined)).toBe(0)
      expect(await cards(fallback)).toBe(0)
    }
  )
}
