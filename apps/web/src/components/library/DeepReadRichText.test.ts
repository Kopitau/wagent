import { describe, expect, it } from "vite-plus/test";

import {
  extractFirstMediaFromText,
  extractInlineReferences,
  parseRichBlockNodes,
  splitAcademicSentences,
  tokenizeInlineMathAndRefs,
} from "./DeepReadRichText";

describe("DeepReadRichText helpers", () => {
  it("parses display math and prose paragraphs cleanly", () => {
    const nodes = parseRichBlockNodes(
      "动量守恒方程如下：\n\n$$\n\\frac{\\partial \\boldsymbol{g}}{\\partial t} = \\nabla \\cdot \\overleftrightarrow{T}\n$$\n\n这对应连续性方程。",
    );
    expect(nodes).toEqual([
      { type: "paragraph", text: "动量守恒方程如下：" },
      {
        type: "displayMath",
        latex:
          "\\frac{\\partial \\boldsymbol{g}}{\\partial t} = \\nabla \\cdot \\overleftrightarrow{T}",
      },
      { type: "paragraph", text: "这对应连续性方程。" },
    ]);
  });

  it("parses GFM pipe tables (with escaped pipes and borderless variants) and extracts media payload", () => {
    const md = "| 量 | 符号 |\n| --- | --- |\n| 模值 \\|E\\| | $\\boldsymbol{S}$ |";
    const nodes = parseRichBlockNodes(md);
    expect(nodes[0]).toMatchObject({
      type: "table",
      headers: ["量", "符号"],
      rows: [["模值 |E|", "$\\boldsymbol{S}$"]],
    });
    const media = extractFirstMediaFromText(md);
    expect(media?.kind).toBe("table");

    const borderless = "物理量 | 表达式\n--- | ---\n坡印亭矢量 | $\\boldsymbol{S}$";
    expect(parseRichBlockNodes(borderless)[0]?.type).toBe("table");
  });

  it("splits academic sentences while protecting inline math and Eq./Fig. abbreviations", () => {
    const raw =
      "See Fig. 8.5 and Eq. (8.27) where $S = E \\times B / \\mu_0$. However, the field stores momentum! Why?";
    expect(splitAcademicSentences(raw)).toEqual([
      "See Fig. 8.5 and Eq. (8.27) where $S = E \\times B / \\mu_0$.",
      "However, the field stores momentum!",
      "Why?",
    ]);
  });

  it("tokenizes inline math (including $2 - \\epsilon$ and $4!$), code, and references without matching currency", () => {
    const segs = tokenizeInlineMathAndRefs(
      "由式 (8.27) 可知 $2 - \\epsilon$ 与 $4!$ 及图 8.5 一致，成本 $10 and $20 不变。",
    );
    expect(segs.some((s) => s.type === "ref" && s.label === "式 (8.27)")).toBe(true);
    expect(segs.some((s) => s.type === "ref" && s.label === "图 8.5")).toBe(true);
    expect(segs.some((s) => s.type === "math" && s.latex === "2 - \\epsilon")).toBe(true);
    expect(segs.some((s) => s.type === "math" && s.latex === "4!")).toBe(true);
    expect(segs.some((s) => s.type === "math" && s.latex.includes("10 and"))).toBe(false);
    expect(extractInlineReferences("参见式 (8.27)、Fig. 8.5 与 [12]").map((r) => r.kind)).toEqual([
      "eq",
      "fig",
      "cite",
    ]);
  });
});
