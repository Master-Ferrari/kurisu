import assert from "node:assert/strict";
import test from "node:test";
import { PALETTE } from "./public/modules/constants.js";
import {
  isMathCodeFence,
  latexToUnicode,
  matchInlineDollarMath,
  replaceInlineLatexToUnicode,
} from "./public/modules/latex.js";
import {
  computeMathImageCells,
  createMathJaxConfig,
  prepareMathSvgDataUrl,
  setMathFontMetrics,
} from "./public/modules/math-renderer.js";
import {
  parseInlineMarkdown,
  parseMessageBlocks,
  renderMarkdownBlocksToItems,
  stripInlineMdPlain,
} from "./public/modules/markdown.js?v=3.0.12";
import { buildMessageSelectionRegion } from "./public/framemono/selection.js";

test("latexToUnicode converts symbols, fractions, roots, scripts, text, and environments", () => {
  assert.equal(latexToUnicode("\\alpha \\le \\beta \\implies x^2 + y^2 = r^2"), "α ≤ β ⇒ x² + y² = r²");
  assert.equal(latexToUnicode("\\frac{1}{2}"), "1/2");
  assert.equal(latexToUnicode("\\frac{a + b}{c}"), "(a + b)/c");
  assert.equal(
    latexToUnicode("\\text{темп} = \\dfrac{\\text{доля\\_времени}}{\\text{доля\\_квоты}}"),
    "темп = доля_времени/доля_квоты"
  );
  assert.equal(latexToUnicode("\\sqrt{x}"), "√x");
  assert.equal(latexToUnicode("\\sqrt{x^2 + 1}"), "√(x² + 1)");
  assert.equal(latexToUnicode("\\sqrt[3]{8}"), "³√8");
  assert.equal(latexToUnicode("\\sum_{i=1}^{n} a_i"), "∑ᵢ₌₁ⁿ aᵢ");
  assert.equal(latexToUnicode("x \\in \\mathbb{R}^n"), "x ∈ ℝⁿ");
  assert.equal(latexToUnicode("\\binom{n}{k}"), "C(n, k)");
  assert.equal(latexToUnicode("\\operatorname{clamp}(\\text{остаток\\_\\%}, 0, 100)"), "clamp(остаток_%, 0, 100)");
  assert.equal(
    latexToUnicode("\\begin{cases} 1, & x > 0 \\\\ 0, & x \\le 0 \\end{cases}"),
    "{ 1, x > 0; 0, x ≤ 0 }"
  );
  assert.equal(latexToUnicode("\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}"), "(a, b; c, d)");
});

test("inline LaTeX parser renders $...$ and \\(...\\) while ignoring currency and inline code", () => {
  const runs = parseInlineMarkdown("формула $x^2 + y^2 = r^2$ и \\(\\alpha \\le \\beta\\) тут", { color: PALETTE.foreground });
  const text = runs.map((r) => r.text).join("");
  assert.equal(text, "формула x² + y² = r² и α ≤ β тут");
  assert.ok(runs.some((r) => r.text === "x² + y² = r²" && r.color === PALETTE.codeInk));
  assert.ok(runs.some((r) => r.text === "α ≤ β" && r.color === PALETTE.codeInk));

  // Currency and shell vars must NOT trigger math
  for (const raw of ["цена $5 и $10", "от $5 до $10.", "$5+$10", "переменная $env:TEMP", "остаток $100"]) {
    const plainRuns = parseInlineMarkdown(raw, { color: PALETTE.foreground });
    assert.equal(plainRuns.map((r) => r.text).join(""), raw);
  }
  assert.equal(parseInlineMarkdown("\\$5 и \\$10", { color: PALETTE.foreground }).map((r) => r.text).join(""), "$5 и $10");
  assert.equal(parseInlineMarkdown("код `$x^2$` и $x^2$", { color: PALETTE.foreground }).map((r) => r.text).join(""), "код $x^2$ и x²");

  assert.equal(matchInlineDollarMath("$x$", 0)?.tex, "x");
  assert.equal(matchInlineDollarMath("$ 5 $", 0), null);
  assert.equal(replaceInlineLatexToUnicode("a `$x$` $y^2$ \\(\\pi\\)"), "a `$x$` y² π");
  assert.equal(stripInlineMdPlain("$\\alpha \\le \\beta$"), "α ≤ β");
});

test("parseMessageBlocks extracts display math blocks ($$, \\[\\], math/latex fences) cleanly", () => {
  const src = [
    "вводный текст",
    "$$E = mc^2$$",
    "$$",
    "\\begin{cases}",
    "a, & x > 0 \\\\",
    "b, & x \\le 0",
    "\\end{cases}",
    "$$",
    "\\[\\int_0^1 x^2 \\, dx = \\frac{1}{3}\\]",
    "```math",
    "\\nabla \\cdot E = \\frac{\\rho}{\\varepsilon_0}",
    "```",
    "```latex",
    "\\documentclass{article}",
    "\\begin{document}hi\\end{document}",
    "```",
    "```js",
    "const s = '$$not math$$';",
    "```",
  ].join("\n");

  const blocks = parseMessageBlocks(src);
  const mathBlocks = blocks.filter((b) => b.kind === "math");
  assert.equal(mathBlocks.length, 4);
  assert.equal(mathBlocks[0].content, "E = mc^2");
  assert.match(mathBlocks[1].content, /\\begin\{cases\}/);
  assert.equal(mathBlocks[2].content, "\\int_0^1 x^2 \\, dx = \\frac{1}{3}");
  assert.equal(mathBlocks[3].content, "\\nabla \\cdot E = \\frac{\\rho}{\\varepsilon_0}");

  const codeBlocks = blocks.filter((b) => b.kind === "code");
  assert.equal(codeBlocks.length, 2);
  assert.equal(codeBlocks[0].lang, "latex");
  assert.equal(codeBlocks[1].lang, "js");
  assert.equal(isMathCodeFence("latex", "a + b = c"), true);
  assert.equal(isMathCodeFence("latex", "\\documentclass{article}"), false);

  // Streaming unclosed $$ block
  const streamingBlocks = parseMessageBlocks("текст\n$$\n\\frac{a}{b}", { allowUnclosedFence: true });
  const unclosed = streamingBlocks.find((b) => b.kind === "math");
  assert.ok(unclosed && unclosed.unclosed === true);
});

test("prepareMathSvgDataUrl bakes theme colors/padding and computeMathImageCells sizes proportionally", () => {
  const cfg = createMathJaxConfig();
  assert.ok(cfg.loader.load.includes("[tex]/textmacros"));
  assert.ok(cfg.tex.packages["[+]"].includes("textmacros"));
  assert.equal(cfg.svg.fontCache, "local");
  const sampleSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="8ex" height="2.2ex" viewBox="0 -850 3800 950" style="vertical-align:-0.2ex;">' +
    '<g stroke="currentColor" fill="currentColor"><path d="M0 0h100"/></g></svg>';
  const res = prepareMathSvgDataUrl(sampleSvg, {
    fontSize: 14,
    bg: "#130e20",
    fg: "#eee2ee",
    negColor: "#ff6b98",
  });
  assert.ok(res.dataUrl.startsWith("data:image/svg+xml;charset=utf-8,"));
  const decoded = decodeURIComponent(res.dataUrl.slice("data:image/svg+xml;charset=utf-8,".length));
  assert.ok(!decoded.includes("currentColor"), "must bake fg ink instead of currentColor");
  assert.ok(decoded.includes('fill="#130e20"'), "must paint solid theme background");
  assert.ok(decoded.includes('fill="#eee2ee"'), "must bake theme foreground");
  assert.ok(res.width > 50 && res.width < 150, `expected compact width for E=mc^2, got ${res.width}`);
  assert.ok(res.height >= 24 && res.height < 60, `expected compact height for E=mc^2, got ${res.height}`);

  // Short formula stays compact; wide formula scales down to pane width
  setMathFontMetrics(14, "monospace", 9, 16);
  const shortCells = computeMathImageCells(res.width, res.height, 56);
  assert.ok(shortCells.imgW <= 14, `short formula should not stretch full width, got ${shortCells.imgW}`);
  assert.equal(shortCells.imgH, 2);

  const wideCells = computeMathImageCells(540, 120, 30);
  assert.equal(wideCells.imgW, 30);
  assert.ok(wideCells.imgH >= 4 && wideCells.imgH <= 6);
});

test("renderMarkdownBlocksToItems renders math block with MathJax SVG, toggle, preview, and clean selection", () => {
  const prevWindow = globalThis.window;
  const fakeSvgOuter =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -900 4200 1050"><g stroke="currentColor" fill="currentColor"><path d="M0 0h10"/></g></svg>';
  globalThis.window = {
    MathJax: {
      tex2svg() {
        return {
          querySelector(sel) {
            if (sel === "svg") {
              return {
                outerHTML: fakeSvgOuter,
                querySelector() { return null; },
                querySelectorAll() { return []; },
              };
            }
            return null;
          },
        };
      },
    },
  };
  try {
    const blocks = parseMessageBlocks("$$E = mc^2$$");
    let previewed = null;
    let redrawn = 0;
    const { items, endY } = renderMarkdownBlocksToItems(blocks, {
      idPrefix: "mtest",
      startY: 1,
      bodyX: 3,
      bodyW: 54,
      railColor: PALETTE.dim,
      onRedraw: () => { redrawn++; },
      onPreviewImage: (p) => { previewed = p; },
    });

    const img = items.find((it) => it.type === "image");
    assert.ok(img && img.src.startsWith("data:image/svg+xml;charset=utf-8,"));
    assert.equal(img.label, "latex формула");

    const zoomBtn = items.find((it) => it.type === "button" && it.text === "[увеличить]");
    assert.ok(zoomBtn && zoomBtn.frameChrome === true);
    zoomBtn.onActivate();
    assert.ok(previewed && previewed.name === "formula.svg" && previewed.url === img.src);

    // Smart selection excludes math header/buttons/footer/image
    const sel = buildMessageSelectionRegion({
      id: "sel-math",
      items,
      firstBodyItem: 0,
      endBodyItem: items.length,
      headerY: 0,
      bodyStartY: 1,
      footerY: endY,
      footerEndY: endY + 1,
    });
    assert.equal(sel.rows.length, 0);

    // Toggle to code view
    const codeBtn = items.find((it) => it.type === "button" && it.text === "[код]");
    assert.ok(codeBtn);
    codeBtn.onActivate();
    assert.equal(redrawn, 1);

    const codePass = renderMarkdownBlocksToItems(blocks, {
      idPrefix: "mtest",
      startY: 1,
      bodyX: 3,
      bodyW: 54,
      railColor: PALETTE.dim,
    });
    assert.equal(codePass.items.some((it) => it.type === "image"), false);
    assert.ok(codePass.items.some((it) => it.type === "button" && it.text === "[формула]"));
    assert.ok(codePass.items.some((it) => it.type === "rich" && it.runs.some((r) => r.text.includes("E = mc^2"))));
    // Restore toggle state
    codeBtn.onActivate();

    // Streaming unclosed formula shows waiting status
    const streamBlocks = parseMessageBlocks("$$\n\\frac{a}{b}", { allowUnclosedFence: true });
    const streamRes = renderMarkdownBlocksToItems(streamBlocks, {
      idPrefix: "mstream",
      startY: 1,
      bodyX: 3,
      bodyW: 54,
      isStreaming: true,
    });
    assert.ok(
      streamRes.items.some((it) => it.type === "rich" && it.runs.some((r) => r.text.includes("ожидание завершения формулы")))
    );
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});
