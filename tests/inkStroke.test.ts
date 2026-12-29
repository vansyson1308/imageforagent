import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { compileInkStrokes, inkOutline, type InkStyle } from "@/lib/services/inkStroke";
import { composeSvgDocument, renderArtwork, sanitizeSvg } from "@/lib/services/svgRenderer";
import { AppError } from "@/lib/services/apiError";
import fixture from "./fixtures/ink-strokes.json";

const style = (cap: string, join: string) => ({ cap, join, miterLimit: 4 }) as InkStyle;

/** Ink on paper, 0..255 a pixel, of an outline filled nonzero. */
async function ink(d: string): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-30 -30 360 220" width="720" height="440"><rect x="-30" y="-30" width="360" height="220" fill="#000"/><path fill="#fff" fill-rule="nonzero" d="${d}"/></svg>`;
  return sharp(Buffer.from(svg)).greyscale().raw().toBuffer();
}

function expectInvalid(fragment: string, message: RegExp): void {
  try {
    compileInkStrokes(fragment);
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe("ARTWORK_INVALID");
    expect((err as AppError).message).toMatch(message);
    return;
  }
  throw new Error(`Expected rejection for: ${fragment.slice(0, 80)}`);
}

describe("inkOutline", () => {
  it.each(fixture.cases)("covers what xsvg covers: $d $cap/$join", async ({ d, widths, cap, join, xsvg }) => {
    const [ours, theirs] = await Promise.all([ink(inkOutline(d, widths, style(cap, join))), ink(xsvg)]);
    let difference = 0;
    let area = 0;
    for (let i = 0; i < ours.length; i++) {
      difference += Math.abs(ours[i] - theirs[i]);
      area += theirs[i];
    }
    expect(area).toBeGreaterThan(0);
    expect(difference / area).toBeLessThan(0.01);
  });

  it("pairs one width with each command, however many curves an arc becomes", () => {
    const d = "M0 0 A50 50 0 1 1 100 0 L200 0";
    // The last anchor is the third: its width shows at x = 200.
    const end = inkOutline(d, [2, 4, 40], style("butt", "miter"));
    expect(end).toMatch(/200 -20/);
    expect(end).toMatch(/200 20/);
  });

  it("repeats the last width, and draws a negative one as nothing", () => {
    expect(inkOutline("M0 0L10 0L20 0", [4], style("butt", "miter"))).toBe(inkOutline("M0 0L10 0L20 0", [4, 4, 4], style("butt", "miter")));
    expect(inkOutline("M0 0L10 0", [-5], style("round", "round"))).toBe("");
  });

  it("draws a point as a dot only when the cap has one", () => {
    expect(inkOutline("M5 5L5 5", [10], style("butt", "miter"))).toBe("");
    expect(inkOutline("M5 5L5 5", [10], style("round", "miter"))).toContain("A5 5");
    expect(inkOutline("M5 5L5 5", [10], style("square", "miter"))).toBe("M0 0L10 0L10 10L0 10Z");
  });

  it("is deterministic", () => {
    const d = "M10 80 C40 10 65 10 95 80 S150 150 180 80 Z";
    expect(inkOutline(d, [3, 20, 7], style("round", "round"))).toBe(inkOutline(d, [3, 20, 7], style("round", "round")));
  });
});

describe("compileInkStrokes", () => {
  it("leaves artwork without x:w untouched, byte for byte", () => {
    const svg = '<g><path d="M0 0L9 9" stroke-width="3" stroke="#123"/><text>x:w</text></g>';
    expect(compileInkStrokes(svg)).toBe(svg);
  });

  it("keeps the element's identity and paints the outline with its stroke", () => {
    const out = compileInkStrokes('<path id="brow" class="a" transform="rotate(4)" d="M0 0L10 0" x:w="2 4" fill="none" stroke="url(#g)" stroke-opacity="0.5" stroke-width="9"/>');
    expect(out).toBe('<path id="brow" class="a" transform="rotate(4)" fill="url(#g)" fill-opacity="0.5" fill-rule="nonzero" stroke="none" d="M0 -1L10 -2L10 2L0 1Z"/>');
  });

  it("keeps a filled shape under its stroke", () => {
    const out = compileInkStrokes('<polygon id="leaf" points="0,0 10,0 10,10" x:w="1 2 3" fill="#0a0" stroke="#050"/>');
    expect(out).toMatch(/^<g id="leaf"><path fill="#0a0" stroke="none" d="M0 0L10 0L10 10Z"\/><path fill="#050"/);
    expect(out.endsWith("</g>")).toBe(true);
  });

  it("reads paint from style, which wins, and leaves the rest of the style", () => {
    const out = compileInkStrokes('<line x1="0" y1="0" x2="10" y2="0" x:w="2" stroke="red" style="stroke:#00f; fill:none; opacity:.5"/>');
    expect(out).toContain('fill="#00f"');
    expect(out).toContain('opacity:.5');
    expect(out).not.toContain("red");
  });

  it("reads a tag to its end when a quoted value holds a >", () => {
    const out = compileInkStrokes('<path aria-label="a > b" d="M0 0L10 0" x:w="2" fill="none" stroke="#000"/><rect width="5"/>');
    expect(out).toContain('aria-label="a > b"');
    expect(out).toContain('<rect width="5"/>');
    expect(out).not.toContain("x:w");
  });

  it("says what to fix", () => {
    expectInvalid('<path d="M0 0L9 9" x:w="2 wide" stroke="#000"/>', /not a list of numbers/);
    expectInvalid('<path d="M0 0L9 9" x:w="" stroke="#000"/>', /not a list of numbers/);
    expectInvalid('<path d="M0 0L9 9" x:w="2"/>', /no stroke of its own/);
    expectInvalid('<path d="M0 0L9 9" x:w="2" stroke="#000"></path>', /self-closing/);
    const many = '<path d="M0 0' + "C900 0 0 900 900 900 0 0 900 0 0 0".repeat(400) + '" x:w="40" fill="none" stroke="#000" stroke-linejoin="round"/>';
    expectInvalid(many.repeat(8), /too many points/);
  });

  it("does not stall on a tag that never closes", () => {
    const started = performance.now();
    const open = `<path x:w="1" ${'a="b" '.repeat(40_000)}`;
    expect(compileInkStrokes(open)).toBe(open);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("x:w through the renderer", () => {
  const body = '<rect width="1920" height="1080" fill="#fff"/><path d="M200 540 L1720 540" x:w="4 200" fill="none" stroke="#000"/>';

  it("passes the sanitizer and leaves a document any SVG renderer reads", () => {
    expect(() => sanitizeSvg(body, "frame")).not.toThrow();
    expect(composeSvgDocument('<symbol id="s"><path d="M0 0L9 0" x:w="1 3" fill="none" stroke="#000"/></symbol>', body, "16:9", "1K")).not.toContain("x:w");
  });

  it("draws a line that grows along its length", async () => {
    const png = await renderArtwork(null, body, "16:9", "1K");
    const { data, info } = await sharp(png).greyscale().raw().toBuffer({ resolveWithObject: true });
    const height = (x: number) => {
      let dark = 0;
      for (let y = 0; y < info.height; y++) if (data[(y * info.width + Math.round((x * info.width) / 1920)) * info.channels] < 128) dark++;
      return (dark * 1080) / info.height;
    };
    expect(height(300)).toBeLessThan(25);
    expect(height(960)).toBeGreaterThan(95);
    expect(height(960)).toBeLessThan(110);
    expect(height(1700)).toBeGreaterThan(190);
  });

  it("reports a bad width list as an artwork error with its hint", async () => {
    await expect(renderArtwork(null, '<path d="M0 0L9 9" x:w="thick" stroke="#000"/>', "16:9", "1K")).rejects.toMatchObject({ code: "ARTWORK_INVALID", hint: expect.stringContaining("x:w") });
  });
});
