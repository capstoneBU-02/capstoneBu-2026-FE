import type { ComparisonRegion } from './model.ts'

// Converts between the baseline sound and the performance file. The server
// reports only the region boundaries, so times between them follow a straight
// line from one known pair to the next. The waveform and track switching share
// this map, so what is drawn and what is heard stay at the same place.

type RegionTimes = Pick<
  ComparisonRegion,
  | 'startSeconds'
  | 'endSeconds'
  | 'performanceStartSeconds'
  | 'performanceEndSeconds'
  | 'unavailableReason'
>

interface Anchor {
  readonly baseline: number
  readonly performance: number
}

type Clock = keyof Anchor

export interface TimeMap {
  toPerformance(baselineSeconds: number): number
  toBaseline(performanceSeconds: number): number
}

const SAME_TIME: TimeMap = {
  toPerformance: (seconds) => seconds,
  toBaseline: (seconds) => seconds,
}

function isLength(seconds: number) {
  return Number.isFinite(seconds) && seconds > 0
}

// The API counts whole milliseconds, while the section and file lengths are
// measured apart from it, so the same edge can differ by one.
function isSameMoment(a: number, b: number) {
  return Math.round(Math.abs(a - b) * 1_000) <= 1
}

// A place the server could not align says nothing about where the two meet.
// Regions may overlap, so the boundaries are ordered one by one.
function regionAnchors(regions: readonly RegionTimes[]): readonly Anchor[] {
  return regions
    .filter((region) => region.unavailableReason !== 'UNCLEAR_ALIGNMENT')
    .flatMap((region) => [
      {
        baseline: region.startSeconds,
        performance: region.performanceStartSeconds,
      },
      {
        baseline: region.endSeconds,
        performance: region.performanceEndSeconds,
      },
    ])
    .sort((a, b) => a.baseline - b.baseline || a.performance - b.performance)
}

function midpoint(anchors: readonly Anchor[]): Anchor {
  const mean = (clock: Clock) =>
    anchors.reduce((total, anchor) => total + anchor[clock], 0) / anchors.length
  return { baseline: mean('baseline'), performance: mean('performance') }
}

function inMilliseconds(seconds: number) {
  return Math.round(seconds * 1_000)
}

// Regions that touch report their shared edge once each. The server cuts
// overlapping regions apart in a straight line, so the two can place that
// edge a few hundredths of a second apart in the performance. The edge is
// taken to lie halfway between them.
function withSharedEdgesJoined(anchors: readonly Anchor[]): readonly Anchor[] {
  const firsts = anchors.flatMap((anchor, index) =>
    index > 0 &&
    inMilliseconds(anchors[index - 1].baseline) ===
      inMilliseconds(anchor.baseline)
      ? []
      : [index],
  )
  return firsts.map((first, index) =>
    midpoint(anchors.slice(first, firsts[index + 1])),
  )
}

function rises(from: Anchor, to: Anchor) {
  return to.baseline > from.baseline && to.performance > from.performance
}

function contradicts(anchor: Anchor, other: Anchor) {
  return anchor !== other && !rises(anchor, other) && !rises(other, anchor)
}

// The boundary that goes against the most others is left out first, until
// the rest agree. When boundaries go against each other in equal measure
// there is no telling which is right, so all of them are left out and the
// time between follows the boundaries around them.
function agreeing(anchors: readonly Anchor[]): readonly Anchor[] {
  const counts = anchors.map(
    (anchor) => anchors.filter((other) => contradicts(anchor, other)).length,
  )
  const most = Math.max(0, ...counts)
  if (most === 0) return anchors
  return agreeing(anchors.filter((_, index) => counts[index] < most))
}

// A region at the section edge knows that edge better than the file length.
// A boundary past either edge is left out.
function anchorsFor(
  regions: readonly RegionTimes[],
  sectionSeconds: number,
  performanceSeconds: number,
): readonly Anchor[] {
  const start: Anchor = { baseline: 0, performance: 0 }
  const end: Anchor = {
    baseline: sectionSeconds,
    performance: performanceSeconds,
  }
  const inner = agreeing(withSharedEdgesJoined(regionAnchors(regions)))
  const first = inner[0]
  const last = inner.at(-1)
  const from =
    first &&
    (isSameMoment(first.baseline, start.baseline) ||
      isSameMoment(first.performance, start.performance))
      ? first
      : start
  const to =
    last &&
    (isSameMoment(last.baseline, end.baseline) ||
      isSameMoment(last.performance, end.performance))
      ? last
      : end
  if (!rises(from, to)) return [start, end]
  const inside = inner.filter(
    (anchor) => rises(from, anchor) && rises(anchor, to),
  )
  return [from, ...inside, to]
}

function convert(
  anchors: readonly Anchor[],
  from: Clock,
  to: Clock,
  seconds: number,
) {
  if (Number.isNaN(seconds)) return anchors[0][to]
  const next = anchors.findIndex((anchor) => anchor[from] >= seconds)
  if (next === 0) return anchors[0][to]
  if (next < 0) return anchors[anchors.length - 1][to]
  const before = anchors[next - 1]
  const after = anchors[next]
  const progress = (seconds - before[from]) / (after[from] - before[from])
  return before[to] + progress * (after[to] - before[to])
}

export function createTimeMap(
  regions: readonly RegionTimes[],
  sectionSeconds: number,
  performanceSeconds: number,
): TimeMap {
  if (!isLength(sectionSeconds) || !isLength(performanceSeconds))
    return SAME_TIME
  const anchors = anchorsFor(regions, sectionSeconds, performanceSeconds)
  return {
    toPerformance: (seconds) =>
      convert(anchors, 'baseline', 'performance', seconds),
    toBaseline: (seconds) =>
      convert(anchors, 'performance', 'baseline', seconds),
  }
}
