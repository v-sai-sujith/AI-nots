import { jsPDF } from "jspdf";
import type { StructuredNote } from "@/types/tabnote";

export function exportNoteToPdf(note: StructuredNote): void {
  const doc = new jsPDF({ unit: "pt", format: "a4" });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 48;
  const maxWidth = pageWidth - margin * 2;
  let y = 56;

  const ensureSpace = (needed: number) => {
    if (y + needed > pageHeight - margin) {
      doc.addPage();
      y = 56;
    }
  };

  const addHeading = (text: string) => {
    ensureSpace(32);
    y += 10;
    doc.setFont("helvetica", "bold");
    doc.setFontSize(13);
    doc.setTextColor(2, 132, 199); // #0284C7
    doc.text(text, margin, y);
    y += 18;
  };

  const addParagraph = (text: string, indent = 0) => {
    doc.setFont("helvetica", "normal");
    doc.setFontSize(10.5);
    doc.setTextColor(30, 41, 59); // slate-800
    const lines = doc.splitTextToSize(text, maxWidth - indent) as string[];
    for (const line of lines) {
      ensureSpace(16);
      doc.text(line, margin + indent, y);
      y += 15;
    }
    y += 4;
  };

  // Document Title
  doc.setFont("helvetica", "bold");
  doc.setFontSize(18);
  doc.setTextColor(15, 23, 42);
  const titleLines = doc.splitTextToSize(note.title || "TabNote AI Notes", maxWidth) as string[];
  for (const line of titleLines) {
    ensureSpace(24);
    doc.text(line, margin, y);
    y += 22;
  }

  doc.setDrawColor(224, 242, 254);
  doc.setLineWidth(1.5);
  doc.line(margin, y, pageWidth - margin, y);
  y += 16;

  // Summary
  addHeading("Summary");
  addParagraph(note.summary || "No summary available.");

  // Key Points
  if (note.key_points.length > 0) {
    addHeading("Key Points");
    for (const point of note.key_points) {
      addParagraph(`• ${point}`, 8);
    }
  }

  // Detailed Breakdown
  if (note.details_and_context.length > 0) {
    addHeading("Detailed Breakdown");
    for (const item of note.details_and_context) {
      ensureSpace(24);
      doc.setFont("helvetica", "bold");
      doc.setFontSize(11);
      doc.setTextColor(15, 23, 42);
      const topicLines = doc.splitTextToSize(item.topic, maxWidth - 8) as string[];
      for (const line of topicLines) {
        ensureSpace(16);
        doc.text(line, margin + 8, y);
        y += 15;
      }
      addParagraph(item.explanation, 8);
    }
  }

  // Action Items
  if (note.action_items.length > 0) {
    addHeading("Action Items");
    for (const action of note.action_items) {
      addParagraph(`☐ ${action}`, 8);
    }
  }

  const safeSlug = (note.title || "tabnote")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);

  doc.save(`${safeSlug || "tabnote"}.pdf`);
}
