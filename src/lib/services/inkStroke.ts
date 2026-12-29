import type { Vec2 } from "@/lib/services/construct/types";
import { fmt } from "@/lib/services/construct/geometry2d";
import { parsePathCommands } from "@/lib/services/construct/pathParse";
import { AppError } from "@/lib/services/apiError";

/**
 * inkStroke — variable-width strokes: `x:w="2 14 3"` on a <path>, <line>,
 * <polyline> or <polygon> gives its stroke one width per anchor, so a line can
 * swell and taper like ink. The attribute and its meaning are xsvg's
 * (https://github.com/visioncortex/xsvg, MIT; docs/Specification.md §7.10);
 * the geometry is rewritten here with no dependency.
 *
 * SVG has a single stroke-width, so the stroke is compiled to a plain filled
 * outline. It is the union of convex pieces (one per flattened segment, plus
 * joins and caps), written as subpaths that all wind the same way: under a
 * nonzero fill that IS the union, whatever the path does, with no boolean
 * operation. Pure and deterministic.
 *
 * `tests/inkStroke.test.ts` compares it with the outlines xsvg writes.
 */

export interface InkStyle {
  readonly cap: "butt" | "round" | "square";
  readonly join: "miter" | "round" | "bevel";
  readonly miterLimit: number;
}

/** Flattening tolerance in canvas units (a 4K render is about 2 px a unit). */
const TOLERANCE = 0.05;
/** Coordinates are written to this many decimals. */
const PRECISION = 2;
/** Most characters the strokes of one fragment may compile to: past it, a mistake, not artwork. */
const MAX_OUTPUT = 8_000_000;
/** Most pieces one curve segment flattens to. */
const MAX_PIECES = 256;

interface Knot {
  readonly p: Vec2;
  /** Half the stroke's width here. */
  readonly r: number;
}

interface Skeleton {
  readonly knots: Knot[];
  readonly closed: boolean;
}

const sub = (a: Vec2, b: Vec2): Vec2 => [a[0] - b[0], a[1] - b[1]];
/** a + b·k */
const along = (a: Vec2, b: Vec2, k: number): Vec2 => [a[0] + b[0] * k, a[1] + b[1] * k];
const cross = (a: Vec2, b: Vec2): number => a[0] * b[1] - a[1] * b[0];
const dot = (a: Vec2, b: Vec2): number => a[0] * b[0] + a[1] * b[1];
const dist = (a: Vec2, b: Vec2): number => Math.hypot(a[0] - b[0], a[1] - b[1]);

function invalid(detail: string, hint: string): AppError {
  return new AppError("ARTWORK_INVALID", `x:w stroke: ${detail}`, hint);
}

// ---------- Path → skeleton (flattened points with a radius each) ----------

function cubicPoints(p0: Vec2, c1: Vec2, c2: Vec2, p3: Vec2): Vec2[] {
  // Wang's bound: the pieces needed to stay within the tolerance.
  const dd = Math.max(
    Math.hypot(p0[0] - 2 * c1[0] + c2[0], p0[1] - 2 * c1[1] + c2[1]),
    Math.hypot(c1[0] - 2 * c2[0] + p3[0], c1[1] - 2 * c2[1] + p3[1]),
  );
  const n = Math.min(MAX_PIECES, Math.max(1, Math.ceil(Math.sqrt((0.75 * dd) / TOLERANCE))));
  const out: Vec2[] = [];
  for (let i = 1; i < n; i++) {
    const t = i / n;
    const u = 1 - t;
    const [a, b, c, d] = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
    out.push([
      a * p0[0] + b * c1[0] + c * c2[0] + d * p3[0],
      a * p0[1] + b * c1[1] + c * c2[1] + d * p3[1],
    ]);
  }
  out.push(p3);
  return out;
}

/**
 * Flatten path data. Widths pair with anchors (the start of each subpath, then
 * the end of every command; Z returns to an anchor already counted) and run
 * linearly in arc length between them; a short list repeats its last value.
 */
function skeletons(d: string, widths: readonly number[]): Skeleton[] {
  const out: Skeleton[] = [];
  const radiusOf = (anchor: number) => Math.max(0, widths[Math.min(anchor, widths.length - 1)]) / 2;
  let anchor = -1;
  let knots: Knot[] = [];
  /** Points since the last anchor (a command can hold several curves). */
  let run: Vec2[] = [];
  const last = () => run[run.length - 1] ?? knots[knots.length - 1].p;

  const settle = (r1: number) => {
    const from = knots[knots.length - 1];
    const lengths: number[] = [];
    let total = 0;
    let prev = from.p;
    for (const p of run) {
      total += dist(prev, p);
      lengths.push(total);
      prev = p;
    }
    run.forEach((p, i) => {
      const f = total > 0 && i < run.length - 1 ? lengths[i] / total : 1;
      knots.push({ p, r: from.r + (r1 - from.r) * f });
    });
    run = [];
  };
  const flush = (closed: boolean) => {
    // Points that round to the same place would make pieces with no direction.
    const kept: Knot[] = [];
    for (const k of knots) {
      const before = kept[kept.length - 1];
      if (before && dist(before.p, k.p) < 1e-3) kept[kept.length - 1] = { p: before.p, r: Math.max(before.r, k.r) };
      else kept.push(k);
    }
    if (closed && kept.length > 1 && dist(kept[0].p, kept[kept.length - 1].p) < 1e-3) {
      const end = kept.pop() as Knot;
      kept[0] = { p: kept[0].p, r: Math.max(kept[0].r, end.r) };
    }
    if (kept.length > 0) out.push({ knots: kept, closed: closed && kept.length > 1 });
  };

  for (const { segment: s, anchor: isAnchor } of parsePathCommands(d, "x:w")) {
    if (s.kind === "M") {
      if (knots.length > 0) flush(false);
      anchor += 1;
      knots = [{ p: s.to, r: radiusOf(anchor) }];
      continue;
    }
    if (knots.length === 0) throw invalid("the path does not start with M", "Start the path data with an M command.");
    if (s.kind === "Z") {
      const start = knots[0];
      flush(true);
      // Drawing on after Z starts again at the same anchor.
      knots = [start];
      continue;
    }
    run.push(...(s.kind === "C" ? cubicPoints(last(), s.c1, s.c2, s.to) : [s.to]));
    if (isAnchor) {
      anchor += 1;
      settle(radiusOf(anchor));
    }
  }
  // A lone point is a dot, except the one left behind by a Z.
  if (knots.length > 1 || out.length === 0) flush(false);
  return out;
}

// ---------- Skeleton → pieces ----------

/** Subpaths that all wind the same way, for a nonzero fill. */
class Pieces {
  private readonly parts: string[] = [];

  polygon(points: readonly Vec2[]): void {
    let area = 0;
    for (let i = 0; i < points.length; i++) area += cross(points[i], points[(i + 1) % points.length]);
    if (Math.abs(area) < 1e-6) return;
    const ring = area > 0 ? points : [...points].reverse();
    this.parts.push(`M${ring.map(([x, y]) => `${fmt(x, PRECISION)} ${fmt(y, PRECISION)}`).join("L")}Z`);
  }

  disc([x, y]: Vec2, r: number): void {
    if (r <= 0) return;
    const R = fmt(r, PRECISION);
    const at = (px: number) => `${fmt(px, PRECISION)} ${fmt(y, PRECISION)}`;
    // Sweep 1 winds like a polygon of positive area.
    this.parts.push(`M${at(x - r)}A${R} ${R} 0 0 1 ${at(x + r)}A${R} ${R} 0 0 1 ${at(x - r)}Z`);
  }

  toString(): string {
    return this.parts.join("");
  }
}

/** One segment's piece: its unit tangent and its corners at both ends. */
interface Side {
  readonly t: Vec2;
  readonly start: readonly [Vec2, Vec2];
  readonly end: readonly [Vec2, Vec2];
}

/** Null when one end's disc holds the other's: the piece is that disc alone. */
function side(a: Knot, b: Knot, round: boolean, cut: { start: boolean; end: boolean }): Side | null {
  const len = dist(a.p, b.p);
  const t: Vec2 = [(b.p[0] - a.p[0]) / len, (b.p[1] - a.p[1]) / len];
  // Under round joins the sides are the two discs' common tangents, which
  // lean as the width changes; otherwise they join the cross-sections.
  const lean = round ? (a.r - b.r) / len : 0;
  if (Math.abs(lean) >= 1) return null;
  const up = Math.sqrt(1 - lean * lean);
  const left: Vec2 = [t[0] * lean - t[1] * up, t[1] * lean + t[0] * up];
  const right: Vec2 = [t[0] * lean + t[1] * up, t[1] * lean - t[0] * up];
  // An end that is cut straight across meets the leaning sides on the perpendicular.
  const corners = (k: Knot, square: boolean): readonly [Vec2, Vec2] =>
    square
      ? [along(k.p, [-t[1], t[0]], k.r / up), along(k.p, [t[1], -t[0]], k.r / up)]
      : [along(k.p, left, k.r), along(k.p, right, k.r)];
  return { t, start: corners(a, cut.start), end: corners(b, cut.end) };
}

function join(k: Knot, from: Side, to: Side, style: InkStyle, out: Pieces): void {
  const turn = cross(from.t, to.t);
  const straightOn = dot(from.t, to.t);
  // How far a straight edge across the corner falls short of the disc's rim.
  const half = Math.sqrt(Math.max(0, (1 + straightOn) / 2)); // cos of half the turn
  const sagitta = k.r * (1 - half);
  if (style.join === "round") {
    if (sagitta > TOLERANCE) out.disc(k.p, k.r);
    // A bend too slight to need the disc: fill the sliver between the two pieces' ends, which
    // lean with the sides and so need not cross at the point itself.
    else for (const [i, j] of [[0, 1], [1, 0]] as const) {
      out.polygon([from.end[j], from.end[i], to.start[i]]);
      out.polygon([to.start[j], from.end[i], to.start[i]]);
    }
    return;
  }
  // The outside of the bend: right of a left turn and the other way round.
  const i = turn > 0 ? 1 : 0;
  const [p, q] = [from.end[i], to.start[i]];
  if (style.join === "miter" && sagitta > TOLERANCE && half > 0 && 1 / half <= style.miterLimit) {
    const mid: Vec2 = [(p[0] + q[0]) / 2 - k.p[0], (p[1] + q[1]) / 2 - k.p[1]];
    const m = Math.hypot(mid[0], mid[1]);
    if (m > 1e-9) {
      out.polygon([k.p, p, along(k.p, mid, k.r / half / m), q]);
      return;
    }
  }
  out.polygon([k.p, p, q]);
}

function cap(k: Knot, outward: Vec2, style: InkStyle, out: Pieces): void {
  if (style.cap === "round") out.disc(k.p, k.r);
  if (style.cap !== "square") return;
  const across: Vec2 = [-outward[1] * k.r, outward[0] * k.r];
  const [l, r] = [along(k.p, across, 1), along(k.p, across, -1)];
  out.polygon([l, along(l, outward, k.r), along(r, outward, k.r), r]);
}

function draw({ knots, closed }: Skeleton, style: InkStyle, out: Pieces): void {
  if (knots.length === 1) {
    const [k] = knots;
    if (style.cap === "round") out.disc(k.p, k.r);
    if (style.cap === "square") {
      const { p, r } = k;
      out.polygon([[p[0] - r, p[1] - r], [p[0] + r, p[1] - r], [p[0] + r, p[1] + r], [p[0] - r, p[1] + r]]);
    }
    return;
  }
  const round = style.join === "round";
  const n = closed ? knots.length : knots.length - 1;
  const sides: (Side | null)[] = [];
  for (let i = 0; i < n; i++) {
    const [a, b] = [knots[i], knots[(i + 1) % knots.length]];
    const open = !closed && style.cap !== "round";
    const s = side(a, b, round, { start: open && i === 0, end: open && i === n - 1 });
    sides.push(s);
    if (s) out.polygon([s.start[0], s.end[0], s.end[1], s.start[1]]);
    else out.disc(a.r > b.r ? a.p : b.p, Math.max(a.r, b.r));
  }
  for (let i = closed ? 0 : 1; i < n; i++) {
    const [from, to] = [sides[(i + n - 1) % n], sides[i]];
    if (from && to) join(knots[i], from, to, style, out);
  }
  if (closed) return;
  const [first, second] = knots;
  const [beforeLast, end] = [knots[knots.length - 2], knots[knots.length - 1]];
  const unit = (v: Vec2): Vec2 => [v[0] / Math.hypot(v[0], v[1]), v[1] / Math.hypot(v[0], v[1])];
  cap(first, unit(sub(first.p, second.p)), style, out);
  cap(end, unit(sub(end.p, beforeLast.p)), style, out);
}

/** The region a variable-width stroke of `d` covers, as path data to fill nonzero. */
export function inkOutline(d: string, widths: readonly number[], style: InkStyle): string {
  const out = new Pieces();
  for (const s of skeletons(d, widths)) draw(s, style, out);
  return out.toString();
}

// ---------- Artwork: rewrite the elements that carry x:w ----------

/** Quoted values are consumed whole, so a ">" in one does not end the tag. */
const SHAPE_TAG = /<(path|line|polyline|polygon)\b((?:[^<>"']|"[^"]*"|'[^']*')*)>/g;
const ATTRIBUTE = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const HAS_INK = /\bx:w\s*=/;
const GEOMETRY = new Set(["d", "x1", "y1", "x2", "y2", "points"]);
const PAINT = new Set([
  "fill", "fill-opacity", "fill-rule",
  "stroke", "stroke-opacity", "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit",
  "stroke-dasharray", "stroke-dashoffset",
]);

function numbers(text: string): number[] {
  const tokens = text.split(/[\s,]+/).filter(Boolean);
  const values = tokens.map(Number);
  if (values.length === 0 || values.some((v) => !Number.isFinite(v))) {
    throw invalid(`"${text.slice(0, 40)}" is not a list of numbers`, 'Give one width per point of the path, like x:w="2 14 3".');
  }
  return values;
}

function pathOf(tag: string, attr: ReadonlyMap<string, string>): string {
  if (tag === "path") return attr.get("d") ?? "";
  if (tag === "line") {
    const at = (name: string) => attr.get(name) ?? "0";
    return `M${at("x1")} ${at("y1")}L${at("x2")} ${at("y2")}`;
  }
  const points = numbers(attr.get("points") ?? "");
  const pairs: string[] = [];
  for (let i = 0; i + 1 < points.length; i += 2) pairs.push(`${points[i]} ${points[i + 1]}`);
  return `M${pairs.join("L")}${tag === "polygon" ? "Z" : ""}`;
}

function pick<T extends string>(value: string | undefined, allowed: readonly T[], initial: T): T {
  return allowed.find((a) => a === value) ?? initial;
}

const write = (name: string, value: string) => ` ${name}="${value.replace(/"/g, "&quot;")}"`;

function lower(tag: string, body: string): string {
  if (!body.trimEnd().endsWith("/")) {
    throw invalid(`<${tag}> must be self-closing`, `Write <${tag} … x:w="…"/> with nothing inside it.`);
  }
  const attr = new Map<string, string>();
  for (const m of body.matchAll(ATTRIBUTE)) attr.set(m[1], m[2] ?? m[3] ?? "");
  // A style declaration wins over the attribute, as in SVG.
  const paint = new Map([...attr].filter(([name]) => PAINT.has(name)));
  const style = (attr.get("style") ?? "").split(";").filter((decl) => {
    const [name, ...value] = decl.split(":");
    if (!PAINT.has(name.trim())) return decl.trim() !== "";
    paint.set(name.trim(), value.join(":").trim());
    return false;
  });

  const widths = numbers(attr.get("x:w") ?? "");
  const stroke = paint.get("stroke");
  if (!stroke) throw invalid(`<${tag}> has no stroke of its own`, "Put stroke=\"…\" on the element that carries x:w.");

  const identity = [...attr]
    .filter(([name]) => !GEOMETRY.has(name) && !PAINT.has(name) && name !== "style" && name !== "x:w")
    .map(([name, value]) => write(name, value))
    .join("") + (style.length > 0 ? write("style", style.join(";")) : "");

  const d = pathOf(tag, attr);
  const miterLimit = Number(paint.get("stroke-miterlimit") ?? 4);
  const outline = stroke === "none" ? "" : inkOutline(d, widths, {
    cap: pick(paint.get("stroke-linecap"), ["butt", "round", "square"], "butt"),
    join: pick(paint.get("stroke-linejoin"), ["miter", "round", "bevel"], "miter"),
    miterLimit: Number.isFinite(miterLimit) ? miterLimit : 4,
  });
  const ink =
    write("fill", stroke) + write("fill-opacity", paint.get("stroke-opacity") ?? "1") +
    ` fill-rule="nonzero" stroke="none" d="${outline}"/>`;
  if (paint.get("fill") === "none") return `<path${identity}${ink}`;

  const own = ["fill", "fill-opacity", "fill-rule"]
    .flatMap((name) => (paint.has(name) ? [write(name, paint.get(name) as string)] : []))
    .join("");
  return `<g${identity}><path${own} stroke="none"${write("d", d)}/><path${ink}</g>`;
}

/** Does this fragment use variable-width strokes? */
export function hasInkStrokes(fragment: string): boolean {
  return HAS_INK.test(fragment);
}

/** Compile every `x:w` stroke of a fragment to a plain filled path. */
export function compileInkStrokes(fragment: string): string {
  if (!hasInkStrokes(fragment)) return fragment;
  let written = 0;
  return fragment.replace(SHAPE_TAG, (whole, tag: string, body: string) => {
    if (!HAS_INK.test(body)) return whole;
    const out = lower(tag, body);
    written += out.length;
    if (written > MAX_OUTPUT) throw invalid("too many points", "Use fewer or simpler x:w strokes in one fragment.");
    return out;
  });
}
