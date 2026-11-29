import { jsPDF } from "jspdf";
import { getDomainMeta } from "@/lib/domain-labels";
import type { StructuredNote } from "@/types/tabnote";

const PAGE_WIDTH_MM = 210;
const PAGE_HEIGHT_MM = 297;
const MARGIN_MM = 20;
const CONTENT_WIDTH_MM = PAGE_WIDTH_MM - MARGIN_MM * 2; // strictly 170mm
const BOTTOM_LIMIT_MM = PAGE_HEIGHT_MM - 20;

const UNICODE_REPLACEMENTS: Array<[RegExp, string]> = [
  // Common leaked HTML entities
  [/&amp;/g, "&"],
  [/&lt;/g, "<"],
  [/&gt;/g, ">"],
  [/&quot;/g, '"'],
  [/&#39;/g, "'"],
  [/&nbsp;/g, " "],
  [/&le;/g, "<="],
  [/&ge;/g, ">="],
  [/&ne;/g, "!="],
  [/&rarr;/g, "->"],
  // Unicode fractions
  [/½/g, "1/2"],
  [/⅓/g, "1/3"],
  [/⅔/g, "2/3"],
  [/¼/g, "1/4"],
  [/¾/g, "3/4"],
  [/⅕/g, "1/5"],
  [/⅖/g, "2/5"],
  [/⅗/g, "3/5"],
  [/⅘/g, "4/5"],
  [/⅙/g, "1/6"],
  [/⅚/g, "5/6"],
  [/⅛/g, "1/8"],
  [/⅜/g, "3/8"],
  [/⅝/g, "5/8"],
  [/⅞/g, "7/8"],
  // Math & logic symbols unsupported in standard PDF Helvetica
  [/∑|Σ/g, "Sum"],
  [/∫/g, "Int"],
  [/∏/g, "Prod"],
  [/√/g, "sqrt"],
  [/≤/g, "<="],
  [/≥/g, ">="],
  [/≠/g, "!="],
  [/≈/g, "~"],
  [/≡/g, "==="],
  [/→/g, "->"],
  [/←/g, "<-"],
  [/↔/g, "<->"],
  [/⇒/g, "=>"],
  [/±/g, "+/-"],
  [/×/g, "x"],
  [/÷/g, "/"],
  [/·/g, " * "],
  [/•/g, "- "],
  [/☐/g, "[ ]"],
  [/☑|✓|✔/g, "[x]"],
  [/∞/g, "infinity"],
  [/°/g, " deg"],
  [/π/g, "pi"],
  [/θ/g, "theta"],
  [/α/g, "alpha"],
  [/β/g, "beta"],
  [/γ/g, "gamma"],
  [/δ/g, "delta"],
  [/Δ/g, "Delta"],
  [/λ/g, "lambda"],
  [/μ/g, "mu"],
  [/σ/g, "sigma"],
  [/ω/g, "omega"],
  [/Ω/g, "Ohm"],
  [/⁰/g, "^0"],
  [/¹/g, "^1"],
  [/²/g, "^2"],
  [/³/g, "^3"],
  [/⁴/g, "^4"],
  [/⁵/g, "^5"],
  [/⁶/g, "^6"],
  [/⁷/g, "^7"],
  [/⁸/g, "^8"],
  [/⁹/g, "^9"],
  [/ⁿ/g, "^n"],
  [/₀/g, "_0"],
  [/₁/g, "_1"],
  [/₂/g, "_2"],
  [/₃/g, "_3"],
  [/₄/g, "_4"],
  [/₅/g, "_5"],
  [/₆/g, "_6"],
  [/₇/g, "_7"],
  [/₈/g, "_8"],
  [/₉/g, "_9"],
  [/−|–|—/g, "-"],
  [/“|”/g, '"'],
  [/‘|’/g, "'"],
  [/…/g, "..."],
];

function sanitizePdfText(input: string): string {
  // Convert literal escaped \n sequences into actual newlines before formatting
  let out = String(input || "").replace(/\\n/g, "\n");
  for (const [pattern, replacement] of UNICODE_REPLACEMENTS) {
    out = out.replace(pattern, replacement);
  }
  // Strip any remaining non-ASCII characters outside printable Latin range
  out = out.replace(/[^\x09\x0A\x0D\x20-\x7E]/g, "");
  return out;
}

export function exportNoteToPdf(note: StructuredNote): void {
  const doc = new jsPDF({ unit: "mm", format: "a4" });
  const domainMeta = getDomainMeta(note.detected_domain);
  let y = 20;

  const ensureSpace = (neededMm: number) => {
    if (y + neededMm > BOTTOM_LIMIT_MM) {
      doc.addPage();
      y = 20;
    }
  };

  const drawDivider = () => {
    ensureSpace(4);
    doc.setDrawColor(186, 230, 253); // sky-200
    doc.setLineWidth(0.4);
    doc.line(MARGIN_MM, y, MARGIN_MM + CONTENT_WIDTH_MM, y);
    y += 5;
  };

  const addSectionHeader = (title: string) => {
    // Never orphan a section heading at the bottom of a page: require >= 38mm remaining
    if (BOTTOM_LIMIT_MM - y < 38) {
      doc.addPage();
      y = 20;
    }
    y += 3;
    doc.setFont("helvetica", "bold");
    doc.setFontSize(11.5);
    doc.setTextColor(2, 132, 199); // #0284C7
    doc.text(sanitizePdfText(title.toUpperCase()), MARGIN_MM, y);
    y += 2;
    doc.setDrawColor(224, 242, 254);
    doc.setLineWidth(0.35);
    doc.line(MARGIN_MM, y, MARGIN_MM + CONTENT_WIDTH_MM, y);
    y += 5;
  };

  const addWrappedParagraph = (
    rawText: string,
    options?: {
      indentMm?: number;
      fontSize?: number;
      fontStyle?: "normal" | "bold";
      color?: [number, number, number];
      bottomGapMm?: number;
    }
  ) => {
    const indent = options?.indentMm ?? 0;
    const fontSize = options?.fontSize ?? 10;
    const fontStyle = options?.fontStyle ?? "normal";
    const color = options?.color ?? [30, 41, 59];
    const bottomGap = options?.bottomGapMm ?? 2.5;
    const lineHeight = fontSize * 0.44;
    const maxW = CONTENT_WIDTH_MM - indent;

    doc.setFont("helvetica", fontStyle);
    doc.setFontSize(fontSize);
    doc.setTextColor(color[0], color[1], color[2]);

    const paragraphs = sanitizePdfText(rawText).split(/\r?\n/);
    for (const para of paragraphs) {
      if (!para.trim()) {
        y += lineHeight * 0.6;
        continue;
      }
      const lines = doc.splitTextToSize(para, maxW) as string[];
      for (const line of lines) {
        ensureSpace(lineHeight + 2);
        doc.text(line, MARGIN_MM + indent, y);
        y += lineHeight;
      }
    }
    y += bottomGap;
  };

  const addCalloutBox = (items: string[], heading: string) => {
    if (items.length === 0) return;
    addSectionHeader(heading);

    for (const rawItem of items) {
      const clean = sanitizePdfText(rawItem);
      doc.setFont("helvetica", "normal");
      doc.setFontSize(10);
      const textWidth = CONTENT_WIDTH_MM - 10;
      const lines = doc.splitTextToSize(`- ${clean}`, textWidth) as string[];
      const lineHeight = 4.6;
      const boxHeight = Math.max(10, lines.length * lineHeight + 6);

      ensureSpace(boxHeight + 3);
      // Shaded sky-100 callout background
      doc.setFillColor(224, 242, 254);
      doc.roundedRect(MARGIN_MM, y, CONTENT_WIDTH_MM, boxHeight, 2, 2, "F");
      // Left sea-blue accent bar
      doc.setFillColor(2, 132, 199);
      doc.rect(MARGIN_MM, y, 1.8, boxHeight, "F");

      doc.setTextColor(12, 74, 110);
      let textY = y + 5;
      for (const line of lines) {
        doc.text(line, MARGIN_MM + 5.5, textY);
        textY += lineHeight;
      }
      y += boxHeight + 3;
    }
  };

  const addBorderedTable = (
    title: string,
    headers: string[],
    rows: string[][]
  ) => {
    if (headers.length === 0 || rows.length === 0) return;

    ensureSpace(18);
    if (title) {
      doc.setFont("helvetica", "bold");
      doc.setFontSize(10.5);
      doc.setTextColor(15, 23, 42);
      doc.text(sanitizePdfText(title), MARGIN_MM, y);
      y += 5;
    }

    const colCount = headers.length;
    const colWidth = CONTENT_WIDTH_MM / colCount;
    const cellPadX = 2.5;
    const lineHeight = 4.2;

    const renderRow = (cells: string[], isHeader: boolean) => {
      doc.setFont("helvetica", isHeader ? "bold" : "normal");
      doc.setFontSize(9);

      const wrappedCols: string[][] = [];
      let maxLines = 1;
      for (let c = 0; c < colCount; c++) {
        const val = sanitizePdfText(cells[c] || "");
        const lines = doc.splitTextToSize(
          val,
          colWidth - cellPadX * 2
        ) as string[];
        wrappedCols.push(lines.length > 0 ? lines : [""]);
        if (lines.length > maxLines) maxLines = lines.length;
      }

      const rowHeight = maxLines * lineHeight + 4;
      if (y + rowHeight > BOTTOM_LIMIT_MM) {
        doc.addPage();
        y = 20;
      }

      if (isHeader) {
        doc.setFillColor(224, 242, 254);
        doc.rect(MARGIN_MM, y, CONTENT_WIDTH_MM, rowHeight, "F");
      }

      doc.setDrawColor(186, 230, 253);
      doc.setLineWidth(0.25);

      for (let c = 0; c < colCount; c++) {
        const x = MARGIN_MM + c * colWidth;
        doc.rect(x, y, colWidth, rowHeight, "S");
        doc.setTextColor(isHeader ? 12 : 30, isHeader ? 74 : 41, isHeader ? 110 : 59);
        let textY = y + 4.2;
        for (const line of wrappedCols[c]) {
          doc.text(line, x + cellPadX, textY);
          textY += lineHeight;
        }
      }

      y += rowHeight;
    };

    renderRow(headers, true);
    for (const row of rows) {
      renderRow(row, false);
    }
    y += 4;
  };

  // 1. Domain Badge Pill at top of PDF header
  const badgeText = sanitizePdfText(domainMeta.pdfBadge);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(8.5);
  const badgeWidth = Math.min(CONTENT_WIDTH_MM, doc.getTextWidth(badgeText) + 10);
  doc.setFillColor(224, 242, 254);
  doc.setDrawColor(125, 211, 252);
  doc.roundedRect(MARGIN_MM, y, badgeWidth, 7, 2, 2, "FD");
  doc.setTextColor(2, 132, 199);
  doc.text(badgeText, MARGIN_MM + 5, y + 4.8);
  y += 12;

  // 2. Document Title
  addWrappedParagraph(note.title || "TabNote AI Notes", {
    fontSize: 17,
    fontStyle: "bold",
    color: [15, 23, 42],
    bottomGapMm: 2,
  });
  drawDivider();

  // 3. Domain Summary
  addSectionHeader(domainMeta.summaryHeading);
  addWrappedParagraph(note.summary || "No summary available.");

  // 4. Tables (Physics Variables / Business Deal Terms / Comparisons)
  if (note.tables && note.tables.length > 0) {
    addSectionHeader(
      note.detected_domain === "business"
        ? "Commercial Terms & Financials"
        : note.detected_domain === "physics"
        ? "Variables, Constants & SI Units"
        : "Structured Tables"
    );
    for (const table of note.tables) {
      addBorderedTable(table.title, table.headers, table.rows);
    }
  }

  // 5. Key Points
  if (note.key_points.length > 0) {
    addSectionHeader("Key Points");
    for (const point of note.key_points) {
      addWrappedParagraph(`- ${point}`, { indentMm: 2, bottomGapMm: 1.5 });
    }
  }

  // 6. Detailed Breakdown / Worked Examples / Derivations
  if (note.details_and_context.length > 0) {
    addSectionHeader(domainMeta.breakdownHeading);
    for (const item of note.details_and_context) {
      if (BOTTOM_LIMIT_MM - y < 20) {
        doc.addPage();
        y = 20;
      }
      addWrappedParagraph(item.topic, {
        indentMm: 1,
        fontSize: 10.5,
        fontStyle: "bold",
        color: [15, 23, 42],
        bottomGapMm: 1,
      });
      addWrappedParagraph(item.explanation, {
        indentMm: 3,
        fontSize: 9.8,
        bottomGapMm: 3,
      });
    }
  }

  // 7. Code Blocks (Tech)
  if (note.code_blocks && note.code_blocks.length > 0) {
    addSectionHeader("Code & Commands");
    for (const block of note.code_blocks) {
      if (block.title) {
        addWrappedParagraph(`${block.title} (${block.language || "code"})`, {
          fontSize: 9.5,
          fontStyle: "bold",
          color: [15, 23, 42],
          bottomGapMm: 1.5,
        });
      }
      doc.setFont("courier", "normal");
      doc.setFontSize(8.5);
      const codeLines = doc.splitTextToSize(
        sanitizePdfText(block.code),
        CONTENT_WIDTH_MM - 8
      ) as string[];
      const lineH = 3.8;
      const boxH = Math.max(8, codeLines.length * lineH + 6);
      ensureSpace(boxH + 3);
      doc.setFillColor(241, 245, 249);
      doc.setDrawColor(203, 213, 225);
      doc.roundedRect(MARGIN_MM, y, CONTENT_WIDTH_MM, boxH, 1.5, 1.5, "FD");
      doc.setTextColor(15, 23, 42);
      let codeY = y + 4.5;
      for (const line of codeLines) {
        doc.text(line, MARGIN_MM + 4, codeY);
        codeY += lineH;
      }
      y += boxH + 4;
    }
  }

  // 8. Highlighted Callouts (Final Answers / Key Commitments)
  if (note.highlighted_callouts && note.highlighted_callouts.length > 0) {
    addCalloutBox(note.highlighted_callouts, domainMeta.calloutHeading);
  }

  // 9. Action Items
  if (note.action_items.length > 0) {
    addSectionHeader("Action Items");
    for (const action of note.action_items) {
      addWrappedParagraph(`[ ] ${action}`, { indentMm: 2, bottomGapMm: 1.5 });
    }
  }

  const safeSlug = sanitizePdfText(note.title || "tabnote")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);

  doc.save(`${safeSlug || "tabnote"}.pdf`);
}
