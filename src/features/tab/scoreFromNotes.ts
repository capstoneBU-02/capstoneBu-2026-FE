import type {
  TabBar,
  TabBeat,
  TabDuration,
  TabNote,
  TabScore,
} from './model.ts'
import { MAX_BARS, MAX_BEATS_PER_BAR } from './parseTabScore.ts'

// Turns notes already placed on a beat grid into bars the renderer can draw.
// 12 ticks per quarter beat supports both sixteenths (3 ticks) and triplets
// (4 ticks per eighth triplet, 8 per quarter triplet). Notes on one onset form
// a chord, and lengths across beat types or bar lines go on as ties.

export interface PlacedNote {
  // Seconds from the start of the section.
  readonly startSeconds: number
  // Quarter-note beats from the first bar's first downbeat.
  readonly beat: number
  // Length in quarter-note beats.
  readonly beats: number
  // 1 is the highest-pitched string.
  readonly string: number
  readonly fret: number
  // 0 to 1; the surer note keeps a string two notes share.
  readonly confidence: number
  readonly lowConfidence?: boolean
  readonly playable?: boolean
}

export interface NoteTranscription {
  // Pitch names, highest string first, as in TabScore.
  readonly tuning: readonly string[]
  readonly timeSignature: readonly [number, number]
  readonly tempoBpm: number
  readonly notes: readonly PlacedNote[]
}

const TICKS_PER_BEAT = 12

interface Piece {
  readonly ticks: number
  readonly duration: TabDuration
  readonly dotted: boolean
  readonly tuplet?: 3
}

// Longest first; a sixteenth takes no dot.
const PIECES: readonly Piece[] = [
  { ticks: 48, duration: 1, dotted: false },
  { ticks: 36, duration: 2, dotted: true },
  { ticks: 24, duration: 2, dotted: false },
  { ticks: 18, duration: 4, dotted: true },
  { ticks: 12, duration: 4, dotted: false },
  { ticks: 9, duration: 8, dotted: true },
  { ticks: 6, duration: 8, dotted: false },
  { ticks: 3, duration: 16, dotted: false },
]

const TRIPLET_PIECES: readonly Piece[] = [
  { ticks: 8, duration: 4, dotted: false, tuplet: 3 },
  { ticks: 4, duration: 8, dotted: false, tuplet: 3 },
]

// 12 ticks per quarter beat. A sound holds its chord; a rest has no notes.
interface Span {
  readonly start: number
  readonly end: number
  readonly notes: readonly TabNote[]
}

const tickOf = (beats: number) => Math.round(beats * TICKS_PER_BEAT)

// Map.groupBy is newer than the browsers this app supports.
function groupBy<T>(
  items: readonly T[],
  keyOf: (item: T) => number,
): ReadonlyMap<number, readonly T[]> {
  const groups = new Map<number, T[]>()
  for (const item of items) {
    const key = keyOf(item)
    groups.set(key, [...(groups.get(key) ?? []), item])
  }
  return groups
}

// One note per string, the surest, lowest string number first.
function surestPerString(notes: readonly PlacedNote[]): PlacedNote[] {
  return [...groupBy(notes, (note) => note.string).values()]
    .map((same) =>
      same.reduce((kept, note) =>
        note.confidence > kept.confidence ? note : kept,
      ),
    )
    .sort((a, b) => a.string - b.string)
}

const tabNoteOf = ({
  string,
  fret,
  lowConfidence,
  playable,
}: PlacedNote): TabNote => ({
  string,
  fret,
  hammerOn: false,
  tieFromPrevious: false,
  ...(lowConfidence ? { lowConfidence: true } : {}),
  ...(playable === false ? { playable: false } : {}),
})

// Each onset sounds until the last of its kept notes ends, up to the next
// onset. A note's end snaps on its own so triplets and sixteenths keep exact ticks.
function soundsOf(notes: readonly PlacedNote[]): readonly Span[] {
  const onsets = [...groupBy(notes, (note) => tickOf(note.beat))].sort(
    ([a], [b]) => a - b,
  )
  return onsets.map(([tick, group], index) => {
    const kept = surestPerString(group)
    const end = Math.max(
      ...kept.map((note) => Math.max(tick + 3, tickOf(note.beat + note.beats))),
    )
    const next = onsets[index + 1]?.[0] ?? Infinity
    return {
      start: tick,
      end: Math.min(end, next),
      notes: kept.map(tabNoteOf),
    }
  })
}

function withRests(
  sounds: readonly Span[],
  from: number,
  to: number,
): readonly Span[] {
  const rest = (start: number, end: number): Span[] =>
    end > start ? [{ start, end, notes: [] }] : []
  return [
    ...sounds.flatMap((sound, index) => [
      ...rest(sounds[index - 1]?.end ?? from, sound.start),
      sound,
    ]),
    ...rest(sounds.at(-1)?.end ?? from, to),
  ]
}

function piecesOf(ticks: number): readonly Piece[] {
  const piece = PIECES.find((item) => item.ticks <= ticks)
  return piece ? [piece, ...piecesOf(ticks - piece.ticks)] : []
}

function tripletPiecesOf(ticks: number): readonly Piece[] {
  const pool = ticks % 4 === 0 ? TRIPLET_PIECES : [...TRIPLET_PIECES, ...PIECES]
  const piece = pool.find((item) => item.ticks <= ticks)
  return piece ? [piece, ...tripletPiecesOf(ticks - piece.ticks)] : []
}

function soundPiecesOf(from: number, to: number): readonly Piece[] {
  const pieces: Piece[] = []
  let at = from
  while (at < to) {
    const beatEnd =
      Math.floor(at / TICKS_PER_BEAT) * TICKS_PER_BEAT + TICKS_PER_BEAT
    if (at % 3 !== 0) {
      const subEnd = Math.min(to, beatEnd)
      pieces.push(...tripletPiecesOf(subEnd - at))
      at = subEnd
    } else if (to % 3 !== 0 && to < beatEnd) {
      pieces.push(...tripletPiecesOf(to - at))
      at = to
    } else {
      const straightEnd =
        to % 3 === 0 ? to : Math.floor(to / TICKS_PER_BEAT) * TICKS_PER_BEAT
      if (straightEnd > at) {
        pieces.push(...piecesOf(straightEnd - at))
        at = straightEnd
      } else {
        pieces.push(...tripletPiecesOf(to - at))
        at = to
      }
    }
  }
  return pieces
}

// A rest of a beat or more starts a multiple of its own length into the bar,
// so a half rest takes the first or the second half of a 4/4 bar; a shorter
// one stays inside its beat. Rests leave out the dotted quarter (18 ticks).
const REST_PIECES = PIECES.filter((piece) => piece.ticks !== 18)

function fitsRest(ticks: number, at: number, to: number, barStart: number) {
  const intoBar = at - barStart
  return (
    at + ticks <= to &&
    (ticks >= TICKS_PER_BEAT
      ? intoBar % ticks === 0
      : (intoBar % TICKS_PER_BEAT) + ticks <= TICKS_PER_BEAT)
  )
}

function restPiecesOf(from: number, to: number, barStart: number): Piece[] {
  const pieces: Piece[] = []
  let at = from
  while (at < to) {
    const beatStart = Math.floor(at / TICKS_PER_BEAT) * TICKS_PER_BEAT
    const beatEnd = beatStart + TICKS_PER_BEAT
    const subEnd = Math.min(to, beatEnd)
    if (at % 3 !== 0 || (subEnd < beatEnd && subEnd % 3 !== 0)) {
      const piece =
        at + 8 <= subEnd && (at === beatStart || at + 8 === beatEnd)
          ? TRIPLET_PIECES[0]
          : (TRIPLET_PIECES.find((item) => item.ticks <= subEnd - at) ??
            PIECES.find((item) => item.ticks <= subEnd - at)!)
      pieces.push(piece)
      at += piece.ticks
    } else {
      const straightTo =
        to % 3 === 0 ? to : Math.floor(to / TICKS_PER_BEAT) * TICKS_PER_BEAT
      const cap = straightTo > at ? straightTo : subEnd
      const piece = REST_PIECES.find((item) =>
        fitsRest(item.ticks, at, cap, barStart),
      )!
      pieces.push(piece)
      at += piece.ticks
    }
  }
  return pieces
}

// The part of a span from one tick to another, in the bar that starts at
// `barStart`. Every piece after the span's first holds the sound on.
function beatsOf(
  span: Span,
  from: number,
  to: number,
  barStart: number,
): TabBeat[] {
  const pieces =
    span.notes.length === 0
      ? restPiecesOf(from, to, barStart)
      : soundPiecesOf(from, to)
  return pieces.map((piece, index) => {
    const tied = index > 0 || from > span.start
    return {
      duration: piece.duration,
      dotted: piece.dotted,
      ...(piece.tuplet === 3 ? { tuplet: 3 as const } : {}),
      palmMute: false,
      notes: span.notes.map((note) => ({ ...note, tieFromPrevious: tied })),
    }
  })
}

function barBeats(spans: readonly Span[], start: number, end: number) {
  return spans
    .filter((span) => span.start < end && span.end > start)
    .flatMap((span) =>
      beatsOf(
        span,
        Math.max(span.start, start),
        Math.min(span.end, end),
        start,
      ),
    )
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2
}

interface Meter {
  readonly beatsPerBar: number
  readonly beatSeconds: number
  readonly firstBar: number
  readonly count: number
}

// Where each bar's downbeat sounds, by the middle of what its notes say, so
// a stray note does not move it. Null for a bar that starts no note.
function heardDownbeats(
  notes: readonly PlacedNote[],
  meter: Meter,
): readonly (number | null)[] {
  const { beatsPerBar, beatSeconds, firstBar, count } = meter
  const byBar = groupBy(notes, (note) =>
    Math.floor(tickOf(note.beat) / (beatsPerBar * TICKS_PER_BEAT)),
  )
  return Array.from({ length: count }, (_, index) => {
    const downbeat = (firstBar + index) * beatsPerBar
    const own = byBar.get(firstBar + index)
    return own
      ? median(
          own.map(
            (note) => note.startSeconds - (note.beat - downbeat) * beatSeconds,
          ),
        )
      : null
  })
}

// A bar with no note of its own lies evenly between its neighbours, or a
// bar's length after the last bar heard. The first bar always starts a note.
function filled(
  heard: readonly (number | null)[],
  barSeconds: number,
): readonly number[] {
  return heard.map((time, index) => {
    if (time !== null) return time
    const before = heard.findLastIndex((t, i) => i < index && t !== null)
    const after = heard.findIndex((t, i) => i > index && t !== null)
    const from = heard[before]!
    if (after === -1) return from + (index - before) * barSeconds
    const to = heard[after]!
    return from + ((to - from) * (index - before)) / (after - before)
  })
}

// From 0 s, so a pickup bar starts with the section, and each bar at least
// a sixteenth after the one before.
function forward(times: readonly number[], gap: number): readonly number[] {
  return times.reduce<number[]>((kept, time) => {
    const previous = kept.at(-1)
    const next =
      previous === undefined
        ? Math.max(0, time)
        : Math.max(time, previous + gap)
    return [...kept, next]
  }, [])
}

// The screen draws at most MAX_BEATS_PER_BAR beats to a bar, and a far
// longer bar could split a held note one call deep for every whole note.
function canConvert({ notes, timeSignature, tempoBpm }: NoteTranscription) {
  const [beatsPerBar, unit] = timeSignature
  return (
    notes.length > 0 &&
    unit === 4 &&
    Number.isInteger(beatsPerBar) &&
    beatsPerBar > 0 &&
    beatsPerBar <= MAX_BEATS_PER_BAR &&
    Number.isFinite(tempoBpm) &&
    tempoBpm > 0 &&
    notes.every((note) => note.beat >= 0)
  )
}

// Null when there is nothing to draw, the meter is not in quarter notes or
// the notes run past the bars or beats the screen draws.
export function scoreFromNotes(input: NoteTranscription): TabScore | null {
  if (!canConvert(input)) return null
  const [beatsPerBar] = input.timeSignature
  const barTicks = beatsPerBar * TICKS_PER_BEAT
  const sounds = soundsOf(input.notes)
  const firstBar = Math.floor(sounds[0].start / barTicks)
  const lastBar = Math.ceil(sounds.at(-1)!.end / barTicks)
  if (lastBar - firstBar > MAX_BARS) return null
  const spans = withRests(sounds, firstBar * barTicks, lastBar * barTicks)
  const beatSeconds = 60 / input.tempoBpm
  const barSeconds = beatsPerBar * beatSeconds
  const meter = {
    beatsPerBar,
    beatSeconds,
    firstBar,
    count: lastBar - firstBar,
  }
  const times = forward(
    filled(heardDownbeats(input.notes, meter), barSeconds),
    beatSeconds / 4,
  )
  const bars: TabBar[] = times.map((startSeconds, index) => {
    const number = index + 1
    const start = (firstBar + index) * barTicks
    return {
      number,
      startSeconds,
      beats: barBeats(spans, start, start + barTicks),
    }
  })
  return {
    tuning: [...input.tuning],
    timeSignature: [...input.timeSignature],
    bars,
    endSeconds: times.at(-1)! + barSeconds,
  }
}
