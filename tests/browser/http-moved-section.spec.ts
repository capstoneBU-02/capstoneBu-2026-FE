import type { Page } from '@playwright/test'
import { encodeWav } from '../../src/features/recording/wavEncoder.ts'
import { expect, test } from './http-test.ts'
import {
  API,
  answer,
  fixtureData,
  HARNESS,
  listSegment,
  listTrack,
  load,
  main,
  sidebar,
  signIn,
} from './http-workspace.ts'

// A finished section open on this page while another device changes it. The
// faked server cuts a guitar of its own for each range: stem 54 for
// 00:12.3–00:27.8, then stem 55 once the section moved to 00:40.0–00:52.0.
type Json = Record<string, unknown>
interface Status {
  readonly data: { readonly stem: Json; readonly tab: Json }
}

const SAMPLE_RATE = 8_000
const GUITAR_SECONDS: Record<string, number> = { '54': 15.5, '55': 12 }
// Decoding and peaks take a moment on a loaded machine.
const AUDIO_TIMEOUT = { timeout: 15_000 }

const tracks = (page: Page) => main(page).getByRole('region', { name: '트랙' })
const player = (page: Page) =>
  main(page).getByRole('region', { name: '구간 재생' })
const playButton = (page: Page) =>
  player(page).getByRole('button', { name: '재생', exact: true })
const pauseButton = (page: Page) =>
  player(page).getByRole('button', { name: '일시정지' })
const heading = (page: Page) => main(page).getByRole('heading', { level: 1 })
const range = (page: Page, text: string) =>
  main(page).getByText(text, { exact: true })

async function guitarOf(seconds: number): Promise<Buffer> {
  const samples = Float32Array.from(
    { length: seconds * SAMPLE_RATE },
    (_, index) => Math.sin((2 * Math.PI * 220 * index) / SAMPLE_RATE),
  )
  return Buffer.from(await encodeWav(samples, SAMPLE_RATE).arrayBuffer())
}

// Serves 코러스 (31) of the fixtures as finished, on a song of this input.
async function serveChorus(page: Page, input: 'original' | 'separated') {
  const [separated, original] = fixtureData('tracks').items as Json[]
  const track = input === 'original' ? original : separated
  const [chorus] = fixtureData('segments').items as Json[]
  let segment: Json = { ...chorus, track_id: track.track_id }
  let status = load('status-completed') as Status
  listTrack(page, track)
  listSegment(page, segment)

  await page.route(`${API}/segments/31/processing-status`, (route) =>
    answer(route, status),
  )
  await page.route(`${API}/tabs/*/result`, (route) =>
    answer(route, load('tab-result')),
  )
  await page.route(`${API}/stems/*/playback`, (route) => {
    const stem = new URL(route.request().url()).pathname.split('/').at(-2)
    const body = JSON.stringify(load('stem-playback'))
    return answer(
      route,
      JSON.parse(body.replaceAll('/stems/54/', `/stems/${stem}/`)),
    )
  })
  const downloads: string[] = []
  await page.route('https://storage.example.com/**', async (route) => {
    const { pathname } = new URL(route.request().url())
    downloads.push(pathname)
    const [stem] = /\d+/.exec(pathname) ?? ['']
    return route.fulfill({
      contentType: 'audio/wav',
      headers: { 'access-control-allow-origin': '*' },
      body: await guitarOf(GUITAR_SECONDS[stem]),
    })
  })

  const change = (next: Json) => {
    segment = { ...segment, ...next, updated_at: new Date().toISOString() }
    listSegment(page, segment)
  }
  return {
    downloads,
    rename: () => change({ name: 'VERSE' }),
    // Moved and finished again before this page asks once more.
    move() {
      change({
        start_ms: 40_000,
        end_ms: 52_000,
        duration_ms: 12_000,
        version: 2,
      })
      const { stem, tab } = status.data
      status = {
        ...status,
        data: {
          ...status.data,
          stem: { ...stem, stem_id: 55 },
          tab: { ...tab, tab_id: 89 },
        },
      }
    },
  }
}

// Where in its audio each sound started and how long that audio is, in
// seconds.
interface Sound {
  readonly from: number
  readonly duration: number
}

async function recordSounds(page: Page) {
  await page.addInitScript(() => {
    const sounds: Sound[] = []
    Object.assign(window, { sounds })
    const start = AudioBufferSourceNode.prototype.start
    AudioBufferSourceNode.prototype.start = function (when, offset, duration) {
      sounds.push({ from: offset ?? 0, duration: this.buffer?.duration ?? 0 })
      start.call(this, when, offset, duration)
    }
  })
}

const soundsOf = (page: Page) =>
  page.evaluate(() => (window as unknown as { sounds: Sound[] }).sounds)

// Opens 코러스 once its first guitar is ready to play.
async function openChorus(page: Page) {
  await recordSounds(page)
  await signIn(page)
  await sidebar(page)
    .getByRole('button', { name: /^코러스/ })
    .click()
  await expect(page).toHaveURL(`${HARNESS}?view=task&task=31`)
  await expect(range(page, '00:12.3–00:27.8')).toBeVisible()
  await expect(playing(page)).toHaveAttribute(
    'data-state',
    'ready',
    AUDIO_TIMEOUT,
  )
  await expect(player(page)).toContainText('/ 00:15.5')
}

// The waveform of the track that plays.
const playing = (page: Page) =>
  tracks(page).locator('[data-playing="true"] [data-state]')

// Focus on the window asks for the list at once. A refresh already on its
// way skips that, so the focus is sent until the change shows.
async function refreshUntil(page: Page, shown: () => Promise<void>) {
  await expect(async () => {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await shown()
  }).toPass()
}

const movedRangeShows = (page: Page) => () =>
  expect(range(page, '00:40.0–00:52.0')).toBeVisible({ timeout: 500 })

for (const input of ['original', 'separated'] as const)
  test(`a section moved and finished elsewhere plays its new guitar: ${input} input`, async ({
    page,
  }) => {
    const server = await serveChorus(page, input)
    await openChorus(page)
    expect(server.downloads).toEqual(['/stems/54/guitar.wav'])

    server.move()
    await refreshUntil(page, movedRangeShows(page))

    await expect
      .poll(() => server.downloads)
      .toEqual(['/stems/54/guitar.wav', '/stems/55/guitar.wav'])
    await expect(playing(page)).toHaveAttribute(
      'data-state',
      'ready',
      AUDIO_TIMEOUT,
    )
    await expect(player(page)).toContainText('/ 00:12.0')
    await playButton(page).click()
    await expect(pauseButton(page)).toBeVisible()
    // The whole new cut, from its own start.
    expect(await soundsOf(page)).toEqual([{ from: 0, duration: 12 }])
  })

test('a section renamed elsewhere keeps its guitar', async ({ page }) => {
  const server = await serveChorus(page, 'original')
  await openChorus(page)

  server.rename()
  await refreshUntil(page, () =>
    expect(heading(page)).toHaveText('벌스', { timeout: 500 }),
  )

  // Audio asked for again would show as loading from the same render on.
  expect(await playing(page).getAttribute('data-state')).toBe('ready')
  await playButton(page).click()
  await expect(pauseButton(page)).toBeVisible()
  expect(await soundsOf(page)).toEqual([{ from: 0, duration: 15.5 }])
  expect(server.downloads).toEqual(['/stems/54/guitar.wav'])
})

test('a section moved elsewhere while it plays changes its guitar once playback stops', async ({
  page,
}) => {
  const server = await serveChorus(page, 'original')
  await openChorus(page)
  await playButton(page).click()
  await expect(pauseButton(page)).toBeVisible()

  server.move()
  await refreshUntil(page, movedRangeShows(page))

  // The sound goes on uncut, under the waveform and the length it was made
  // with.
  await expect(pauseButton(page)).toBeVisible()
  await expect(playing(page)).toHaveAttribute('data-state', 'ready')
  await expect(player(page)).toContainText('/ 00:15.5')
  await expect(tracks(page).getByText('00:20', { exact: true })).toBeVisible()
  expect(await soundsOf(page)).toEqual([{ from: 0, duration: 15.5 }])
  expect(server.downloads).toEqual(['/stems/54/guitar.wav'])

  await pauseButton(page).click()
  await expect(player(page)).toContainText('/ 00:12.0')
  await expect(playing(page)).toHaveAttribute(
    'data-state',
    'ready',
    AUDIO_TIMEOUT,
  )
  await expect(tracks(page).getByText('00:50', { exact: true })).toBeVisible()
  expect(server.downloads).toEqual([
    '/stems/54/guitar.wav',
    '/stems/55/guitar.wav',
  ])
  await playButton(page).click()
  await expect(pauseButton(page)).toBeVisible()
  const sounds = await soundsOf(page)
  expect(sounds).toHaveLength(2)
  expect(sounds[1].duration).toBe(12)
})
