import { useState, useEffect, useMemo } from "react";
import { supabase } from "./supabaseClient";
import { Capacitor } from "@capacitor/core";
import { Filesystem, Directory } from "@capacitor/filesystem";
import { Share } from "@capacitor/share";
import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";
import {
  Search,
  Plus,
  X,
  Building2,
  ShieldCheck,
  Trash2,
  ChevronLeft,
  BadgeCheck,
  ArrowRight,
  LogOut,
  Lock,
  Mail,
  Paperclip,
  Pencil,
  Bell,
  Download,
  FileText,
  History,
  FileSpreadsheet,
  Scale,
  Check,
  Flag,
} from "lucide-react";

// ---- Design tokens -----------------------------------------------------
const INK = "#10233F";        // cover navy
const INK_DARK = "#0A1930";
const PAPER = "#F1ECDD";      // passport page cream
const PAPER_LINE = "#E4DCC4";
const GOLD = "#B8934A";
const GOLD_LIGHT = "#D8BD84";
const STAMP_GREEN = "#2F6F4E";
const STAMP_AMBER = "#B4791E";
const STAMP_RED = "#A0362B";
const INK_TEXT = "#2A2013";

const DISPLAY_FONT = "'Iowan Old Style', 'Palatino Linotype', Georgia, serif";
const DATA_FONT = "'Courier New', ui-monospace, SFMono-Regular, monospace";

const DOC_TYPES = [
  "RCCM Business Registration",
  "Numéro Impôt (Tax ID) Certificate",
  "INSS Social Security Compliance",
  "Vehicle Insurance (Assurance Véhicule)",
  "Driver's License Verification",
  "Vehicle Roadworthiness (Contrôle Technique)",
  "Medical Supply Import Permit",
  "Cold Chain / Storage Certification",
  "Safety Certification",
  "Anti-Bribery Attestation",
  "AML / KYC Policy",
  "Beneficial Ownership Declaration",
  "Sanctions & PEP Screening Report",
  "Director ID / Appointment Evidence",
  "Tax Compliance Status (SARS TCS / DGI)",
  "Business / Industry Licence",
  "Insurance Policy (Liability / Cover)",
];

const CATEGORIES = [
  "Fleet & Transport",
  "Medical Supply",
  "Construction",
  "IT & Services",
  "Fuel & Logistics",
  "Facilities",
  "Consulting",
];

const COUNTRIES = [
  { code: "CD", label: "DR Congo", flag: "🇨🇩" },
  { code: "ZA", label: "South Africa", flag: "🇿🇦" },
];

function countryMeta(code) {
  return COUNTRIES.find((c) => c.code === code) || COUNTRIES[0];
}

function daysUntil(dateStr) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const d = new Date(dateStr);
  return Math.round((d - today) / 86400000);
}

function docStatus(doc) {
  const days = daysUntil(doc.expiryDate);
  if (days < 0) return "expired";
  if (days <= 30) return "expiring";
  return "valid";
}

function vendorStatus(vendor) {
  if (!vendor.documents.length) return "incomplete";
  if (vendor.documents.some((d) => d.reviewStatus === "rejected")) return "expired";
  const statuses = vendor.documents.map(docStatus);
  if (statuses.includes("expired")) return "expired";
  if (statuses.includes("expiring")) return "expiring";
  return "valid";
}

const STATUS_META = {
  valid: { label: "In Good Standing", color: STAMP_GREEN },
  expiring: { label: "Renewal Due", color: STAMP_AMBER },
  expired: { label: "Non-Compliant", color: STAMP_RED },
  incomplete: { label: "No Records", color: "#8A8272" },
};

// Tiered expiry alerts: 30 / 15 / 7 days, then expired
function alertTier(days) {
  if (days < 0) return { key: "expired", label: "EXPIRED", color: "#E5604F" };
  if (days <= 7) return { key: "d7", label: "7 DAYS", color: "#E5604F" };
  if (days <= 15) return { key: "d15", label: "15 DAYS", color: "#E88A3C" };
  if (days <= 30) return { key: "d30", label: "30 DAYS", color: "#D8BD84" };
  return null;
}

// ---- AML (record-keeping and flags; screening itself is done by a human or external provider)
const AML_RISK = {
  unrated: { label: "Not rated", color: "#8A8272" },
  low: { label: "Low", color: STAMP_GREEN },
  medium: { label: "Medium", color: STAMP_AMBER },
  high: { label: "High", color: STAMP_RED },
};
const SCREEN_STATUS = {
  not_screened: { label: "Not screened", color: "#8A8272" },
  clear: { label: "Clear", color: STAMP_GREEN },
  review: { label: "Possible match: review", color: STAMP_AMBER },
  match: { label: "Match found", color: STAMP_RED },
};

// PEP is a self-declaration from the vendor plus a manual check (no automatic PEP data source)
const PEP_DECL = {
  none: { label: "Not collected", color: "#8A8272" },
  declared_no: { label: "Declared: not a PEP", color: STAMP_GREEN },
  declared_pep: { label: "Declared: is or is linked to a PEP", color: STAMP_RED },
};

// Sanctions screening runs on a Netlify function (UN + OFAC lists). Absolute URL so it also works inside the Android app.
const SCREEN_URL = "https://vendorcompliancepassport.netlify.app/.netlify/functions/screen";

// Same rule as the weekly automatic re-screen: a match someone already cleared stays cleared
// while the hits are unchanged; a confirmed match is never cleared automatically.
function decideSanctionsStatus(prev, keys, prevKeys) {
  if (!keys) return prev === "match" ? "review" : "clear";
  if (prev === "match") return "match";
  if (prev === "clear" && keys === (prevKeys || "")) return "clear";
  return "review";
}

// "Name 40%" lines -> names only
function ownerNames(text) {
  return (text || "")
    .split(/\r?\n|;/)
    .map((l) => l.replace(/\(?\d+([.,]\d+)?\s*%\)?/g, "").replace(/^\s*[-•*]+\s*/, "").replace(/[\s\-–—:,]+$/, "").trim())
    .filter((l) => l.length > 1);
}

function amlFlags(v) {
  const flags = [];
  const risk = v.amlRisk || "unrated";
  const pep = v.pepStatus || "not_screened";
  const sanc = v.sanctionsStatus || "not_screened";
  if (risk === "high") flags.push({ text: "High AML risk rating", severe: true });
  if (sanc === "match") flags.push({ text: "Sanctions match", severe: true });
  if (sanc === "review") flags.push({ text: "Possible sanctions match: review needed", severe: true });
  if (pep === "match") flags.push({ text: "PEP match", severe: true });
  if (v.pepDeclaration === "declared_pep") flags.push({ text: "Vendor declares a PEP connection", severe: true });
  if (!v.pepDeclaration || v.pepDeclaration === "none") flags.push({ text: "No PEP self-declaration collected", severe: false });
  if (sanc === "not_screened") flags.push({ text: "Sanctions not screened", severe: false });
  if (pep === "not_screened") flags.push({ text: "PEP not checked (manual entry)", severe: false });
  if (sanc !== "not_screened" && v.amlScreenedAt && daysUntil(v.amlScreenedAt) < -90) flags.push({ text: "Sanctions screening older than 90 days", severe: false });
  if (!(v.beneficialOwners || "").trim()) flags.push({ text: "No beneficial owner declared", severe: false });
  if (risk === "unrated") flags.push({ text: "Risk not rated", severe: false });
  return flags;
}

// ---- CompliSure 360: eight verification modules per vendor ------------------
// Sanctions and PEP are driven by the AML panel. The other six are verified by a person
// (registry lookup, certificate check) and CompliSure keeps the evidence, reference and expiry.
const MODULES = [
  { key: "identity", name: "Company identity", what: "Registration, legal name, status and country", docTypes: ["RCCM Business Registration"],
    where: { ZA: "CIPC company search: registration number, legal name, status", CD: "RCCM extract / Guichet Unique: registration number, legal name, status" } },
  { key: "directors", name: "Directors", what: "Names, appointments and identity evidence", docTypes: ["Director ID / Appointment Evidence"],
    where: { ZA: "CIPC director records plus a copy of each director's ID", CD: "Statuts / RCCM plus a copy of each director's ID" } },
  { key: "ownership", name: "Beneficial ownership", what: "Individuals who ultimately own or control the business", docTypes: ["Beneficial Ownership Declaration"],
    where: { ZA: "Signed ownership declaration, checked against CIPC beneficial ownership records", CD: "Signed ownership declaration, checked against the statuts" } },
  { key: "sanctions", name: "Sanctions", what: "UN, OFAC and South African targeted financial sanctions", auto: true, docTypes: ["Sanctions & PEP Screening Report"] },
  { key: "pep", name: "PEP screening", what: "Politically exposed persons and relevant associates", auto: true, docTypes: [] },
  { key: "tax", name: "Tax compliance", what: "Tax registration and tax compliance evidence", docTypes: ["Numéro Impôt (Tax ID) Certificate", "Tax Compliance Status (SARS TCS / DGI)"],
    where: { ZA: "SARS Tax Compliance Status (TCS) PIN verified on SARS eFiling", CD: "Numéro Impôt (NIF) certificate and tax clearance from the DGI" } },
  { key: "licences", name: "Licences", what: "Business and industry operating permits", docTypes: ["Business / Industry Licence", "Medical Supply Import Permit", "Safety Certification", "Vehicle Roadworthiness (Contrôle Technique)"],
    where: { ZA: "Municipal, industry or sector permits that apply to this vendor", CD: "Sector permits that apply to this vendor (transport, import, mining, health)" } },
  { key: "insurance", name: "Insurance", what: "Policy documents, coverage and expiry dates", docTypes: ["Insurance Policy (Liability / Cover)", "Vehicle Insurance (Assurance Véhicule)"],
    where: { ZA: "Policy schedule: insurer, cover amount, expiry date", CD: "Policy schedule: insurer, cover amount, expiry date" } },
];

const CHECK_STATUS = {
  not_started: { label: "Not started", color: "#8A8272" },
  pending: { label: "In progress", color: STAMP_AMBER },
  verified: { label: "Verified", color: STAMP_GREEN },
  flagged: { label: "Flagged", color: STAMP_RED },
  expired: { label: "Expired", color: STAMP_RED },
};

// One module's effective status for one vendor: { status, detail }
function moduleState(v, m) {
  const rec = (v.checks || {})[m.key] || null;
  const docs = (v.documents || []).filter((d) => m.docTypes.includes(d.type));
  const latest = docs.map((d) => d.expiryDate).filter(Boolean).sort().pop() || null;
  const docLine = docs.length ? `${docs.length} document${docs.length > 1 ? "s" : ""} on file${latest ? `, valid to ${latest}` : ""}` : "No document on file";

  if (m.key === "sanctions") {
    const s = v.sanctionsStatus || "not_screened";
    if (s === "match" || s === "review") return { status: "flagged", detail: SCREEN_STATUS[s].label };
    if (s === "clear") {
      if (v.amlScreenedAt && daysUntil(v.amlScreenedAt) < -90) return { status: "expired", detail: `Last screened ${v.amlScreenedAt} (older than 90 days)` };
      return { status: "verified", detail: `Clear on UN, OFAC and SA FIC${v.amlScreenedAt ? `, screened ${v.amlScreenedAt}` : ""}` };
    }
    return { status: "not_started", detail: "Not screened yet. Use the screening button in the AML panel." };
  }
  if (m.key === "pep") {
    const p = v.pepStatus || "not_screened";
    const decl = v.pepDeclaration || "none";
    if (p === "match" || decl === "declared_pep") return { status: "flagged", detail: decl === "declared_pep" ? "Vendor declares a PEP connection" : "PEP match found" };
    if (p === "clear" && decl === "declared_no") return { status: "verified", detail: "Self-declaration collected and manual check clear" };
    if (p === "clear" || decl === "declared_no") return { status: "pending", detail: p === "clear" ? "Manual check clear, self-declaration missing" : "Self-declaration collected, manual check missing" };
    return { status: "not_started", detail: "No self-declaration or manual check yet" };
  }

  let status = rec ? rec.status : docs.length ? "pending" : "not_started";
  if (m.key === "ownership" && !rec && (v.beneficialOwners || "").trim()) status = "pending";
  const today = new Date().toISOString().slice(0, 10);
  const until = rec && rec.validUntil ? rec.validUntil : null;
  if (status === "verified" && ((until && until < today) || (docs.length && latest && latest < today))) status = "expired";
  if (!rec && docs.length && latest && latest < today) status = "expired";
  const bits = [];
  if (rec && rec.reference) bits.push(`Ref ${rec.reference}`);
  if (rec && rec.verifiedAt) bits.push(`checked ${rec.verifiedAt.slice(0, 10)}${rec.verifiedBy ? ` by ${rec.verifiedBy.split("@")[0]}` : ""}`);
  if (m.key === "ownership") bits.push(`${ownerNames(v.beneficialOwners).length} owner(s) declared`);
  if (m.docTypes.length) bits.push(docLine);
  return { status, detail: bits.join(" · ") };
}

// ---- Findings: every problem tracked to closure ------------------------------
const FINDING_STATUS = {
  open: { label: "Open", color: STAMP_AMBER },
  in_progress: { label: "In progress", color: STAMP_AMBER },
  closed: { label: "Closed", color: STAMP_GREEN },
};
const ESCALATE_AFTER = 2; // extensions before a finding is flagged for escalation

function mapFinding(r) {
  return {
    id: r.id,
    title: r.title,
    module: r.module || "",
    owner: r.owner || "",
    dueDate: r.due_date || "",
    originalDueDate: r.original_due_date || "",
    extensions: r.extensions || 0,
    extensionLog: r.extension_log || "",
    status: r.status || "open",
    closureNote: r.closure_note || "",
    createdBy: r.created_by || "",
    createdAt: r.created_at || "",
    closedAt: r.closed_at || "",
    closedBy: r.closed_by || "",
  };
}

function findingState(f) {
  const today = new Date().toISOString().slice(0, 10);
  const isOpen = f.status !== "closed";
  const late = isOpen && f.dueDate && f.dueDate < today;
  const daysLate = late ? Math.round((new Date(today) - new Date(f.dueDate)) / 86400000) : 0;
  return { isOpen, late, daysLate, escalate: isOpen && (f.extensions || 0) >= ESCALATE_AFTER };
}

function findingCounts(v) {
  const list = v.findings || [];
  let open = 0, overdue = 0, escalated = 0;
  list.forEach((f) => {
    const s = findingState(f);
    if (s.isOpen) open += 1;
    if (s.late) overdue += 1;
    if (s.escalate) escalated += 1;
  });
  return { open, overdue, escalated };
}

function score360(v) {
  const states = MODULES.map((m) => moduleState(v, m).status);
  const verified = states.filter((s) => s === "verified").length;
  const issues = states.filter((s) => s === "flagged" || s === "expired").length;
  return { verified, total: MODULES.length, issues };
}

function csvCell(x) {
  const t = x === null || x === undefined ? "" : String(x);
  return `"${t.replace(/"/g, '""')}"`;
}

// Opens directly in Excel (UTF-8 BOM keeps French accents intact)
function exportExcel(vendors) {
  const head = ["Vendor","Country","Category","Contact","Vendor status","AML risk","PEP declaration","PEP check","Sanctions","Last screened","Beneficial owners","AML flags","360 verified (of 8)","360 modules","Open findings","Document","Issue date","Expiry date","Days left","Expiry status","Review status","Reviewed by","Reviewed at","File link"];
  const rows = [head];
  vendors.forEach((v) => {
    const base = [v.name, countryMeta(v.country).label, v.category, v.contact, STATUS_META[vendorStatus(v)].label,
      AML_RISK[v.amlRisk || "unrated"].label, PEP_DECL[v.pepDeclaration || "none"].label, SCREEN_STATUS[v.pepStatus || "not_screened"].label,
      SCREEN_STATUS[v.sanctionsStatus || "not_screened"].label, v.amlScreenedAt || "", v.beneficialOwners || "",
      amlFlags(v).map((f) => f.text).join("; "),
      `${score360(v).verified}/${MODULES.length}`,
      MODULES.map((m) => `${m.name}: ${CHECK_STATUS[moduleState(v, m).status].label}`).join("; "),
      (() => { const c = findingCounts(v); return c.open ? `${c.open} open, ${c.overdue} overdue, ${c.escalated} escalated` : "None"; })()];
    if (!v.documents.length) rows.push([...base, "", "", "", "", "", "", "", "", ""]);
    v.documents.forEach((d) => rows.push([...base, d.type, d.issueDate, d.expiryDate, daysUntil(d.expiryDate),
      STATUS_META[docStatus(d)].label, d.reviewStatus || "pending", d.reviewedBy || "", d.reviewedAt ? d.reviewedAt.slice(0, 10) : "", d.fileUrl || ""]));
  });
  const csv = "\uFEFF" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  return deliverFile(`complisure-report-${new Date().toISOString().slice(0, 10)}.csv`, blob);
}

// ---- File delivery: normal download on the web, share sheet inside the Android app
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onloadend = () => resolve(String(r.result).split(",")[1]);
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
}

async function deliverFile(filename, blob) {
  if (Capacitor.isNativePlatform()) {
    const data = await blobToBase64(blob);
    const saved = await Filesystem.writeFile({ path: filename, data, directory: Directory.Cache });
    await Share.share({ title: filename, url: saved.uri, dialogTitle: `Save or send ${filename}` });
    return;
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

async function runExport(fn) {
  try {
    await fn();
  } catch (e) {
    const msg = String(e?.message || e);
    if (!/cancel/i.test(msg)) alert(`Export failed: ${msg}`);
  }
}

function pdfHeader(doc, title, subtitle) {
  doc.setFillColor(16, 35, 63);
  doc.rect(0, 0, 210, 22, "F");
  doc.setTextColor(241, 236, 221);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(16);
  doc.text("CompliSure", 14, 14);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(9);
  doc.text(subtitle, 196, 14, { align: "right" });
  doc.setTextColor(42, 32, 19);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(14);
  doc.text(title, 14, 34);
  doc.setFont("helvetica", "normal");
}

function docTableRows(v) {
  return v.documents.map((d) => [
    d.type,
    d.issueDate || "",
    d.expiryDate || "",
    String(daysUntil(d.expiryDate)),
    STATUS_META[docStatus(d)].label,
    (d.reviewStatus || "pending").toUpperCase() + (d.reviewedBy ? ` (${d.reviewedBy.split("@")[0]})` : ""),
  ]);
}

const PDF_TABLE_STYLE = {
  styles: { fontSize: 8, cellPadding: 2 },
  headStyles: { fillColor: [16, 35, 63], textColor: [241, 236, 221] },
  alternateRowStyles: { fillColor: [247, 243, 232] },
};

async function exportReportPdf(vendors) {
  const doc = new jsPDF({ unit: "mm", format: "a4" });
  const today = new Date().toISOString().slice(0, 10);
  pdfHeader(doc, "Vendor compliance report", `Generated ${today}`);

  const c = { valid: 0, expiring: 0, expired: 0, incomplete: 0 };
  vendors.forEach((v) => c[vendorStatus(v)]++);
  doc.setFontSize(9);
  doc.text(
    `${vendors.length} vendors: ${c.valid} in good standing, ${c.expiring} renewal due, ${c.expired} non-compliant, ${c.incomplete} no records`,
    14,
    41
  );

  autoTable(doc, {
    ...PDF_TABLE_STYLE,
    startY: 46,
    head: [["Vendor", "Country", "Category", "Status", "360", "AML flags"]],
    body: vendors.map((v) => [
      v.name,
      countryMeta(v.country).label,
      v.category,
      STATUS_META[vendorStatus(v)].label,
      `${score360(v).verified}/${MODULES.length}`,
      amlFlags(v).map((f) => f.text).join("; ") || "None",
    ]),
  });

  vendors.forEach((v) => {
    if (!v.documents.length) return;
    const y = doc.lastAutoTable.finalY + 8;
    doc.setFont("helvetica", "bold");
    doc.setFontSize(10);
    if (y > 270) doc.addPage();
    doc.text(v.name, 14, y > 270 ? 20 : y);
    autoTable(doc, {
      ...PDF_TABLE_STYLE,
      startY: (y > 270 ? 20 : y) + 2,
      head: [["Document", "Issued", "Expires", "Days left", "Expiry status", "Review"]],
      body: docTableRows(v),
    });
  });

  return deliverFile(`complisure-report-${today}.pdf`, doc.output("blob"));
}

async function exportPassportPdf(vendor) {
  const doc = new jsPDF({ unit: "mm", format: "a4" });
  const today = new Date().toISOString().slice(0, 10);
  pdfHeader(doc, vendor.name, `Vendor passport - ${today}`);

  doc.setFontSize(10);
  const lines = [
    `Country: ${countryMeta(vendor.country).label}`,
    `Category: ${vendor.category}`,
    `Contact: ${vendor.contact || "-"}`,
    `Passport issued: ${vendor.memberSince || "-"}`,
    `Standing: ${STATUS_META[vendorStatus(vendor)].label}`,
    `AML risk: ${AML_RISK[vendor.amlRisk || "unrated"].label}   PEP declaration: ${PEP_DECL[vendor.pepDeclaration || "none"].label}   PEP check: ${SCREEN_STATUS[vendor.pepStatus || "not_screened"].label}   Sanctions: ${SCREEN_STATUS[vendor.sanctionsStatus || "not_screened"].label}`,
    `Last screened: ${vendor.amlScreenedAt || "-"}`,
    `Beneficial owners: ${(vendor.beneficialOwners || "Not declared").replace(/\n/g, ", ")}`,
  ];
  let y = 42;
  lines.forEach((t) => {
    const wrapped = doc.splitTextToSize(t, 180);
    doc.text(wrapped, 14, y);
    y += 5.5 * wrapped.length;
  });
  const flags = amlFlags(vendor);
  if (flags.length) {
    y += 2;
    doc.setFont("helvetica", "bold");
    doc.text("AML flags", 14, y);
    doc.setFont("helvetica", "normal");
    flags.forEach((f) => {
      y += 5.5;
      doc.text(`- ${f.text}`, 18, y);
    });
  }

  const sc = score360(vendor);
  autoTable(doc, {
    ...PDF_TABLE_STYLE,
    startY: y + 8,
    head: [[`CompliSure 360 (${sc.verified}/${sc.total} verified)`, "Status", "Detail"]],
    body: MODULES.map((m) => {
      const s = moduleState(vendor, m);
      return [m.name, CHECK_STATUS[s.status].label, s.detail];
    }),
  });

  if ((vendor.findings || []).length) {
    autoTable(doc, {
      ...PDF_TABLE_STYLE,
      startY: doc.lastAutoTable.finalY + 8,
      head: [["Finding", "Owner", "Due", "Extended", "Status"]],
      body: vendor.findings.map((f) => {
        const s = findingState(f);
        return [f.title, f.owner || "-", f.dueDate || "-", f.extensions ? `${f.extensions}x${s.escalate ? " (ESCALATE)" : ""}` : "-", s.late ? `${FINDING_STATUS[f.status].label} - OVERDUE ${s.daysLate}d` : FINDING_STATUS[f.status].label];
      }),
    });
  }

  autoTable(doc, {
    ...PDF_TABLE_STYLE,
    startY: doc.lastAutoTable.finalY + 8,
    head: [["Document", "Issued", "Expires", "Days left", "Expiry status", "Review"]],
    body: vendor.documents.length ? docTableRows(vendor) : [["No documents on file", "", "", "", "", ""]],
  });

  const safe = vendor.name.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase();
  return deliverFile(`passport-${safe}-${today}.pdf`, doc.output("blob"));
}

function uid() {
  return Math.random().toString(36).slice(2, 10);
}

function seedVendors() {
  const today = new Date();
  const iso = (offsetDays) => {
    const d = new Date(today);
    d.setDate(d.getDate() + offsetDays);
    return d.toISOString().slice(0, 10);
  };
  return [
    {
      id: uid(),
      name: "Kivu Freight & Logistics SARL",
      category: "Fleet & Transport",
      country: "CD",
      contact: "ops@kivufreight.cd",
      memberSince: "2024-03-11",
      documents: [
        { id: uid(), type: "RCCM Business Registration", issueDate: "2023-01-10", expiryDate: iso(400) },
        { id: uid(), type: "Vehicle Insurance (Assurance Véhicule)", issueDate: "2025-06-01", expiryDate: iso(-5) },
        { id: uid(), type: "Vehicle Roadworthiness (Contrôle Technique)", issueDate: "2025-01-15", expiryDate: iso(18) },
      ],
    },
    {
      id: uid(),
      name: "Mont Amba Construction",
      category: "Construction",
      country: "CD",
      contact: "info@montamba.cd",
      memberSince: "2023-11-02",
      documents: [
        { id: uid(), type: "RCCM Business Registration", issueDate: "2022-05-01", expiryDate: iso(600) },
        { id: uid(), type: "INSS Social Security Compliance", issueDate: "2024-09-01", expiryDate: iso(200) },
      ],
    },
    {
      id: uid(),
      name: "Bralima Cold Chain Supply",
      category: "Medical Supply",
      country: "CD",
      contact: "compliance@bralimacc.cd",
      memberSince: "2025-01-20",
      documents: [],
    },
    {
      id: uid(),
      name: "Highveld Fleet Parts (Pty) Ltd",
      category: "Fuel & Logistics",
      country: "ZA",
      contact: "accounts@highveldfleet.co.za",
      memberSince: "2025-04-02",
      documents: [
        { id: uid(), type: "RCCM Business Registration", issueDate: "2021-02-01", expiryDate: iso(500) },
      ],
    },
  ];
}

// ---- Stamp -------------------------------------------------------------
function Stamp({ doc, onRemove, onReview, angle }) {
  const status = docStatus(doc);
  const review = doc.reviewStatus || "pending";
  const color =
    review === "rejected" ? STAMP_RED : status === "valid" && review === "pending" ? "#8A6D2F" : STATUS_META[status].color;
  const days = daysUntil(doc.expiryDate);
  const sub =
    status === "expired"
      ? `EXPIRED ${Math.abs(days)}D AGO`
      : status === "expiring"
      ? `EXPIRES IN ${days}D`
      : `VALID THRU ${doc.expiryDate}`;

  return (
    <div className="flex flex-col items-center gap-2">
    <div
      className="relative group"
      style={{ transform: `rotate(${angle}deg)` }}
    >
      <div
        className="flex flex-col items-center justify-center text-center px-3 py-3 rounded-full"
        style={{
          width: 148,
          height: 148,
          border: `3px double ${color}`,
          color: color,
          fontFamily: DATA_FONT,
          mixBlendMode: "multiply",
          opacity: 0.88,
        }}
      >
        <div style={{ fontSize: 9, letterSpacing: 1, lineHeight: 1.25, fontWeight: 700 }}>
          {doc.type.toUpperCase()}
        </div>
        <div style={{ fontSize: 15, fontWeight: 800, letterSpacing: 1.5, margin: "4px 0" }}>
          {review === "rejected" ? "REJECTED" : status === "expired" ? "EXPIRED" : status === "expiring" ? "RENEW" : review === "approved" ? "APPROVED" : "UNVERIFIED"}
        </div>
        <div style={{ fontSize: 8, letterSpacing: 0.5 }}>{sub}</div>
        {doc.fileUrl && (
          <a
            href={doc.fileUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            className="flex items-center gap-1 mt-1"
            style={{ fontSize: 8, letterSpacing: 0.5, textDecoration: "underline" }}
          >
            <Paperclip size={9} /> VIEW FILE
          </a>
        )}
      </div>
      <button
        onClick={onRemove}
        className="no-print absolute -top-1 -right-1 opacity-0 group-hover:opacity-100 transition-opacity rounded-full p-1"
        style={{ backgroundColor: INK_DARK, transform: `rotate(${-angle}deg)` }}
        aria-label="Remove document"
      >
        <X size={12} color={PAPER} />
      </button>
    </div>
    <div className="text-center" style={{ fontFamily: DATA_FONT, fontSize: 9, color: "#6B6250", maxWidth: 148 }}>
      {review === "pending" ? (
        <div className="no-print flex gap-1 justify-center">
          <button onClick={() => onReview("approved")} className="flex items-center gap-1 px-2 py-1 rounded" style={{ backgroundColor: STAMP_GREEN, color: "#fff" }}>
            <Check size={10} /> APPROVE
          </button>
          <button onClick={() => onReview("rejected")} className="flex items-center gap-1 px-2 py-1 rounded" style={{ backgroundColor: STAMP_RED, color: "#fff" }}>
            <X size={10} /> REJECT
          </button>
        </div>
      ) : (
        <>
          <div>{review === "approved" ? "VERIFIED" : "REJECTED"} BY {(doc.reviewedBy || "").split("@")[0].toUpperCase()}</div>
          <div>{doc.reviewedAt ? doc.reviewedAt.slice(0, 10) : ""}</div>
          <button onClick={() => onReview("pending")} className="no-print underline mt-1">reopen review</button>
        </>
      )}
    </div>
    </div>
  );
}

// ---- Add Document Form ---------------------------------------------------
function AddDocumentForm({ vendorId, onAdd, onCancel }) {
  const [type, setType] = useState(DOC_TYPES[0]);
  const [customType, setCustomType] = useState("");
  const [issueDate, setIssueDate] = useState("");
  const [expiryDate, setExpiryDate] = useState("");
  const [file, setFile] = useState(null);
  const [error, setError] = useState("");
  const [uploading, setUploading] = useState(false);

  const finalType = type === "__custom" ? customType : type;

  function validate() {
    if (!finalType.trim()) return "Choose or enter a document type.";
    if (!issueDate) return "Issue date is required.";
    if (!expiryDate) return "Expiry date is required.";
    if (new Date(expiryDate) <= new Date(issueDate)) {
      return "Expiry date must be after the issue date.";
    }
    if (file && file.size > 8 * 1024 * 1024) {
      return "File is too large — please keep it under 8MB.";
    }
    return "";
  }

  async function handleSubmit() {
    const err = validate();
    if (err) {
      setError(err);
      return;
    }
    setError("");

    let fileUrl = null;
    if (file) {
      setUploading(true);
      const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
      const path = `${vendorId}/${Date.now()}_${safeName}`;
      const { error: uploadErr } = await supabase.storage
        .from("compliance-documents")
        .upload(path, file);
      setUploading(false);
      if (uploadErr) {
        setError("File upload failed: " + uploadErr.message);
        return;
      }
      const { data } = supabase.storage.from("compliance-documents").getPublicUrl(path);
      fileUrl = data.publicUrl;
    }

    onAdd({ id: uid(), type: finalType.trim(), issueDate, expiryDate, fileUrl });
  }

  return (
    <div
      className="p-4 rounded-lg mt-3"
      style={{ backgroundColor: "#E9E1CB", border: `1px solid ${PAPER_LINE}` }}
    >
      <div className="grid grid-cols-1 gap-3">
        <div>
          <label style={{ fontFamily: DATA_FONT, fontSize: 11, color: INK_TEXT }}>DOCUMENT TYPE</label>
          <select
            value={type}
            onChange={(e) => setType(e.target.value)}
            className="w-full mt-1 px-2 py-2 rounded"
            style={{ border: `1px solid ${GOLD}`, backgroundColor: PAPER, fontFamily: DATA_FONT, fontSize: 13 }}
          >
            {DOC_TYPES.map((t) => (
              <option key={t} value={t}>{t}</option>
            ))}
            <option value="__custom">Other / custom...</option>
          </select>
        </div>
        {type === "__custom" && (
          <input
            value={customType}
            onChange={(e) => setCustomType(e.target.value)}
            placeholder="Document name"
            className="w-full px-2 py-2 rounded"
            style={{ border: `1px solid ${GOLD}`, backgroundColor: PAPER, fontFamily: DATA_FONT, fontSize: 13 }}
          />
        )}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label style={{ fontFamily: DATA_FONT, fontSize: 11, color: INK_TEXT }}>ISSUE DATE</label>
            <input
              type="date"
              value={issueDate}
              onChange={(e) => setIssueDate(e.target.value)}
              className="w-full mt-1 px-2 py-2 rounded"
              style={{ border: `1px solid ${GOLD}`, backgroundColor: PAPER, fontFamily: DATA_FONT, fontSize: 13 }}
            />
          </div>
          <div>
            <label style={{ fontFamily: DATA_FONT, fontSize: 11, color: INK_TEXT }}>EXPIRY DATE</label>
            <input
              type="date"
              value={expiryDate}
              onChange={(e) => setExpiryDate(e.target.value)}
              className="w-full mt-1 px-2 py-2 rounded"
              style={{ border: `1px solid ${GOLD}`, backgroundColor: PAPER, fontFamily: DATA_FONT, fontSize: 13 }}
            />
          </div>
        </div>
        <div>
          <label style={{ fontFamily: DATA_FONT, fontSize: 11, color: INK_TEXT }}>
            ATTACH FILE (PDF OR PHOTO, OPTIONAL)
          </label>
          <input
            type="file"
            accept=".pdf,image/*"
            onChange={(e) => setFile(e.target.files?.[0] || null)}
            className="w-full mt-1 px-2 py-2 rounded"
            style={{ border: `1px solid ${GOLD}`, backgroundColor: PAPER, fontFamily: DATA_FONT, fontSize: 12 }}
          />
        </div>
      </div>

      {error && (
        <p className="mt-3" style={{ fontFamily: DATA_FONT, fontSize: 12, color: STAMP_RED }}>
          {error}
        </p>
      )}

      <div className="flex gap-2 mt-4">
        <button
          onClick={handleSubmit}
          disabled={uploading}
          className="px-4 py-2 rounded font-semibold disabled:opacity-50"
          style={{ backgroundColor: INK, color: PAPER, fontFamily: DATA_FONT, fontSize: 12, letterSpacing: 1 }}
        >
          {uploading ? "UPLOADING…" : "STAMP DOCUMENT"}
        </button>
        <button
          onClick={onCancel}
          className="px-4 py-2 rounded font-semibold"
          style={{ border: `1px solid ${INK}`, color: INK, fontFamily: DATA_FONT, fontSize: 12, letterSpacing: 1 }}
        >
          CANCEL
        </button>
      </div>
    </div>
  );
}

// ---- Passport Detail View ------------------------------------------------
// ---- Confirm Dialog -----------------------------------------------------
function ConfirmDialog({ title, message, confirmLabel, onConfirm, onCancel }) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-5"
      style={{ backgroundColor: "rgba(10,25,48,0.75)" }}
    >
      <div
        className="w-full max-w-sm rounded-xl p-6"
        style={{ backgroundColor: PAPER, border: `1px solid ${STAMP_RED}` }}
      >
        <h3 style={{ fontFamily: DISPLAY_FONT, fontSize: 19, color: INK_TEXT }} className="mb-2">
          {title}
        </h3>
        <p style={{ fontFamily: DATA_FONT, fontSize: 12, color: "#6B6250", lineHeight: 1.6 }} className="mb-6">
          {message}
        </p>
        <div className="flex gap-2">
          <button
            onClick={onConfirm}
            className="flex-1 py-2 rounded font-semibold"
            style={{ backgroundColor: STAMP_RED, color: PAPER, fontFamily: DATA_FONT, fontSize: 12, letterSpacing: 1 }}
          >
            {confirmLabel || "DELETE"}
          </button>
          <button
            onClick={onCancel}
            className="flex-1 py-2 rounded font-semibold"
            style={{ border: `1px solid ${INK}`, color: INK, fontFamily: DATA_FONT, fontSize: 12, letterSpacing: 1 }}
          >
            CANCEL
          </button>
        </div>
      </div>
    </div>
  );
}

function AmlPanel({ vendor, onSave, onScreen, screening, screenResult }) {
  const [editing, setEditing] = useState(false);
  const [risk, setRisk] = useState(vendor.amlRisk || "unrated");
  const [owners, setOwners] = useState(vendor.beneficialOwners || "");
  const [pep, setPep] = useState(vendor.pepStatus || "not_screened");
  const [pepDecl, setPepDecl] = useState(vendor.pepDeclaration || "none");
  const [pepDeclAt, setPepDeclAt] = useState(vendor.pepDeclaredAt || "");
  const [sanc, setSanc] = useState(vendor.sanctionsStatus || "not_screened");
  const [screened, setScreened] = useState(vendor.amlScreenedAt || "");
  const flags = amlFlags(vendor);
  const field = { fontFamily: DATA_FONT, fontSize: 12, border: `1px solid ${GOLD}`, backgroundColor: "#fff", padding: "4px 6px", width: "100%" };
  const label = { fontFamily: DATA_FONT, fontSize: 10, color: "#6B6250" };

  function save() {
    onSave(vendor.id, {
      amlRisk: risk,
      beneficialOwners: owners.trim(),
      pepStatus: pep,
      pepDeclaration: pepDecl,
      pepDeclaredAt: pepDecl === "none" ? null : pepDeclAt || new Date().toISOString().slice(0, 10),
      sanctionsStatus: sanc,
      amlScreenedAt: screened || null,
    });
    setEditing(false);
  }

  return (
    <div className="mt-8 pt-5" style={{ borderTop: `1px dashed ${GOLD}` }}>
      <div className="flex items-center justify-between mb-3">
        <span className="flex items-center gap-2" style={{ fontFamily: DATA_FONT, fontSize: 11, letterSpacing: 2, color: "#6B6250" }}>
          <Scale size={14} /> AML & KYC
        </span>
        {!editing && (
          <button onClick={() => setEditing(true)} className="no-print flex items-center gap-1" style={{ color: GOLD, fontFamily: DATA_FONT, fontSize: 11 }}>
            <Pencil size={11} /> UPDATE
          </button>
        )}
      </div>

      {editing ? (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label style={label}>RISK RATING</label>
              <select value={risk} onChange={(e) => setRisk(e.target.value)} style={field}>
                {Object.entries(AML_RISK).map(([k, m]) => <option key={k} value={k}>{m.label}</option>)}
              </select>
            </div>
            <div>
              <label style={label}>LAST SCREENED</label>
              <input type="date" value={screened} onChange={(e) => setScreened(e.target.value)} style={field} />
            </div>
            <div>
              <label style={label}>PEP SELF-DECLARATION</label>
              <select value={pepDecl} onChange={(e) => setPepDecl(e.target.value)} style={field}>
                {Object.entries(PEP_DECL).map(([k, m]) => <option key={k} value={k}>{m.label}</option>)}
              </select>
            </div>
            <div>
              <label style={label}>DECLARATION DATE</label>
              <input type="date" value={pepDeclAt} onChange={(e) => setPepDeclAt(e.target.value)} style={field} />
            </div>
            <div>
              <label style={label}>PEP CHECK (manual)</label>
              <select value={pep} onChange={(e) => setPep(e.target.value)} style={field}>
                {Object.entries(SCREEN_STATUS).map(([k, m]) => <option key={k} value={k}>{m.label}</option>)}
              </select>
            </div>
            <div>
              <label style={label}>SANCTIONS CHECK</label>
              <select value={sanc} onChange={(e) => setSanc(e.target.value)} style={field}>
                {Object.entries(SCREEN_STATUS).map(([k, m]) => <option key={k} value={k}>{m.label}</option>)}
              </select>
            </div>
          </div>
          <div>
            <label style={label}>BENEFICIAL OWNERS (name and % held, one per line)</label>
            <textarea rows={3} value={owners} onChange={(e) => setOwners(e.target.value)} style={field} />
          </div>
          <div className="flex gap-2">
            <button onClick={save} className="px-3 py-1.5 rounded" style={{ backgroundColor: INK, color: PAPER, fontFamily: DATA_FONT, fontSize: 11 }}>SAVE AML RECORD</button>
            <button onClick={() => setEditing(false)} className="px-3 py-1.5 rounded" style={{ border: `1px solid ${GOLD}`, color: GOLD, fontFamily: DATA_FONT, fontSize: 11 }}>CANCEL</button>
          </div>
        </div>
      ) : (
        <div className="space-y-2" style={{ fontFamily: DATA_FONT, fontSize: 12, color: INK_TEXT }}>
          <div><span style={{ color: "#8A8272" }}>RISK — </span><b style={{ color: AML_RISK[vendor.amlRisk || "unrated"].color }}>{AML_RISK[vendor.amlRisk || "unrated"].label}</b></div>
          <div><span style={{ color: "#8A8272" }}>PEP — </span><b style={{ color: SCREEN_STATUS[vendor.pepStatus || "not_screened"].color }}>{SCREEN_STATUS[vendor.pepStatus || "not_screened"].label}</b>
            <span style={{ color: "#8A8272" }}> · SANCTIONS — </span><b style={{ color: SCREEN_STATUS[vendor.sanctionsStatus || "not_screened"].color }}>{SCREEN_STATUS[vendor.sanctionsStatus || "not_screened"].label}</b></div>
          <div><span style={{ color: "#8A8272" }}>PEP DECLARATION — </span><b style={{ color: PEP_DECL[vendor.pepDeclaration || "none"].color }}>{PEP_DECL[vendor.pepDeclaration || "none"].label}</b>{vendor.pepDeclaredAt ? ` (${vendor.pepDeclaredAt})` : ""}</div>
          <div><span style={{ color: "#8A8272" }}>LAST SCREENED — </span>{vendor.amlScreenedAt || "—"}</div>
          <div style={{ whiteSpace: "pre-line" }}><span style={{ color: "#8A8272" }}>OWNERS — </span>{vendor.beneficialOwners || "Not declared"}</div>

          <div className="no-print pt-2">
            <button onClick={() => onScreen(vendor)} disabled={screening} className="px-3 py-1.5 rounded" style={{ backgroundColor: INK, color: PAPER, fontFamily: DATA_FONT, fontSize: 11, opacity: screening ? 0.6 : 1 }}>
              {screening ? "SCREENING…" : "SCREEN SANCTIONS NOW (UN + OFAC + SA FIC)"}
            </button>
            <div style={{ color: "#8A8272", fontSize: 10, marginTop: 4 }}>Checks the vendor name and each beneficial owner against the UN, OFAC and South African FIC lists. PEP is a self-declaration plus manual check.</div>
          </div>
          {screenResult && screenResult.results && (
            <div className="no-print mt-2 p-2" style={{ border: `1px dashed ${GOLD}`, fontSize: 11 }}>
              {screenResult.results.map((r) => (
                <div key={r.name} className="mb-2">
                  <b>{r.name}</b>{" "}
                  {r.hits.length === 0 ? <span style={{ color: STAMP_GREEN }}>— no match on the sanctions lists</span> : <span style={{ color: STAMP_RED }}>— {r.hits.length} possible match{r.hits.length > 1 ? "es" : ""}</span>}
                  {r.hits.map((h) => (
                    <div key={h.list + h.id} style={{ marginLeft: 10, color: INK_TEXT }}>
                      ⚑ [{h.list}] {h.name} ({h.type}{h.program ? `, ${h.program}` : ""}){h.info ? ` — ${h.info}` : ""}{h.matchedOn ? ` — matched alias "${h.matchedOn}"` : ""} · {h.score}%
                    </div>
                  ))}
                </div>
              ))}
              {screenResult.results.some((r) => r.hits.length > 0) && (
                <div style={{ color: STAMP_AMBER }}>A possible match is not a confirmed match. Compare date of birth and nationality on the official list, then use UPDATE to set the result to Clear or Match found.</div>
              )}
              {screenResult.lists && screenResult.lists.FIC && !screenResult.lists.FIC.ok && (
                <div style={{ color: STAMP_AMBER }}>South African FIC list could not be loaded, so only {screenResult.checked.join(" + ")} were checked.</div>
              )}
              <div style={{ color: "#8A8272", marginTop: 4 }}>Lists loaded {new Date(screenResult.fetchedAt).toLocaleString()}</div>
            </div>
          )}
          {flags.length > 0 && (
            <ul className="mt-2 space-y-1">
              {flags.map((f) => (
                <li key={f.text} style={{ color: f.severe ? STAMP_RED : STAMP_AMBER, fontWeight: f.severe ? 700 : 400 }}>
                  ⚑ {f.text}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function PassportDetail({ vendor, onBack, onAddDocument, onRemoveDocument, onReviewDocument, onSaveAml, onSaveCheck, onAddFinding, onUpdateFinding, onScreen, screening, screenResult, onUpdate, onDelete }) {
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmDocId, setConfirmDocId] = useState(null);
  const status = vendorStatus(vendor);
  const meta = STATUS_META[status];

  const angles = useMemo(
    () => vendor.documents.map(() => Math.floor(Math.random() * 16 - 8)),
    [vendor.documents.length]
  );

  return (
    <div className="max-w-5xl mx-auto">
      <div className="no-print flex items-center justify-between mb-4">
        <button
          onClick={onBack}
          className="flex items-center gap-1 text-sm"
          style={{ color: GOLD_LIGHT, fontFamily: DATA_FONT }}
        >
          <ChevronLeft size={16} /> ALL VENDORS
        </button>
        <button
          onClick={() => runExport(() => exportPassportPdf(vendor))}
          className="flex items-center gap-1 px-3 py-1.5 rounded text-sm"
          style={{ border: `1px solid ${GOLD_LIGHT}`, color: GOLD_LIGHT, fontFamily: DATA_FONT, fontSize: 11 }}
        >
          <Download size={13} /> EXPORT THIS PASSPORT
        </button>
      </div>

      <div
        className="rounded-xl overflow-hidden shadow-2xl grid grid-cols-1 md:grid-cols-2 print-area"
        style={{ minHeight: 480 }}
      >
        {/* Left page: bio data */}
        <div
          className="p-8 pb-16 relative"
          style={{
            backgroundColor: PAPER,
            backgroundImage: `repeating-linear-gradient(0deg, transparent, transparent 27px, ${PAPER_LINE} 28px)`,
            borderRight: `2px dashed ${GOLD}`,
          }}
        >
          <div className="flex items-center gap-2 mb-6" style={{ color: GOLD }}>
            <ShieldCheck size={20} />
            <span style={{ fontFamily: DATA_FONT, fontSize: 11, letterSpacing: 2 }}>
              COMPLISURE
            </span>
          </div>

          <h1
            style={{ fontFamily: DISPLAY_FONT, color: INK_TEXT, fontSize: 28, lineHeight: 1.15 }}
            className="mb-1 flex items-center gap-2"
          >
            <span style={{ fontSize: 22 }}>{countryMeta(vendor.country).flag}</span>
            {vendor.name}
          </h1>
          <p style={{ fontFamily: DATA_FONT, fontSize: 12, color: "#6B6250", letterSpacing: 1 }}>
            {vendor.category.toUpperCase()} · {countryMeta(vendor.country).label.toUpperCase()}
          </p>

          {editing ? (
            <div className="mt-5">
              <VendorForm
                mode="edit"
                initialValues={vendor}
                onCancel={() => setEditing(false)}
                onSubmit={(updates) => {
                  onUpdate(vendor.id, updates);
                  setEditing(false);
                }}
              />
            </div>
          ) : (
            <>
              <div className="mt-6 space-y-3" style={{ fontFamily: DATA_FONT, fontSize: 13, color: INK_TEXT }}>
                <div>
                  <span style={{ color: "#8A8272" }}>CONTACT — </span>
                  {vendor.contact || "—"}
                </div>
                <div>
                  <span style={{ color: "#8A8272" }}>PASSPORT ISSUED — </span>
                  {vendor.memberSince}
                </div>
                <div>
                  <span style={{ color: "#8A8272" }}>RECORD ID — </span>
                  {vendor.id.toUpperCase()}
                </div>
              </div>

              <div className="flex items-center gap-3 mt-8">
                <div
                  className="inline-flex items-center gap-2 px-3 py-2 rounded-full"
                  style={{ border: `2px solid ${meta.color}`, color: meta.color }}
                >
                  <BadgeCheck size={16} />
                  <span style={{ fontFamily: DATA_FONT, fontSize: 12, fontWeight: 700, letterSpacing: 1 }}>
                    {meta.label.toUpperCase()}
                  </span>
                </div>
                <button
                  onClick={() => setEditing(true)}
                  className="no-print flex items-center gap-1 px-3 py-2 rounded-full"
                  style={{ border: `1px solid ${GOLD}`, color: GOLD, fontFamily: DATA_FONT, fontSize: 12 }}
                >
                  <Pencil size={13} /> EDIT
                </button>
              </div>

              <AmlPanel key={vendor.id + (vendor.amlScreenedAt || "") + (vendor.amlRisk || "")} vendor={vendor} onSave={onSaveAml} onScreen={onScreen} screening={screening} screenResult={screenResult} />

              <Panel360
                key={`${vendor.id}-360-${vendor.sanctionsStatus || ""}-${vendor.pepStatus || ""}-${vendor.pepDeclaration || ""}-${Object.values(vendor.checks || {}).map((c) => c.status + (c.verifiedAt || "")).join("")}`}
                vendor={vendor}
                onSaveCheck={onSaveCheck}
              />

              <FindingsPanel vendor={vendor} onAddFinding={onAddFinding} onUpdateFinding={onUpdateFinding} />
            </>
          )}

          <button
            onClick={() => setConfirmDelete(true)}
            className="no-print absolute bottom-6 left-8 flex items-center gap-1 text-xs"
            style={{ color: STAMP_RED, fontFamily: DATA_FONT }}
          >
            <Trash2 size={13} /> REMOVE VENDOR PASSPORT
          </button>

          {confirmDelete && (
            <ConfirmDialog
              title="Remove this vendor passport?"
              message={`This permanently deletes "${vendor.name}" and all ${vendor.documents.length} attached compliance document${vendor.documents.length === 1 ? "" : "s"}. This cannot be undone.`}
              confirmLabel="DELETE VENDOR"
              onConfirm={() => {
                setConfirmDelete(false);
                onDelete(vendor.id);
              }}
              onCancel={() => setConfirmDelete(false)}
            />
          )}
        </div>

        {/* Right page: stamps */}
        <div
          className="p-8"
          style={{
            backgroundColor: PAPER,
            backgroundImage: `radial-gradient(${PAPER_LINE} 1px, transparent 1px)`,
            backgroundSize: "14px 14px",
          }}
        >
          <div className="flex items-center justify-between mb-5">
            <span style={{ fontFamily: DATA_FONT, fontSize: 11, letterSpacing: 2, color: "#8A8272" }}>
              VISA & ENDORSEMENT STAMPS
            </span>
            <button
              onClick={() => setAdding((a) => !a)}
              className="no-print flex items-center gap-1 px-2 py-1 rounded"
              style={{ backgroundColor: INK, color: PAPER, fontFamily: DATA_FONT, fontSize: 11 }}
            >
              <Plus size={13} /> ADD
            </button>
          </div>

          {vendor.documents.length === 0 && !adding && (
            <div
              className="flex flex-col items-center justify-center text-center py-14 rounded-lg"
              style={{ border: `1px dashed ${GOLD}`, color: "#8A8272" }}
            >
              <p style={{ fontFamily: DATA_FONT, fontSize: 12 }}>
                No stamps yet. Add the vendor's first compliance document.
              </p>
            </div>
          )}

          <div className="flex flex-wrap gap-5">
            {vendor.documents.map((doc, i) => (
              <Stamp
                key={doc.id}
                doc={doc}
                angle={angles[i] || 0}
                onRemove={() => setConfirmDocId(doc.id)}
                onReview={(st) => onReviewDocument(vendor.id, doc.id, st)}
              />
            ))}
          </div>

          {confirmDocId && (
            <ConfirmDialog
              title="Remove this document?"
              message={`This deletes the "${vendor.documents.find((d) => d.id === confirmDocId)?.type}" record from ${vendor.name}'s passport. This cannot be undone.`}
              confirmLabel="REMOVE DOCUMENT"
              onConfirm={() => {
                onRemoveDocument(confirmDocId);
                setConfirmDocId(null);
              }}
              onCancel={() => setConfirmDocId(null)}
            />
          )}

          {adding && (
            <AddDocumentForm
              vendorId={vendor.id}
              onCancel={() => setAdding(false)}
              onAdd={(doc) => {
                onAddDocument(vendor.id, doc);
                setAdding(false);
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}

// ---- Findings panel -----------------------------------------------------------
function FindingsPanel({ vendor, onAddFinding, onUpdateFinding }) {
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ title: "", owner: "", dueDate: "", module: "" });
  const [act, setAct] = useState(null); // { id, mode: "extend" | "close", date, note }
  const [showClosed, setShowClosed] = useState(false);
  const field = { fontFamily: DATA_FONT, fontSize: 12, border: `1px solid ${GOLD}`, backgroundColor: "#fff", padding: "4px 6px", width: "100%" };
  const label = { fontFamily: DATA_FONT, fontSize: 10, color: "#6B6250" };
  const list = vendor.findings || [];
  const open = list.filter((f) => f.status !== "closed");
  const closed = list.filter((f) => f.status === "closed");
  const counts = findingCounts(vendor);

  async function add() {
    if (!form.title.trim() || !form.dueDate) {
      alert("Please enter what the problem is and a due date.");
      return;
    }
    await onAddFinding(vendor.id, { ...form, title: form.title.trim(), owner: form.owner.trim() });
    setForm({ title: "", owner: "", dueDate: "", module: "" });
    setAdding(false);
  }

  async function submitAct(f) {
    if (act.mode === "extend") {
      if (!act.date || act.date <= (f.dueDate || "")) {
        alert("Choose a new due date later than the current one.");
        return;
      }
      if (!act.note.trim()) {
        alert("Please give a reason for the extension.");
        return;
      }
      await onUpdateFinding(vendor.id, f, { type: "extend", date: act.date, note: act.note.trim() });
    } else {
      if (!act.note.trim()) {
        alert("Please describe how this was resolved.");
        return;
      }
      await onUpdateFinding(vendor.id, f, { type: "close", note: act.note.trim() });
    }
    setAct(null);
  }

  function row(f) {
    const s = findingState(f);
    const st = FINDING_STATUS[f.status] || FINDING_STATUS.open;
    const mod = MODULES.find((m) => m.key === f.module);
    return (
      <div key={f.id} style={{ fontFamily: DATA_FONT, fontSize: 12, color: INK_TEXT, borderBottom: `1px solid ${PAPER_LINE}`, paddingBottom: 8 }}>
        <div className="flex items-start justify-between gap-2">
          <b>{f.title}</b>
          <span style={{ border: `1px solid ${s.late ? STAMP_RED : st.color}`, color: s.late ? STAMP_RED : st.color, fontSize: 10, fontWeight: 700, borderRadius: 999, padding: "1px 8px", whiteSpace: "nowrap" }}>
            {s.late ? `OVERDUE ${s.daysLate}D` : st.label.toUpperCase()}
          </span>
        </div>
        <div style={{ fontSize: 11, color: "#6B6250", marginTop: 2 }}>
          {mod ? `${mod.name} · ` : ""}Owner: {f.owner || "not assigned"} · Due {f.dueDate || "-"}
          {f.extensions ? ` · extended ${f.extensions}x (first due ${f.originalDueDate})` : ""}
        </div>
        {s.escalate && (
          <div style={{ color: STAMP_RED, fontSize: 11, fontWeight: 700, marginTop: 2 }}>
            ESCALATE: the deadline has been extended {f.extensions} times. Report this to management.
          </div>
        )}
        {f.extensionLog && <div style={{ fontSize: 10, color: "#8A8272", marginTop: 2, whiteSpace: "pre-line" }}>{f.extensionLog}</div>}
        {f.status === "closed" && (
          <div style={{ fontSize: 11, marginTop: 2 }}>
            Closed {f.closedAt ? f.closedAt.slice(0, 10) : ""}{f.closedBy ? ` by ${f.closedBy.split("@")[0]}` : ""}: {f.closureNote}
          </div>
        )}

        {f.status !== "closed" && act?.id !== f.id && (
          <div className="no-print flex flex-wrap gap-3 mt-1" style={{ fontSize: 11 }}>
            {f.status === "open" && (
              <button onClick={() => onUpdateFinding(vendor.id, f, { type: "start" })} style={{ color: GOLD }}>START WORK</button>
            )}
            <button onClick={() => setAct({ id: f.id, mode: "extend", date: "", note: "" })} style={{ color: GOLD }}>EXTEND DUE DATE</button>
            <button onClick={() => setAct({ id: f.id, mode: "close", date: "", note: "" })} style={{ color: STAMP_GREEN, fontWeight: 700 }}>CLOSE</button>
          </div>
        )}

        {act?.id === f.id && (
          <div className="no-print space-y-2 mt-2 p-2" style={{ border: `1px dashed ${GOLD}` }}>
            {act.mode === "extend" && (
              <div>
                <label style={label}>NEW DUE DATE</label>
                <input type="date" value={act.date} onChange={(e) => setAct({ ...act, date: e.target.value })} style={field} />
              </div>
            )}
            <div>
              <label style={label}>{act.mode === "extend" ? "REASON FOR EXTENSION" : "HOW WAS IT RESOLVED?"}</label>
              <textarea rows={2} value={act.note} onChange={(e) => setAct({ ...act, note: e.target.value })} style={field} />
            </div>
            <div className="flex gap-2">
              <button onClick={() => submitAct(f)} className="px-3 py-1.5 rounded" style={{ backgroundColor: INK, color: PAPER, fontFamily: DATA_FONT, fontSize: 11 }}>
                {act.mode === "extend" ? "SAVE EXTENSION" : "CLOSE FINDING"}
              </button>
              <button onClick={() => setAct(null)} className="px-3 py-1.5 rounded" style={{ border: `1px solid ${GOLD}`, color: GOLD, fontFamily: DATA_FONT, fontSize: 11 }}>CANCEL</button>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="mt-8 pt-5" style={{ borderTop: `1px dashed ${GOLD}` }}>
      <div className="flex items-center justify-between mb-1">
        <span className="flex items-center gap-2" style={{ fontFamily: DATA_FONT, fontSize: 11, letterSpacing: 2, color: "#6B6250" }}>
          <Flag size={14} /> FINDINGS
        </span>
        <b style={{ fontFamily: DATA_FONT, fontSize: 12, color: counts.overdue || counts.escalated ? STAMP_RED : counts.open ? STAMP_AMBER : STAMP_GREEN }}>
          {counts.open ? `${counts.open} OPEN${counts.overdue ? ` · ${counts.overdue} OVERDUE` : ""}${counts.escalated ? ` · ${counts.escalated} ESCALATE` : ""}` : "NONE OPEN"}
        </b>
      </div>
      <div style={{ fontFamily: DATA_FONT, fontSize: 10, color: "#8A8272", marginBottom: 8 }}>
        Every problem gets an owner and a due date, and stays here until it is closed.
      </div>

      <div className="space-y-3">
        {open.length === 0 && !adding && (
          <div style={{ fontFamily: DATA_FONT, fontSize: 11, color: "#6B6250" }}>No open findings for this vendor.</div>
        )}
        {open.map(row)}
      </div>

      {adding ? (
        <div className="no-print space-y-2 mt-3 p-2" style={{ border: `1px dashed ${GOLD}` }}>
          <div>
            <label style={label}>WHAT IS THE PROBLEM?</label>
            <input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="e.g. Insurance policy expired" style={field} />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label style={label}>OWNER (who fixes it)</label>
              <input value={form.owner} onChange={(e) => setForm({ ...form, owner: e.target.value })} placeholder="name or email" style={field} />
            </div>
            <div>
              <label style={label}>DUE DATE</label>
              <input type="date" value={form.dueDate} onChange={(e) => setForm({ ...form, dueDate: e.target.value })} style={field} />
            </div>
          </div>
          <div>
            <label style={label}>RELATED CHECK (optional)</label>
            <select value={form.module} onChange={(e) => setForm({ ...form, module: e.target.value })} style={field}>
              <option value="">None</option>
              {MODULES.map((m) => <option key={m.key} value={m.key}>{m.name}</option>)}
            </select>
          </div>
          <div className="flex gap-2">
            <button onClick={add} className="px-3 py-1.5 rounded" style={{ backgroundColor: INK, color: PAPER, fontFamily: DATA_FONT, fontSize: 11 }}>OPEN FINDING</button>
            <button onClick={() => setAdding(false)} className="px-3 py-1.5 rounded" style={{ border: `1px solid ${GOLD}`, color: GOLD, fontFamily: DATA_FONT, fontSize: 11 }}>CANCEL</button>
          </div>
        </div>
      ) : (
        <button onClick={() => setAdding(true)} className="no-print flex items-center gap-1 mt-3" style={{ color: GOLD, fontFamily: DATA_FONT, fontSize: 11 }}>
          <Plus size={11} /> OPEN A FINDING
        </button>
      )}

      {closed.length > 0 && (
        <div className="mt-3">
          <button onClick={() => setShowClosed(!showClosed)} className="no-print" style={{ color: "#6B6250", fontFamily: DATA_FONT, fontSize: 11 }}>
            {showClosed ? "HIDE" : "SHOW"} CLOSED ({closed.length})
          </button>
          {showClosed && <div className="space-y-3 mt-2">{closed.map(row)}</div>}
        </div>
      )}
    </div>
  );
}

// ---- CompliSure 360 panel ---------------------------------------------------
function Panel360({ vendor, onSaveCheck }) {
  const [openKey, setOpenKey] = useState(null);
  const [form, setForm] = useState({ status: "pending", reference: "", source: "", validUntil: "", notes: "" });
  const sc = score360(vendor);
  const field = { fontFamily: DATA_FONT, fontSize: 12, border: `1px solid ${GOLD}`, backgroundColor: "#fff", padding: "4px 6px", width: "100%" };
  const label = { fontFamily: DATA_FONT, fontSize: 10, color: "#6B6250" };

  function startEdit(m) {
    const rec = (vendor.checks || {})[m.key];
    setForm({
      status: rec ? rec.status : "pending",
      reference: rec ? rec.reference || "" : "",
      source: rec ? rec.source || "" : "",
      validUntil: rec ? rec.validUntil || "" : "",
      notes: rec ? rec.notes || "" : "",
    });
    setOpenKey(m.key);
  }

  async function save(m) {
    await onSaveCheck(vendor.id, m.key, {
      status: form.status,
      reference: form.reference.trim(),
      source: form.source.trim(),
      validUntil: form.validUntil || null,
      notes: form.notes.trim(),
    });
    setOpenKey(null);
  }

  return (
    <div className="mt-8 pt-5" style={{ borderTop: `1px dashed ${GOLD}` }}>
      <div className="flex items-center justify-between mb-1">
        <span className="flex items-center gap-2" style={{ fontFamily: DATA_FONT, fontSize: 11, letterSpacing: 2, color: "#6B6250" }}>
          <ShieldCheck size={14} /> COMPLISURE 360
        </span>
        <b style={{ fontFamily: DATA_FONT, fontSize: 12, color: sc.issues ? STAMP_RED : sc.verified === sc.total ? STAMP_GREEN : STAMP_AMBER }}>
          {sc.verified}/{sc.total} VERIFIED{sc.issues ? ` · ${sc.issues} ISSUE${sc.issues > 1 ? "S" : ""}` : ""}
        </b>
      </div>
      <div style={{ fontFamily: DATA_FONT, fontSize: 10, color: "#8A8272", marginBottom: 8 }}>
        Eight checks per vendor. A person verifies each one; CompliSure keeps the reference, evidence and expiry.
      </div>

      <div className="space-y-3">
        {MODULES.map((m, i) => {
          const s = moduleState(vendor, m);
          const cs = CHECK_STATUS[s.status];
          const where = m.where ? m.where[vendor.country] || m.where.ZA : null;
          return (
            <div key={m.key} style={{ fontFamily: DATA_FONT, fontSize: 12, color: INK_TEXT, borderBottom: `1px solid ${PAPER_LINE}`, paddingBottom: 8 }}>
              <div className="flex items-start justify-between gap-2">
                <div>
                  <b>{i + 1}. {m.name}</b>
                  <div style={{ color: "#8A8272", fontSize: 10 }}>{m.what}</div>
                </div>
                <span style={{ border: `1px solid ${cs.color}`, color: cs.color, fontSize: 10, fontWeight: 700, borderRadius: 999, padding: "1px 8px", whiteSpace: "nowrap" }}>
                  {cs.label.toUpperCase()}
                </span>
              </div>
              <div style={{ fontSize: 11, marginTop: 3 }}>{s.detail}</div>

              {m.auto ? (
                <div className="no-print" style={{ color: "#8A8272", fontSize: 10, marginTop: 2 }}>
                  Updated from the AML & KYC panel above.
                </div>
              ) : openKey === m.key ? (
                <div className="no-print space-y-2 mt-2 p-2" style={{ border: `1px dashed ${GOLD}` }}>
                  {where && <div style={{ color: "#6B6250", fontSize: 10 }}>Where to check: {where}</div>}
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label style={label}>STATUS</label>
                      <select value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })} style={field}>
                        <option value="not_started">Not started</option>
                        <option value="pending">In progress</option>
                        <option value="verified">Verified</option>
                        <option value="flagged">Flagged (problem found)</option>
                      </select>
                    </div>
                    <div>
                      <label style={label}>VALID UNTIL (optional)</label>
                      <input type="date" value={form.validUntil} onChange={(e) => setForm({ ...form, validUntil: e.target.value })} style={field} />
                    </div>
                    <div>
                      <label style={label}>REFERENCE (number / PIN)</label>
                      <input value={form.reference} onChange={(e) => setForm({ ...form, reference: e.target.value })} style={field} />
                    </div>
                    <div>
                      <label style={label}>CHECKED WITH</label>
                      <input value={form.source} onChange={(e) => setForm({ ...form, source: e.target.value })} placeholder="e.g. CIPC search" style={field} />
                    </div>
                  </div>
                  <div>
                    <label style={label}>NOTES</label>
                    <textarea rows={2} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} style={field} />
                  </div>
                  <div className="flex gap-2">
                    <button onClick={() => save(m)} className="px-3 py-1.5 rounded" style={{ backgroundColor: INK, color: PAPER, fontFamily: DATA_FONT, fontSize: 11 }}>SAVE CHECK</button>
                    <button onClick={() => setOpenKey(null)} className="px-3 py-1.5 rounded" style={{ border: `1px solid ${GOLD}`, color: GOLD, fontFamily: DATA_FONT, fontSize: 11 }}>CANCEL</button>
                  </div>
                </div>
              ) : (
                <button onClick={() => startEdit(m)} className="no-print flex items-center gap-1 mt-1" style={{ color: GOLD, fontFamily: DATA_FONT, fontSize: 11 }}>
                  <Pencil size={11} /> RECORD CHECK
                </button>
              )}
              {!m.auto && (vendor.checks || {})[m.key]?.notes && openKey !== m.key && (
                <div style={{ color: "#6B6250", fontSize: 10, marginTop: 2 }}>Note: {(vendor.checks || {})[m.key].notes}</div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---- Vendor Cover Card ----------------------------------------------------
function VendorCover({ vendor, onOpen }) {
  const status = vendorStatus(vendor);
  const meta = STATUS_META[status];
  return (
    <button
      onClick={onOpen}
      className="text-left rounded-lg p-5 transition-transform hover:-translate-y-1 focus:outline-none focus-visible:ring-2"
      style={{
        backgroundColor: INK,
        backgroundImage: `linear-gradient(135deg, ${INK} 0%, ${INK_DARK} 100%)`,
        border: `1px solid ${GOLD}`,
        boxShadow: "0 6px 18px rgba(0,0,0,0.35)",
      }}
    >
      <div className="flex items-center justify-between mb-6">
        <ShieldCheck size={22} color={GOLD_LIGHT} />
        <div className="flex items-center gap-2">
          <span style={{ fontSize: 16 }} title={countryMeta(vendor.country).label}>
            {countryMeta(vendor.country).flag}
          </span>
          {amlFlags(vendor).some((f) => f.severe) && (
            <span title="AML flag" style={{ fontFamily: DATA_FONT, fontSize: 9, fontWeight: 700, color: "#E5604F", border: "1px solid #E5604F", borderRadius: 4, padding: "0 4px" }}>
              AML
            </span>
          )}
          <span title="CompliSure 360: verified modules" style={{ fontFamily: DATA_FONT, fontSize: 9, fontWeight: 700, color: GOLD_LIGHT, border: `1px solid ${GOLD_LIGHT}`, borderRadius: 4, padding: "0 4px" }}>
            360 · {score360(vendor).verified}/{MODULES.length}
          </span>
          <span
            className="w-2.5 h-2.5 rounded-full"
            style={{ backgroundColor: meta.color }}
            title={meta.label}
          />
        </div>
      </div>
      <h3 style={{ fontFamily: DISPLAY_FONT, color: PAPER, fontSize: 19, lineHeight: 1.25 }}>
        {vendor.name}
      </h3>
      <p style={{ fontFamily: DATA_FONT, fontSize: 11, color: GOLD_LIGHT, letterSpacing: 1, marginTop: 6 }}>
        {vendor.category.toUpperCase()}
      </p>
      <div className="flex items-center justify-between mt-8">
        <span style={{ fontFamily: DATA_FONT, fontSize: 11, color: meta.color, fontWeight: 700 }}>
          {meta.label}
        </span>
        <ArrowRight size={15} color={GOLD_LIGHT} />
      </div>
    </button>
  );
}

// ---- Register Vendor Form ---------------------------------------------
function VendorForm({ initialValues, mode, onSubmit, onCancel }) {
  const [name, setName] = useState(initialValues?.name || "");
  const [category, setCategory] = useState(initialValues?.category || CATEGORIES[0]);
  const [country, setCountry] = useState(initialValues?.country || COUNTRIES[0].code);
  const [contact, setContact] = useState(initialValues?.contact || "");
  const [error, setError] = useState("");

  function validate() {
    if (name.trim().length < 2) return "Vendor name must be at least 2 characters.";
    if (contact.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact.trim())) {
      return "Enter a valid email address, or leave contact blank.";
    }
    return "";
  }

  function handleSubmit() {
    const err = validate();
    if (err) {
      setError(err);
      return;
    }
    setError("");
    onSubmit({
      name: name.trim(),
      category,
      country,
      contact: contact.trim(),
    });
  }

  return (
    <div
      className="rounded-xl p-6 mb-8"
      style={{ backgroundColor: PAPER, border: `1px solid ${GOLD}` }}
    >
      <h3 style={{ fontFamily: DISPLAY_FONT, fontSize: 20, color: INK_TEXT }} className="mb-4">
        {mode === "edit" ? "Edit Vendor Details" : "Register a New Vendor Passport"}
      </h3>
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <div>
          <label style={{ fontFamily: DATA_FONT, fontSize: 11, color: "#6B6250" }}>VENDOR NAME</label>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="w-full mt-1 px-3 py-2 rounded"
            style={{ border: `1px solid ${GOLD}`, fontFamily: DATA_FONT, fontSize: 13, backgroundColor: "#fff" }}
            placeholder="e.g. Kinshasa Freight Co."
          />
        </div>
        <div>
          <label style={{ fontFamily: DATA_FONT, fontSize: 11, color: "#6B6250" }}>COUNTRY</label>
          <select
            value={country}
            onChange={(e) => setCountry(e.target.value)}
            className="w-full mt-1 px-3 py-2 rounded"
            style={{ border: `1px solid ${GOLD}`, fontFamily: DATA_FONT, fontSize: 13, backgroundColor: "#fff" }}
          >
            {COUNTRIES.map((c) => (
              <option key={c.code} value={c.code}>{c.flag} {c.label}</option>
            ))}
          </select>
        </div>
        <div>
          <label style={{ fontFamily: DATA_FONT, fontSize: 11, color: "#6B6250" }}>CATEGORY</label>
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            className="w-full mt-1 px-3 py-2 rounded"
            style={{ border: `1px solid ${GOLD}`, fontFamily: DATA_FONT, fontSize: 13, backgroundColor: "#fff" }}
          >
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </div>
        <div>
          <label style={{ fontFamily: DATA_FONT, fontSize: 11, color: "#6B6250" }}>CONTACT EMAIL</label>
          <input
            value={contact}
            onChange={(e) => setContact(e.target.value)}
            className="w-full mt-1 px-3 py-2 rounded"
            style={{ border: `1px solid ${GOLD}`, fontFamily: DATA_FONT, fontSize: 13, backgroundColor: "#fff" }}
            placeholder="compliance@vendor.cd"
          />
        </div>
      </div>

      {error && (
        <p className="mt-3" style={{ fontFamily: DATA_FONT, fontSize: 12, color: STAMP_RED }}>
          {error}
        </p>
      )}

      <div className="flex gap-2 mt-5">
        <button
          onClick={handleSubmit}
          className="px-5 py-2 rounded font-semibold"
          style={{ backgroundColor: INK, color: PAPER, fontFamily: DATA_FONT, fontSize: 12, letterSpacing: 1 }}
        >
          {mode === "edit" ? "SAVE CHANGES" : "ISSUE PASSPORT"}
        </button>
        <button
          onClick={onCancel}
          className="px-5 py-2 rounded font-semibold"
          style={{ border: `1px solid ${INK}`, color: INK, fontFamily: DATA_FONT, fontSize: 12, letterSpacing: 1 }}
        >
          CANCEL
        </button>
      </div>
    </div>
  );
}

// ---- Login Screen -----------------------------------------------------
function LoginScreen({ onAuthed }) {
  const [mode, setMode] = useState("signin"); // signin | signup
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [companyName, setCompanyName] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function handleSubmit(e) {
    e.preventDefault();
    setError("");
    setNotice("");
    if (!email.trim() || !password) {
      setError("Enter both email and password.");
      return;
    }
    if (mode === "signup" && !companyName.trim()) {
      setError("Enter your company name.");
      return;
    }
    setLoading(true);
    if (mode === "signin") {
      const { data, error: err } = await supabase.auth.signInWithPassword({
        email: email.trim(),
        password,
      });
      setLoading(false);
      if (err) {
        setError(err.message);
        return;
      }
      if (data?.session) onAuthed();
    } else {
      const { error: err } = await supabase.auth.signUp({
        email: email.trim(),
        password,
        options: { data: { company_name: companyName.trim() } },
      });
      setLoading(false);
      if (err) {
        setError(err.message);
        return;
      }
      setNotice("Account created. Check your email to confirm, then sign in.");
      setMode("signin");
    }
  }

  return (
    <div
      className="min-h-screen flex items-center justify-center p-5"
      style={{ backgroundColor: INK_DARK }}
    >
      <div
        className="w-full max-w-sm rounded-xl p-8"
        style={{ backgroundColor: PAPER, border: `1px solid ${GOLD}` }}
      >
        <div className="flex items-center gap-2 mb-1" style={{ color: GOLD }}>
          <ShieldCheck size={20} />
          <span style={{ fontFamily: DATA_FONT, fontSize: 11, letterSpacing: 2 }}>
            COMPLISURE
          </span>
        </div>
        <h1 style={{ fontFamily: DISPLAY_FONT, fontSize: 24, color: INK_TEXT }} className="mb-6">
          {mode === "signin" ? "Sign In" : "Create Your Account"}
        </h1>

        <form onSubmit={handleSubmit} className="space-y-4">
          {mode === "signup" && (
            <div>
              <label style={{ fontFamily: DATA_FONT, fontSize: 11, color: "#6B6250" }}>COMPANY NAME</label>
              <div className="flex items-center gap-2 mt-1 px-3 py-2 rounded" style={{ border: `1px solid ${GOLD}`, backgroundColor: "#fff" }}>
                <Building2 size={14} color="#8A8272" />
                <input
                  type="text"
                  value={companyName}
                  onChange={(e) => setCompanyName(e.target.value)}
                  className="w-full outline-none bg-transparent"
                  style={{ fontFamily: DATA_FONT, fontSize: 13 }}
                  placeholder="Kivu Freight & Logistics"
                  autoComplete="organization"
                />
              </div>
              <p style={{ fontFamily: DATA_FONT, fontSize: 10, color: "#8A8272" }} className="mt-1">
                Your team's own private workspace — other companies won't see your data.
              </p>
            </div>
          )}
          <div>
            <label style={{ fontFamily: DATA_FONT, fontSize: 11, color: "#6B6250" }}>EMAIL</label>
            <div className="flex items-center gap-2 mt-1 px-3 py-2 rounded" style={{ border: `1px solid ${GOLD}`, backgroundColor: "#fff" }}>
              <Mail size={14} color="#8A8272" />
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full outline-none bg-transparent"
                style={{ fontFamily: DATA_FONT, fontSize: 13 }}
                placeholder="you@company.com"
                autoComplete="email"
              />
            </div>
          </div>
          <div>
            <label style={{ fontFamily: DATA_FONT, fontSize: 11, color: "#6B6250" }}>PASSWORD</label>
            <div className="flex items-center gap-2 mt-1 px-3 py-2 rounded" style={{ border: `1px solid ${GOLD}`, backgroundColor: "#fff" }}>
              <Lock size={14} color="#8A8272" />
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full outline-none bg-transparent"
                style={{ fontFamily: DATA_FONT, fontSize: 13 }}
                placeholder="••••••••"
                autoComplete={mode === "signin" ? "current-password" : "new-password"}
              />
            </div>
          </div>

          {error && (
            <p style={{ fontFamily: DATA_FONT, fontSize: 12, color: STAMP_RED }}>{error}</p>
          )}
          {notice && (
            <p style={{ fontFamily: DATA_FONT, fontSize: 12, color: STAMP_GREEN }}>{notice}</p>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full py-2 rounded font-semibold disabled:opacity-50"
            style={{ backgroundColor: INK, color: PAPER, fontFamily: DATA_FONT, fontSize: 12, letterSpacing: 1 }}
          >
            {loading ? "PLEASE WAIT…" : mode === "signin" ? "SIGN IN" : "CREATE ACCOUNT"}
          </button>
        </form>

        <button
          onClick={() => {
            setMode(mode === "signin" ? "signup" : "signin");
            setError("");
            setNotice("");
          }}
          className="w-full text-center mt-5"
          style={{ fontFamily: DATA_FONT, fontSize: 12, color: "#6B6250" }}
        >
          {mode === "signin" ? "Need an account? Register here" : "Already have an account? Sign in"}
        </button>
      </div>
    </div>
  );
}

// ---- Main App -------------------------------------------------------------
export default function VendorCompliancePassport() {
  const [session, setSession] = useState(undefined); // undefined = checking, null = signed out
  const [orgId, setOrgId] = useState(null);
  const [orgReady, setOrgReady] = useState(false);
  const [vendors, setVendors] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [selectedId, setSelectedId] = useState(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [countryFilter, setCountryFilter] = useState("all");
  const [showRegister, setShowRegister] = useState(false);

  async function ensureProfile() {
    const { data: userData } = await supabase.auth.getUser();
    const user = userData?.user;
    if (!user) return;

    const { data: profile, error: profileErr } = await supabase
      .from("profiles")
      .select("org_id")
      .eq("id", user.id)
      .maybeSingle();

    if (profileErr) {
      console.error("Failed to check profile:", profileErr);
      setOrgReady(true);
      return;
    }

    if (profile) {
      setOrgId(profile.org_id);
      setOrgReady(true);
      return;
    }

    const companyName = user.user_metadata?.company_name || "My Company";
    const { data: newOrgId, error: rpcErr } = await supabase.rpc(
      "create_organization_for_user",
      { org_name: companyName }
    );

    if (rpcErr) {
      console.error("Failed to create organization:", rpcErr);
      setOrgReady(true);
      return;
    }

    setOrgId(newOrgId);
    setOrgReady(true);
  }

  async function loadVendors() {
    const { data, error } = await supabase
      .from("vendors")
      .select("id, name, category, country, contact, member_since, aml_risk, beneficial_owners, pep_status, pep_declaration, pep_declared_at, sanctions_status, sanctions_hits, aml_screened_at, documents(id, type, issue_date, expiry_date, file_url, review_status, reviewed_by, reviewed_at)")
      .order("created_at", { ascending: true });

    if (error) {
      console.error("Failed to load vendors:", error);
      setLoaded(true);
      return;
    }

    // CompliSure 360 records (if the table is not created yet, the panel simply starts empty)
    const checksByVendor = {};
    const { data: checkRows, error: checkErr } = await supabase
      .from("vendor_360_checks")
      .select("vendor_id, module, status, reference, source, valid_until, notes, verified_by, verified_at");
    if (checkErr) console.error("CompliSure 360 records not loaded:", checkErr);
    (checkRows || []).forEach((c) => {
      (checksByVendor[c.vendor_id] = checksByVendor[c.vendor_id] || {})[c.module] = {
        status: c.status,
        reference: c.reference,
        source: c.source,
        validUntil: c.valid_until,
        notes: c.notes,
        verifiedBy: c.verified_by,
        verifiedAt: c.verified_at,
      };
    });

    // Findings (if the table is not created yet, the list simply starts empty)
    const findingsByVendor = {};
    const { data: findingRows, error: findingErr } = await supabase
      .from("vendor_findings")
      .select("*")
      .order("created_at", { ascending: true });
    if (findingErr) console.error("Findings not loaded:", findingErr);
    (findingRows || []).forEach((r) => {
      (findingsByVendor[r.vendor_id] = findingsByVendor[r.vendor_id] || []).push(mapFinding(r));
    });

    const mapped = (data || []).map((v) => ({
      findings: findingsByVendor[v.id] || [],
      checks: checksByVendor[v.id] || {},
      id: v.id,
      name: v.name,
      category: v.category,
      country: v.country,
      contact: v.contact,
      memberSince: v.member_since,
      amlRisk: v.aml_risk,
      beneficialOwners: v.beneficial_owners,
      pepStatus: v.pep_status,
      sanctionsHits: v.sanctions_hits,
      pepDeclaration: v.pep_declaration,
      pepDeclaredAt: v.pep_declared_at,
      sanctionsStatus: v.sanctions_status,
      amlScreenedAt: v.aml_screened_at,
      documents: (v.documents || []).map((d) => ({
        id: d.id,
        type: d.type,
        issueDate: d.issue_date,
        expiryDate: d.expiry_date,
        fileUrl: d.file_url,
        reviewStatus: d.review_status,
        reviewedBy: d.reviewed_by,
        reviewedAt: d.reviewed_at,
      })),
    }));
    setVendors(mapped);
    setLoaded(true);
  }

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data: listener } = supabase.auth.onAuthStateChange((_event, newSession) => {
      setSession(newSession);
    });
    return () => listener.subscription.unsubscribe();
  }, []);

  useEffect(() => {
    if (session) {
      ensureProfile().then(() => loadVendors());
    } else {
      setOrgReady(false);
      setOrgId(null);
    }
  }, [session]);

  async function logAudit(action, details) {
    if (!orgId) return;
    const { error } = await supabase.from("audit_log").insert({
      org_id: orgId,
      actor_email: session?.user?.email || null,
      action,
      details,
    });
    if (error) console.error("Audit log write failed:", error);
  }

  async function openAudit() {
    setShowAudit(true);
    setAuditRows(null);
    const { data, error } = await supabase
      .from("audit_log")
      .select("id, actor_email, action, details, created_at")
      .order("created_at", { ascending: false })
      .limit(200);
    if (error) console.error("Failed to load audit log:", error);
    setAuditRows(data || []);
  }

  async function createVendor(vendor) {
    const { data, error } = await supabase
      .from("vendors")
      .insert({
        name: vendor.name,
        category: vendor.category,
        country: vendor.country,
        contact: vendor.contact,
        org_id: orgId,
      })
      .select()
      .single();

    if (error) {
      console.error("Failed to create vendor:", error);
      return;
    }

    setVendors((vs) => [
      ...vs,
      {
        id: data.id,
        name: data.name,
        category: data.category,
        country: data.country,
        contact: data.contact,
        memberSince: data.member_since,
        documents: [],
      },
    ]);
    logAudit("VENDOR_CREATED", `${data.name} (${countryMeta(data.country).label})`);
  }

  async function updateVendor(id, updates) {
    const { data, error } = await supabase
      .from("vendors")
      .update({
        name: updates.name,
        category: updates.category,
        country: updates.country,
        contact: updates.contact,
      })
      .eq("id", id)
      .select()
      .single();

    if (error) {
      console.error("Failed to update vendor:", error);
      return;
    }

    setVendors((vs) =>
      vs.map((v) =>
        v.id === id
          ? { ...v, name: data.name, category: data.category, country: data.country, contact: data.contact }
          : v
      )
    );
    logAudit("VENDOR_UPDATED", data.name);
  }

  async function saveAml(id, a) {
    const { error } = await supabase
      .from("vendors")
      .update({
        aml_risk: a.amlRisk,
        beneficial_owners: a.beneficialOwners,
        pep_status: a.pepStatus,
        ...(a.sanctionsHits !== undefined ? { sanctions_hits: a.sanctionsHits } : {}),
        pep_declaration: a.pepDeclaration || "none",
        pep_declared_at: a.pepDeclaredAt || null,
        sanctions_status: a.sanctionsStatus,
        aml_screened_at: a.amlScreenedAt,
      })
      .eq("id", id);
    if (error) {
      console.error("Failed to save AML record:", error);
      return;
    }
    setVendors((vs) => vs.map((v) => (v.id === id ? { ...v, ...a } : v)));
    const v = vendors.find((x) => x.id === id);
    logAudit("AML_UPDATED", `${v?.name} — risk ${a.amlRisk}, PEP ${a.pepStatus}, sanctions ${a.sanctionsStatus}`);
  }

  async function addFinding(vendorId, f) {
    const by = session?.user?.email || null;
    const { data, error } = await supabase
      .from("vendor_findings")
      .insert({
        org_id: orgId,
        vendor_id: vendorId,
        title: f.title,
        module: f.module || "",
        owner: f.owner || "",
        due_date: f.dueDate,
        original_due_date: f.dueDate,
        extensions: 0,
        status: "open",
        created_by: by,
      })
      .select("*")
      .single();
    if (error) {
      console.error("Failed to open finding:", error);
      alert("Could not save this finding. Make sure the Findings SQL has been run in Supabase.");
      return;
    }
    setVendors((vs) => vs.map((v) => (v.id === vendorId ? { ...v, findings: [...(v.findings || []), mapFinding(data)] } : v)));
    const v = vendors.find((x) => x.id === vendorId);
    logAudit("FINDING_OPENED", `${v?.name} — ${f.title} (owner ${f.owner || "not assigned"}, due ${f.dueDate})`);
  }

  async function updateFinding(vendorId, f, action) {
    const by = session?.user?.email || null;
    const now = new Date().toISOString();
    const v = vendors.find((x) => x.id === vendorId);
    let patch, auditAction, auditText;
    if (action.type === "start") {
      patch = { status: "in_progress" };
      auditAction = "FINDING_STARTED";
      auditText = `${v?.name} — ${f.title}: work started`;
    } else if (action.type === "extend") {
      const line = `${now.slice(0, 10)}: due date moved ${f.dueDate} to ${action.date}. Reason: ${action.note}${by ? ` (${by.split("@")[0]})` : ""}`;
      patch = { due_date: action.date, extensions: (f.extensions || 0) + 1, extension_log: f.extensionLog ? `${f.extensionLog}\n${line}` : line };
      auditAction = "FINDING_EXTENDED";
      auditText = `${v?.name} — ${f.title}: due ${f.dueDate} to ${action.date} (extension ${(f.extensions || 0) + 1}). Reason: ${action.note}`;
    } else {
      patch = { status: "closed", closure_note: action.note, closed_at: now, closed_by: by };
      auditAction = "FINDING_CLOSED";
      auditText = `${v?.name} — ${f.title}: ${action.note}`;
    }
    const { data, error } = await supabase.from("vendor_findings").update(patch).eq("id", f.id).select("*").single();
    if (error) {
      console.error("Failed to update finding:", error);
      alert("Could not update this finding.");
      return;
    }
    setVendors((vs) => vs.map((x) => (x.id === vendorId ? { ...x, findings: (x.findings || []).map((g) => (g.id === f.id ? mapFinding(data) : g)) } : x)));
    logAudit(auditAction, auditText);
  }

  async function saveCheck(vendorId, moduleKey, c) {
    const now = new Date().toISOString();
    const by = session?.user?.email || null;
    const { error } = await supabase.from("vendor_360_checks").upsert(
      {
        org_id: orgId,
        vendor_id: vendorId,
        module: moduleKey,
        status: c.status,
        reference: c.reference,
        source: c.source,
        valid_until: c.validUntil,
        notes: c.notes,
        verified_by: by,
        verified_at: now,
        updated_at: now,
      },
      { onConflict: "vendor_id,module" }
    );
    if (error) {
      console.error("Failed to save 360 check:", error);
      alert("Could not save this check. Make sure the CompliSure 360 SQL has been run in Supabase.");
      return;
    }
    setVendors((vs) =>
      vs.map((v) =>
        v.id === vendorId
          ? { ...v, checks: { ...(v.checks || {}), [moduleKey]: { status: c.status, reference: c.reference, source: c.source, validUntil: c.validUntil, notes: c.notes, verifiedBy: by, verifiedAt: now } } }
          : v
      )
    );
    const v = vendors.find((x) => x.id === vendorId);
    const m = MODULES.find((x) => x.key === moduleKey);
    logAudit("COMPLISURE360_CHECK", `${v?.name} — ${m?.name}: ${CHECK_STATUS[c.status]?.label}${c.reference ? ` (ref ${c.reference})` : ""}`);
  }

  async function screenVendor(vendor) {
    setScreeningId(vendor.id);
    try {
      const { data: sess } = await supabase.auth.getSession();
      const names = [vendor.name, ...ownerNames(vendor.beneficialOwners)];
      const res = await fetch(SCREEN_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sess?.session?.access_token || ""}`,
          apikey: supabase.supabaseKey || "",
        },
        body: JSON.stringify({ names }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(out.error || `Screening service error (${res.status})`);
      if (!out.complete) {
        const bad = Object.entries(out.lists || {}).filter(([, s]) => !s.ok).map(([k, s]) => `${k}: ${s.error || "unavailable"}`).join("; ");
        throw new Error(`Could not load the sanctions lists (${bad}). Nothing was changed.`);
      }
      setScreenResults((r) => ({ ...r, [vendor.id]: out }));
      const hitCount = out.results.reduce((n, r) => n + r.hits.length, 0);
      const hitKeys = [...new Set(out.results.flatMap((r) => r.hits.map((h) => `${h.list}:${h.id}`)))].sort().join("|");
      const newStatus = decideSanctionsStatus(vendor.sanctionsStatus || "not_screened", hitKeys, vendor.sanctionsHits);
      await saveAml(vendor.id, {
        amlRisk: vendor.amlRisk || "unrated",
        beneficialOwners: vendor.beneficialOwners || "",
        pepStatus: vendor.pepStatus || "not_screened",
        pepDeclaration: vendor.pepDeclaration || "none",
        pepDeclaredAt: vendor.pepDeclaredAt || null,
        sanctionsStatus: newStatus,
        sanctionsHits: hitKeys,
        amlScreenedAt: new Date().toISOString().slice(0, 10),
      });
      logAudit("SANCTIONS_SCREENED", `${vendor.name} — ${names.length} name(s) checked on ${(out.checked || []).join(" + ")} lists, ${hitCount} possible match(es)`);
    } catch (e) {
      alert(`Screening failed: ${e.message}`);
    } finally {
      setScreeningId(null);
    }
  }

  async function reviewDocument(vendorId, docId, status) {
    const reviewedBy = status === "pending" ? null : session?.user?.email || "unknown";
    const reviewedAt = status === "pending" ? null : new Date().toISOString();
    const { error } = await supabase
      .from("documents")
      .update({ review_status: status, reviewed_by: reviewedBy, reviewed_at: reviewedAt })
      .eq("id", docId);
    if (error) {
      console.error("Failed to review document:", error);
      return;
    }
    const v = vendors.find((x) => x.id === vendorId);
    const d = v?.documents.find((x) => x.id === docId);
    setVendors((vs) =>
      vs.map((x) =>
        x.id === vendorId
          ? { ...x, documents: x.documents.map((y) => (y.id === docId ? { ...y, reviewStatus: status, reviewedBy, reviewedAt } : y)) }
          : x
      )
    );
    const action = status === "approved" ? "DOCUMENT_APPROVED" : status === "rejected" ? "DOCUMENT_REJECTED" : "DOCUMENT_REVIEW_REOPENED";
    logAudit(action, `${v?.name} — ${d?.type}`);
  }

  async function addDocument(vendorId, doc) {
    const { data, error } = await supabase
      .from("documents")
      .insert({
        vendor_id: vendorId,
        type: doc.type,
        issue_date: doc.issueDate,
        expiry_date: doc.expiryDate,
        file_url: doc.fileUrl || null,
      })
      .select()
      .single();

    if (error) {
      console.error("Failed to add document:", error);
      return;
    }

    setVendors((vs) =>
      vs.map((v) =>
        v.id === vendorId
          ? {
              ...v,
              documents: [
                ...v.documents,
                { id: data.id, type: data.type, issueDate: data.issue_date, expiryDate: data.expiry_date, fileUrl: data.file_url, reviewStatus: data.review_status || "pending", reviewedBy: null, reviewedAt: null },
              ],
            }
          : v
      )
    );
    const vv = vendors.find((x) => x.id === vendorId);
    logAudit("DOCUMENT_ADDED", `${vv?.name} — ${data.type} (expires ${data.expiry_date})`);
  }

  async function removeDocument(docId) {
    const owner = vendors.find((v) => v.documents.some((d) => d.id === docId));
    const removed = owner?.documents.find((d) => d.id === docId);
    const { error } = await supabase.from("documents").delete().eq("id", docId);
    if (error) {
      console.error("Failed to remove document:", error);
      return;
    }
    setVendors((vs) =>
      vs.map((v) => ({ ...v, documents: v.documents.filter((d) => d.id !== docId) }))
    );
    logAudit("DOCUMENT_REMOVED", `${owner?.name} — ${removed?.type}`);
  }

  async function deleteVendor(id) {
    const gone = vendors.find((v) => v.id === id);
    const { error } = await supabase.from("vendors").delete().eq("id", id);
    if (error) {
      console.error("Failed to delete vendor:", error);
      return;
    }
    setVendors((vs) => vs.filter((v) => v.id !== id));
    setSelectedId(null);
    logAudit("VENDOR_DELETED", gone?.name);
  }

  const selected = vendors.find((v) => v.id === selectedId);

  const filtered = vendors.filter((v) => {
    const matchesQuery = v.name.toLowerCase().includes(query.toLowerCase());
    const matchesFilter = filter === "all" || vendorStatus(v) === filter;
    const matchesCountry = countryFilter === "all" || v.country === countryFilter;
    return matchesQuery && matchesFilter && matchesCountry;
  });

  const counts = useMemo(() => {
    const c = { valid: 0, expiring: 0, expired: 0, incomplete: 0 };
    vendors.forEach((v) => c[vendorStatus(v)]++);
    return c;
  }, [vendors]);

  const urgentDocs = useMemo(() => {
    const list = [];
    vendors.forEach((v) => {
      v.documents.forEach((d) => {
        const days = daysUntil(d.expiryDate);
        if (days <= 30) list.push({ vendorName: v.name, vendorId: v.id, ...d, daysLeft: days, tier: alertTier(days) });
      });
    });
    return list.sort((a, b) => a.daysLeft - b.daysLeft);
  }, [vendors]);

  const [showReminders, setShowReminders] = useState(true);
  const [showAudit, setShowAudit] = useState(false);
  const [screeningId, setScreeningId] = useState(null);
  const [screenResults, setScreenResults] = useState({});
  const [auditRows, setAuditRows] = useState(null);

  const pendingReviewCount = vendors.reduce((n, v) => n + v.documents.filter((d) => (d.reviewStatus || "pending") === "pending").length, 0);
  const amlFlagged = vendors.filter((v) => amlFlags(v).some((f) => f.severe));
  const findingTotals = vendors.reduce(
    (t, v) => {
      const c = findingCounts(v);
      return { open: t.open + c.open, overdue: t.overdue + c.overdue, escalated: t.escalated + c.escalated };
    },
    { open: 0, overdue: 0, escalated: 0 }
  );

  if (session === undefined) {
    return (
      <div className="min-h-screen flex items-center justify-center" style={{ backgroundColor: INK_DARK }}>
        <span style={{ color: GOLD_LIGHT, fontFamily: DATA_FONT, fontSize: 13, letterSpacing: 2 }}>
          CHECKING CREDENTIALS…
        </span>
      </div>
    );
  }

  if (!session) {
    return <LoginScreen onAuthed={() => {}} />;
  }

  if (!loaded || !orgReady) {
    return (
      <div className="min-h-screen flex items-center justify-center" style={{ backgroundColor: INK_DARK }}>
        <span style={{ color: GOLD_LIGHT, fontFamily: DATA_FONT, fontSize: 13, letterSpacing: 2 }}>
          UNLOCKING REGISTRY…
        </span>
      </div>
    );
  }

  return (
    <div className="min-h-screen" style={{ backgroundColor: INK_DARK }}>
      <style>{`
        @media print {
          body { background: #fff !important; }
          .no-print { display: none !important; }
          .print-area, .print-area * {
            background: #fff !important;
            color: #111 !important;
            border-color: #999 !important;
            box-shadow: none !important;
          }
        }
      `}</style>
      <div className="max-w-6xl mx-auto px-5 py-8 print-area">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 mb-1">
          <div className="flex items-center gap-3">
            <ShieldCheck size={26} color={GOLD} />
            <h1 style={{ fontFamily: DISPLAY_FONT, color: PAPER, fontSize: 30 }}>
              CompliSure
            </h1>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => runExport(() => exportReportPdf(vendors))}
              className="no-print flex items-center gap-1 px-3 py-1.5 rounded"
              style={{ border: `1px solid ${GOLD}`, color: GOLD, fontFamily: DATA_FONT, fontSize: 11 }}
            >
              <Download size={13} /> PDF REPORT
            </button>
            <button
              onClick={() => runExport(() => exportExcel(vendors))}
              className="no-print flex items-center gap-1 px-3 py-1.5 rounded"
              style={{ border: `1px solid ${GOLD}`, color: GOLD, fontFamily: DATA_FONT, fontSize: 11 }}
            >
              <FileSpreadsheet size={13} /> EXCEL
            </button>
            <button
              onClick={openAudit}
              className="no-print flex items-center gap-1 px-3 py-1.5 rounded"
              style={{ border: `1px solid ${GOLD}`, color: GOLD, fontFamily: DATA_FONT, fontSize: 11 }}
            >
              <History size={13} /> AUDIT LOG
            </button>
            <button
              onClick={() => supabase.auth.signOut()}
              className="no-print flex items-center gap-1 px-3 py-1.5 rounded"
              style={{ border: "1px solid #2A3B5C", color: "#8A8FA3", fontFamily: DATA_FONT, fontSize: 11 }}
            >
              <LogOut size={13} /> SIGN OUT
            </button>
          </div>
        </div>
        <p style={{ fontFamily: DATA_FONT, fontSize: 12, color: "#8A8FA3", letterSpacing: 0.5 }} className="mb-8">
          A single stamped record of every vendor's standing — issued, renewed, and checked at the border of every contract.
        </p>

        {!selected && (
          <>
            {urgentDocs.length > 0 && showReminders && (
              <div
                className="rounded-lg p-4 mb-6"
                style={{ backgroundColor: "#3A2A16", border: `1px solid ${STAMP_AMBER}` }}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2">
                    <Bell size={16} color={STAMP_AMBER} className="mt-0.5 shrink-0" />
                    <div>
                      <p style={{ fontFamily: DATA_FONT, fontSize: 12, fontWeight: 700, color: STAMP_AMBER, letterSpacing: 0.5 }}>
                        {urgentDocs.length} document{urgentDocs.length === 1 ? "" : "s"} need attention
                      </p>
                      <ul className="mt-2 space-y-1">
                        {urgentDocs.slice(0, 5).map((d) => (
                          <li key={d.id} style={{ fontFamily: DATA_FONT, fontSize: 11, color: "#D8BD84" }}>
                            <span style={{ color: d.tier.color, fontWeight: 700 }}>[{d.tier.label}]</span>{" "}
                            <button onClick={() => setSelectedId(d.vendorId)} className="underline">
                              {d.vendorName}
                            </button>
                            {" — "}{d.type}{" — "}
                            {d.daysLeft < 0 ? `expired ${Math.abs(d.daysLeft)}d ago` : `expires in ${d.daysLeft}d`}
                          </li>
                        ))}
                        {urgentDocs.length > 5 && (
                          <li style={{ fontFamily: DATA_FONT, fontSize: 11, color: "#8A8272" }}>
                            +{urgentDocs.length - 5} more
                          </li>
                        )}
                      </ul>
                    </div>
                  </div>
                  <button
                    onClick={() => setShowReminders(false)}
                    className="no-print"
                    style={{ color: "#D8BD84" }}
                    aria-label="Dismiss"
                  >
                    <X size={15} />
                  </button>
                </div>
              </div>
            )}

            {(pendingReviewCount > 0 || amlFlagged.length > 0 || findingTotals.open > 0) && (
              <div className="flex flex-wrap gap-4 mb-6" style={{ fontFamily: DATA_FONT, fontSize: 11 }}>
                {findingTotals.open > 0 && (
                  <span style={{ color: findingTotals.overdue || findingTotals.escalated ? "#E5604F" : GOLD_LIGHT }}>
                    {findingTotals.open} open finding{findingTotals.open === 1 ? "" : "s"}
                    {findingTotals.overdue > 0 ? ` · ${findingTotals.overdue} overdue` : ""}
                    {findingTotals.escalated > 0 ? ` · ${findingTotals.escalated} to escalate` : ""}
                  </span>
                )}
                {pendingReviewCount > 0 && (
                  <span style={{ color: GOLD_LIGHT }}>
                    {pendingReviewCount} document{pendingReviewCount === 1 ? "" : "s"} awaiting verification
                  </span>
                )}
                {amlFlagged.length > 0 && (
                  <span style={{ color: "#E5604F" }}>
                    ⚑ AML flag: {amlFlagged.map((v) => v.name).join(", ")}
                  </span>
                )}
              </div>
            )}

            {/* Stat bar */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-6">
              {[
                { key: "valid", label: "In Good Standing" },
                { key: "expiring", label: "Renewal Due" },
                { key: "expired", label: "Non-Compliant" },
                { key: "incomplete", label: "No Records" },
              ].map((s) => (
                <button
                  key={s.key}
                  onClick={() => setFilter(filter === s.key ? "all" : s.key)}
                  className="rounded-lg p-4 text-left"
                  style={{
                    backgroundColor: filter === s.key ? STATUS_META[s.key].color : INK,
                    border: `1px solid ${filter === s.key ? STATUS_META[s.key].color : "#2A3B5C"}`,
                  }}
                >
                  <div
                    style={{
                      fontFamily: DATA_FONT,
                      fontSize: 24,
                      fontWeight: 800,
                      color: filter === s.key ? PAPER : STATUS_META[s.key].color,
                    }}
                  >
                    {counts[s.key]}
                  </div>
                  <div
                    style={{
                      fontFamily: DATA_FONT,
                      fontSize: 10,
                      letterSpacing: 0.5,
                      color: filter === s.key ? PAPER : "#8A8FA3",
                    }}
                  >
                    {s.label.toUpperCase()}
                  </div>
                </button>
              ))}
            </div>

            {/* Toolbar */}
            <div className="no-print flex flex-col sm:flex-row gap-3 mb-6">
              <div
                className="flex items-center gap-2 px-3 py-2 rounded-lg flex-1"
                style={{ backgroundColor: INK, border: "1px solid #2A3B5C" }}
              >
                <Search size={15} color="#8A8FA3" />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search vendors..."
                  className="bg-transparent outline-none w-full"
                  style={{ color: PAPER, fontFamily: DATA_FONT, fontSize: 13 }}
                />
              </div>
              <button
                onClick={() => setShowRegister((s) => !s)}
                className="flex items-center justify-center gap-2 px-4 py-2 rounded-lg font-semibold"
                style={{ backgroundColor: GOLD, color: INK_DARK, fontFamily: DATA_FONT, fontSize: 12, letterSpacing: 1 }}
              >
                <Plus size={15} /> REGISTER VENDOR
              </button>
            </div>

            <div className="no-print flex items-center gap-2 mb-6">
              <span style={{ fontFamily: DATA_FONT, fontSize: 11, color: "#8A8FA3", letterSpacing: 0.5 }}>
                MARKET:
              </span>
              <button
                onClick={() => setCountryFilter("all")}
                className="px-3 py-1 rounded-full text-xs"
                style={{
                  border: `1px solid ${countryFilter === "all" ? GOLD : "#2A3B5C"}`,
                  color: countryFilter === "all" ? GOLD : "#8A8FA3",
                  fontFamily: DATA_FONT,
                }}
              >
                ALL
              </button>
              {COUNTRIES.map((c) => (
                <button
                  key={c.code}
                  onClick={() => setCountryFilter(countryFilter === c.code ? "all" : c.code)}
                  className="px-3 py-1 rounded-full text-xs flex items-center gap-1"
                  style={{
                    border: `1px solid ${countryFilter === c.code ? GOLD : "#2A3B5C"}`,
                    color: countryFilter === c.code ? GOLD : "#8A8FA3",
                    fontFamily: DATA_FONT,
                  }}
                >
                  <span>{c.flag}</span> {c.label}
                </button>
              ))}
            </div>

            {showRegister && (
              <VendorForm
                mode="create"
                onCancel={() => setShowRegister(false)}
                onSubmit={(v) => {
                  createVendor(v);
                  setShowRegister(false);
                }}
              />
            )}

            {/* Grid */}
            {filtered.length === 0 ? (
              <div
                className="rounded-lg p-10 text-center"
                style={{ border: "1px dashed #2A3B5C", color: "#8A8FA3" }}
              >
                <Building2 className="mx-auto mb-2" size={20} />
                <p style={{ fontFamily: DATA_FONT, fontSize: 13 }}>No vendors match this view.</p>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {filtered.map((v) => (
                  <VendorCover key={v.id} vendor={v} onOpen={() => setSelectedId(v.id)} />
                ))}
              </div>
            )}
          </>
        )}

        {selected && (
          <PassportDetail
            vendor={selected}
            onBack={() => setSelectedId(null)}
            onAddDocument={addDocument}
            onRemoveDocument={removeDocument}
            onReviewDocument={reviewDocument}
            onSaveAml={saveAml}
            onSaveCheck={saveCheck}
            onAddFinding={addFinding}
            onUpdateFinding={updateFinding}
            onScreen={screenVendor}
            screening={screeningId === selected.id}
            screenResult={screenResults[selected.id]}
            onUpdate={updateVendor}
            onDelete={deleteVendor}
          />
        )}

        {showAudit && (
          <div className="no-print fixed inset-0 z-50 flex items-center justify-center p-4" style={{ backgroundColor: "rgba(0,0,0,0.6)" }}>
            <div className="rounded-xl w-full max-w-3xl max-h-[85vh] flex flex-col" style={{ backgroundColor: PAPER, border: `1px solid ${GOLD}` }}>
              <div className="flex items-center justify-between p-5" style={{ borderBottom: `1px solid ${PAPER_LINE}` }}>
                <h3 style={{ fontFamily: DISPLAY_FONT, fontSize: 20, color: INK_TEXT }}>Audit log</h3>
                <button onClick={() => setShowAudit(false)} aria-label="Close"><X size={18} color={INK_TEXT} /></button>
              </div>
              <div className="overflow-y-auto p-5">
                {auditRows === null ? (
                  <p style={{ fontFamily: DATA_FONT, fontSize: 12, color: "#6B6250" }}>Loading…</p>
                ) : auditRows.length === 0 ? (
                  <p style={{ fontFamily: DATA_FONT, fontSize: 12, color: "#6B6250" }}>No activity recorded yet. Approvals, uploads and edits will appear here.</p>
                ) : (
                  <table className="w-full text-left" style={{ fontFamily: DATA_FONT, fontSize: 11, color: INK_TEXT }}>
                    <thead>
                      <tr style={{ color: "#8A8272" }}>
                        <th className="pb-2 pr-3">When</th><th className="pb-2 pr-3">Who</th><th className="pb-2 pr-3">Action</th><th className="pb-2">Details</th>
                      </tr>
                    </thead>
                    <tbody>
                      {auditRows.map((r) => (
                        <tr key={r.id} style={{ borderTop: `1px solid ${PAPER_LINE}` }}>
                          <td className="py-2 pr-3 whitespace-nowrap">{new Date(r.created_at).toLocaleString()}</td>
                          <td className="py-2 pr-3">{r.actor_email || "—"}</td>
                          <td className="py-2 pr-3 whitespace-nowrap font-bold">{r.action}</td>
                          <td className="py-2">{r.details}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
