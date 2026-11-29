import type { NoteDomain } from "@/types/tabnote";

export const DOMAIN_META: Record<
  NoteDomain,
  {
    shortLabel: string;
    pdfBadge: string;
    summaryHeading: string;
    breakdownHeading: string;
    calloutHeading: string;
  }
> = {
  math: {
    shortLabel: "Mathematics",
    pdfBadge: "MATHEMATICS WORKED NOTES",
    summaryHeading: "Overview & Core Theorem",
    breakdownHeading: "Worked Derivation & Examples",
    calloutHeading: "Final Answer & Key Takeaways",
  },
  physics: {
    shortLabel: "Physics",
    pdfBadge: "PHYSICS DERIVATION & NUMERICALS",
    summaryHeading: "Physical Principle & Overview",
    breakdownHeading: "Derivation, Equations & Solved Numericals",
    calloutHeading: "Final Results & Exam Traps",
  },
  business: {
    shortLabel: "Business Deal",
    pdfBadge: "BUSINESS DEAL MEMO",
    summaryHeading: "Executive Deal Summary",
    breakdownHeading: "Parties, Context & Risks",
    calloutHeading: "Highlighted Decisions & Commitments",
  },
  tech: {
    shortLabel: "Tech / Code",
    pdfBadge: "PROGRAMMING & TECHNICAL NOTES",
    summaryHeading: "Architecture & Concept Overview",
    breakdownHeading: "Step-by-Step Logic & Edge Cases",
    calloutHeading: "Key Technical Takeaways",
  },
  chat: {
    shortLabel: "Chat / Discussion",
    pdfBadge: "CHAT THREAD & DISCUSSION NOTES",
    summaryHeading: "Conversation Topic & Participants",
    breakdownHeading: "Key Messages & Timeline",
    calloutHeading: "Links, Tasks & Decisions Mentioned",
  },
  document: {
    shortLabel: "Academic / Reference",
    pdfBadge: "DOCUMENT & ARTICLE SUMMARY",
    summaryHeading: "Executive Summary",
    breakdownHeading: "Hierarchical Sections & Key Concepts",
    calloutHeading: "Key Definitions, Formulas & Takeaways",
  },
  theory: {
    shortLabel: "Theory / Lecture",
    pdfBadge: "THEORY & LECTURE NOTES",
    summaryHeading: "Core Thesis",
    breakdownHeading: "Structured Concept Breakdown",
    calloutHeading: "Revision Summary",
  },
};

export function getDomainMeta(domain?: NoteDomain) {
  return DOMAIN_META[domain || "theory"] || DOMAIN_META.theory;
}
