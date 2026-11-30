import { test, expect, type Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'

// The fixture has 60 rows: id (1..60), city (5 cities round-robin),
// amount (sum 3020, avg 50.333…), active (bool). See e2e/fixtures/README.md.
const sampleFile = fileURLToPath(new URL('./fixtures/sample.parquet', import.meta.url))

/**
 * Install a fake Chrome Prompt API (`window.LanguageModel`) before the app
 * loads. Headless Chromium has no Gemini Nano, so this stands in for it and
 * returns canned query plans keyed on the question text.
 */
async function installFakeLanguageModel(
  page: Page,
  availability: 'available' | 'downloadable' = 'available'
) {
  await page.addInitScript((availability) => {
    const plans: Record<string, object> = {
      average: { explanation: 'Average amount across all rows', aggregates: [{ fn: 'avg', column: 'amount' }] },
      // First attempt references a column that doesn't exist → the app must ask for a fix
      bogus: { explanation: 'Bad plan', where: [{ column: 'country', op: 'eq', value: 'FR' }] },
      rejected: { explanation: 'Corrected plan', aggregates: [{ fn: 'count' }] },
      berlin: {
        explanation: 'Rows in Berlin',
        select: ['id', 'City'],
        where: [{ column: 'city', op: 'eq', value: 'berlin' }],
        orderBy: [{ column: 'id', direction: 'asc' }],
        limit: 3,
      },
    }

    const calls: Array<{ input: string; constrained: boolean }> = []
    ;(window as unknown as { __lmCalls: typeof calls }).__lmCalls = calls

    const session = {
      async prompt(input: string, options?: { responseConstraint?: object }) {
        calls.push({ input, constrained: !!options?.responseConstraint })
        const key = Object.keys(plans).find((k) => input.toLowerCase().includes(k)) ?? 'rejected'
        return JSON.stringify(plans[key])
      },
      promptStreaming(input: string) {
        calls.push({ input, constrained: false })
        return new ReadableStream<string>({
          start(controller) {
            controller.enqueue('Here is ')
            controller.enqueue('the answer.')
            controller.close()
          },
        })
      },
      async append() {},
      async clone() {
        return session
      },
      destroy() {},
      addEventListener() {},
    }

    let state = availability
    ;(window as unknown as { LanguageModel: unknown }).LanguageModel = {
      async availability() {
        return state
      },
      async create(options?: { monitor?: (m: EventTarget) => void }) {
        if (state === 'downloadable' && options?.monitor) {
          const target = new EventTarget()
          options.monitor(target)
          for (const loaded of [0.25, 0.5, 1]) {
            const ev = new Event('downloadprogress') as Event & { loaded: number }
            ev.loaded = loaded
            target.dispatchEvent(ev)
          }
          state = 'available'
        }
        return session
      },
    }
  }, availability)
}

async function openChat(page: Page) {
  await page.goto('/')
  await page.locator('input[type="file"]').setInputFiles(sampleFile)
  await expect(page.getByText('Data Preview')).toBeVisible({ timeout: 15000 })
  await page.getByRole('button', { name: 'Chat' }).click()
  await expect(page.getByTestId('chat-panel')).toBeVisible()
  await expect(page.getByTestId('chat-rows-status')).toContainText('60 rows ready to query')
}

test.describe('Chat to your Parquet', () => {
  test('without built-in AI, suggestions still run as ready-made queries', async ({ page }) => {
    // Headless browsers either lack the LanguageModel global ("unsupported")
    // or expose it but can't run the model ("unavailable"); both show the notice.
    await openChat(page)

    await expect(page.getByTestId('chat-model-status')).toContainText('Built-in AI unavailable')
    const notice = page.getByTestId('chat-model-notice')
    await expect(notice).toContainText(/built-in AI/)
    await expect(notice).toContainText('The suggested questions below still work without it')
    await expect(page.getByRole('textbox', { name: 'Ask a question about this file' })).toBeDisabled()

    await page.getByRole('button', { name: 'How many rows are there?' }).click()

    const reply = page.getByTestId('chat-assistant-message')
    await expect(reply).toHaveAttribute('data-status', 'done')
    await expect(reply).toContainText('count: 60')
    await expect(reply.getByTestId('chat-result')).toContainText('60')

    await reply.getByText('Show query').click()
    await expect(reply.locator('pre')).toContainText('SELECT COUNT(*)')
  })

  test('turns a question into a plan, runs it, and streams an answer', async ({ page }) => {
    await installFakeLanguageModel(page)
    await openChat(page)

    await expect(page.getByTestId('chat-model-status')).toContainText('Gemini Nano ready')

    const input = page.getByRole('textbox', { name: 'Ask a question about this file' })
    await input.fill('What is the average amount?')
    await page.getByRole('button', { name: 'Ask' }).click()

    // the user bubble (not the suggestion chip with the same text)
    await expect(page.getByTestId('chat-messages').getByText('What is the average amount?', { exact: true })).toBeVisible()
    const reply = page.getByTestId('chat-assistant-message')
    await expect(reply).toHaveAttribute('data-status', 'done')
    await expect(reply).toContainText('Here is the answer.')

    // 3020 / 60, rounded to 4 decimals by the result formatter
    await expect(reply.getByTestId('chat-result')).toContainText('50.3333')
    await expect(reply).toContainText('Average amount across all rows')
    await reply.getByText('Show query').click()
    await expect(reply.locator('pre')).toContainText('SELECT AVG(amount)')

    // The plan prompt was constrained with a JSON schema; the answer prompt carried the result
    const calls = await page.evaluate(
      () => (window as unknown as { __lmCalls: Array<{ input: string; constrained: boolean }> }).__lmCalls
    )
    expect(calls[0]).toEqual({ input: 'What is the average amount?', constrained: true })
    expect(calls[1].constrained).toBe(false)
    expect(calls[1].input).toContain('avg(amount)')
    expect(calls[1].input).toContain('50.3333')
    expect(calls[1].input).toContain('Do not mention JSON, SQL')
  })

  test('asks the model to fix a plan that references an unknown column', async ({ page }) => {
    await installFakeLanguageModel(page)
    await openChat(page)

    await page.getByRole('textbox', { name: 'Ask a question about this file' }).fill('Something bogus')
    await page.getByRole('button', { name: 'Ask' }).click()

    const reply = page.getByTestId('chat-assistant-message')
    await expect(reply).toHaveAttribute('data-status', 'done')
    await expect(reply).toContainText('Corrected plan')
    await expect(reply.getByTestId('chat-result')).toContainText('60')

    const calls = await page.evaluate(
      () => (window as unknown as { __lmCalls: Array<{ input: string }> }).__lmCalls
    )
    expect(calls[1].input).toContain('Unknown column "country"')
    expect(calls[1].input).toContain('Available columns: id, city, amount, active')
  })

  test('resolves loosely-spelled columns and renders row results', async ({ page }) => {
    await installFakeLanguageModel(page)
    await openChat(page)

    await page.getByRole('textbox', { name: 'Ask a question about this file' }).fill('Show rows in Berlin')
    await page.getByRole('button', { name: 'Ask' }).click()

    const reply = page.getByTestId('chat-assistant-message')
    await expect(reply).toHaveAttribute('data-status', 'done')
    const result = reply.getByTestId('chat-result')
    // header + 3 rows; "City" resolved to "city"
    await expect(result.locator('tbody tr')).toHaveCount(3)
    await expect(result.locator('thead')).toContainText('city')
    await expect(result).toContainText('Berlin')
    await expect(result).toContainText('12 rows · showing 3')
  })

  test('shows download progress the first time the model is used', async ({ page }) => {
    await installFakeLanguageModel(page, 'downloadable')
    await openChat(page)

    await expect(page.getByTestId('chat-model-status')).toContainText('Model not downloaded yet')
    await expect(page.getByTestId('chat-panel').getByText(/hasn't been downloaded yet/)).toBeVisible()

    await page.getByRole('button', { name: 'How many rows are there?' }).click()
    await expect(page.getByTestId('chat-assistant-message')).toHaveAttribute('data-status', 'done')
    await expect(page.getByTestId('chat-model-status')).toContainText('Gemini Nano ready')
  })

  test('new chat clears the conversation', async ({ page }) => {
    await openChat(page)
    await page.getByRole('button', { name: 'How many rows are there?' }).click()
    await expect(page.getByTestId('chat-assistant-message')).toHaveAttribute('data-status', 'done')

    await page.getByRole('button', { name: 'New chat' }).click()
    await expect(page.getByTestId('chat-assistant-message')).toHaveCount(0)
    await expect(page.getByText(/Ask anything about sample.parquet/)).toBeVisible()
  })
})
