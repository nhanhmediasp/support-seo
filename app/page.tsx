"use client";

import { ChangeEvent, ReactNode, useEffect, useMemo, useRef, useState } from "react";
import JSZip from "jszip";
import { localModeAllowed, Project, supabase, supabaseConfigured } from "../lib/supabase";
import ReportBuilder, { SavedSeoReport } from "./report-builder";
import { CommandPalette, Donut, EmptyState, Icon, Ring } from "./ui";
import { analyticsMetrics, comparisonMetrics, gscMetrics, gscKeywordsForPeriod, ImportPlan, monthPeriod, overlappingRows, periodLabel, planImport, rowsInPeriod, validPeriod, vietnamToday } from "../lib/seo-periods";
import { MetricStrip, MonthPicker } from "./period-comparison";

type Row = Record<string, string | number | boolean> & { id: string };
type Field = { key: string; label: string; type?: "text" | "number" | "date" | "select" | "textarea" | "checkbox"; options?: string[]; required?: boolean };
type ModuleKey = "tasks" | "content" | "calendar" | "onpage" | "audits" | "indexing" | "backlinks" | "entities" | "seeding" | "rankings" | "analytics" | "worklogs" | "changes" | "personnel" | "expenses";
type SiteSettings = { name: string; domain: string; owner: string; email: string; timezone: string; reports?: SavedSeoReport[] };
type AppData = Record<ModuleKey, Row[]>;
type ConfirmConfig = { eyebrow: string; title: string; description: string; confirmLabel: string; danger?: boolean; onConfirm: () => void };
type RecordTarget = { module: ModuleKey; id: string };

const today = vietnamToday;
const uid = (prefix: string) => `${prefix}-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
const csvEscape = (value: unknown) => `"${String(value ?? "").replaceAll('"', '""')}"`;
const formatCurrency = (value: unknown) => new Intl.NumberFormat("vi-VN", { style: "currency", currency: "VND", maximumFractionDigits: 0 }).format(Number(value) || 0);
const parseCsvLine = (line?: string | null, delimiter = ",") => {
  if (!line || typeof line !== "string") return [];
  const values: string[] = [];
  let value = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"' && line[index + 1] === '"' && quoted) { value += '"'; index += 1; }
    else if (char === '"') quoted = !quoted;
    else if (char === delimiter && !quoted) { values.push(value.trim()); value = ""; }
    else value += char;
  }
  values.push(value.trim());
  return values;
};
const normalizeCsvHeader = (value: string) => value.replace(/^\uFEFF/, "").trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "d");
const csvNumber = (value: string) => Number(String(value || "").replace(/%/g, "").replace(/,/g, ".").replace(/\s/g, "")) || 0;
const detectDelimiter = (lines: string[]) => {
  const candidates = [",", ";", "\t"];
  return candidates.map(delimiter => ({ delimiter, score: lines.slice(0, 20).reduce((max, line) => Math.max(max, parseCsvLine(line, delimiter).length), 0) })).sort((a, b) => b.score - a.score)[0]?.delimiter || ",";
};
const decodeTabularFile = async (file: File) => {
  const buffer = await file.arrayBuffer();
  let text = new TextDecoder("utf-8").decode(buffer);
  if (text.includes("\u0000")) text = new TextDecoder("utf-16le").decode(buffer);
  return text.replace(/^\uFEFF/, "").split(/\r?\n/).filter(line => line.trim());
};
const csvInteger = (value: string) => {
  const cleaned = String(value || "").replace(/[\s\u00A0]/g, "").replace(/[^\d+-]/g, "");
  return Number(cleaned) || 0;
};
const csvDecimal = (value: string) => {
  let cleaned = String(value || "").replace(/%/g, "").replace(/[\s\u00A0]/g, "").replace(/[^\d.,+-]/g, "");
  const lastComma = cleaned.lastIndexOf(",");
  const lastDot = cleaned.lastIndexOf(".");
  if (lastComma >= 0 && lastDot >= 0) cleaned = lastComma > lastDot ? cleaned.replace(/\./g, "").replace(",", ".") : cleaned.replace(/,/g, "");
  else if (lastComma >= 0) cleaned = cleaned.replace(/,/g, ".");
  return Number(cleaned) || 0;
};
const normalizeImportDate = (value: string, fallback: string) => {
  const raw = String(value || "").trim();
  if (/^\d{8}$/.test(raw)) return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
  const isoMatch = raw.match(/^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})$/);
  if (isoMatch) return `${isoMatch[1]}-${isoMatch[2].padStart(2, "0")}-${isoMatch[3].padStart(2, "0")}`;
  const localDate = raw.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})$/);
  if (localDate) {
    const p1 = Number(localDate[1]);
    const p2 = Number(localDate[2]);
    if (p2 > 12 && p1 <= 12) return `${localDate[3]}-${String(p1).padStart(2, "0")}-${String(p2).padStart(2, "0")}`;
    return `${localDate[3]}-${String(p2).padStart(2, "0")}-${String(p1).padStart(2, "0")}`;
  }
  return fallback;
};
const gscKeywordRows = (rows: Row[]) => rows.filter(row => row.gscSummary !== true);
const gscPerformanceRows = (rows: Row[]) => {
  const summaryRows = rows.filter(row => row.gscSummary === true);
  return summaryRows.length ? summaryRows : gscKeywordRows(rows);
};
const gscStats = (rows: Row[]) => {
  const performance = gscPerformanceRows(rows);
  const clicks = performance.reduce((sum, row) => sum + Number(row.clicks || 0), 0);
  const impressions = performance.reduce((sum, row) => sum + Number(row.impressions || 0), 0);
  const positionWeight = performance.reduce((sum, row) => sum + Number(row.position || 0) * Math.max(1, Number(row.impressions || 0)), 0);
  const totalWeight = performance.reduce((sum, row) => sum + Math.max(1, Number(row.impressions || 0)), 0);
  return { clicks, impressions, ctr: impressions ? clicks / impressions * 100 : 0, position: totalWeight ? positionWeight / totalWeight : 0 };
};
const parseGscFile = async (file: File, importDate: string): Promise<Row[]> => {
  const lines = await decodeTabularFile(file);
  if (!lines.length) return [];
  const delimiter = detectDelimiter(lines);
  const keywordAliases = [
    "Truy vấn phổ biến nhất", "Truy vấn", "Query", "Queries", "Top queries",
    "Search query", "Search queries", "Cụm từ tìm kiếm", "Cụm từ tìm kiếm hàng đầu",
    "Từ khóa", "Từ khoá", "Keyword", "Keywords", "Search term", "Search terms"
  ];
  const clicksAliases = ["Lượt nhấp", "Số lượt nhấp", "Clicks", "Click", "Tổng số lượt nhấp"];
  const impressionsAliases = ["Lượt hiển thị", "Số lượt hiển thị", "Impressions", "Impression", "Tổng số lượt hiển thị"];
  const hasAlias = (headers: string[], aliases: string[]) => aliases.some(alias => headers.some(header => header === normalizeCsvHeader(alias) || header.includes(normalizeCsvHeader(alias))));
  const keywordHeaderIndex = lines.slice(0, 40).findIndex(line => {
    const normalized = parseCsvLine(line, delimiter).map(normalizeCsvHeader);
    return hasAlias(normalized, keywordAliases) && (hasAlias(normalized, clicksAliases) || hasAlias(normalized, ["vi tri", "position", "url", "trang", "page"]));
  });
  const chartHeaderIndex = lines.slice(0, 40).findIndex(line => {
    const normalized = parseCsvLine(line, delimiter).map(normalizeCsvHeader);
    const hasDate = normalized.some(header => ["ngay", "date"].includes(header) || header.includes("ngay") || header.includes("date"));
    return hasDate && hasAlias(normalized, clicksAliases) && !hasAlias(normalized, keywordAliases);
  });
  const headerIndex = keywordHeaderIndex >= 0 ? keywordHeaderIndex : chartHeaderIndex;
  if (headerIndex < 0) return [];
  const headers = parseCsvLine(lines[headerIndex], delimiter);
  const dataLines = lines.slice(headerIndex + 1);
  const headerMap = new Map(headers.map((header, index) => [normalizeCsvHeader(header), index]));
  const findColumn = (...names: string[]) => {
    const normalizedNames = names.map(normalizeCsvHeader);
    const exact = normalizedNames.map(name => headerMap.get(name)).find(index => index !== undefined);
    if (exact !== undefined) return exact;
    const partial = headers.findIndex(header => normalizedNames.some(name => normalizeCsvHeader(header).includes(name)));
    return partial >= 0 ? partial : undefined;
  };
  const clicksIndex = findColumn(...clicksAliases);
  const impressionsIndex = findColumn(...impressionsAliases);
  const ctrIndex = findColumn("CTR", "Tỷ lệ nhấp", "Tỷ lệ nhấp chuột", "Tỷ lệ nhấp trung bình", "Average CTR", "Avg. CTR");
  const positionIndex = findColumn("Vị trí", "Vị trí trung bình", "Position", "Average position", "Avg. position", "Avg position");
  if (keywordHeaderIndex < 0) {
    if (clicksIndex === undefined && impressionsIndex === undefined) return [];
    const dateIndex = findColumn("Ngày", "Date", "Day", "Thời gian");
    if (dateIndex === undefined) return [];
    return dataLines.map(line => {
      const values = parseCsvLine(line, delimiter);
      const date = normalizeImportDate(values[dateIndex], "");
      const clicks = clicksIndex !== undefined ? csvInteger(values[clicksIndex]) : 0;
      const impressions = impressionsIndex !== undefined ? csvInteger(values[impressionsIndex]) : 0;
      const ctr = ctrIndex !== undefined ? csvDecimal(values[ctrIndex]) : (impressions ? Number((clicks / impressions * 100).toFixed(2)) : 0);
      const position = positionIndex !== undefined ? csvDecimal(values[positionIndex]) : 0;
      return normalizeRow("rankings", {
        id: uid("GSC-TOTAL"), keyword: `Tổng hiệu suất GSC ${date}`, page: "", gscSummary: true,
        position, previous: 0, clicks, impressions, ctr, date, source: file.name,
      });
    }).filter(row => row.date);
  }
  const keywordIndex = findColumn(...keywordAliases);
  const pageIndex = findColumn("Trang phổ biến nhất", "Trang", "Page", "Top pages", "Landing page", "Trang đích", "Final URL", "URL");
  const dateIndex = findColumn("Ngày", "Date");
  if (keywordIndex === undefined) return [];
  return dataLines.map(line => {
    const values = parseCsvLine(line, delimiter);
    const keyword = String(values[keywordIndex] || "").trim();
    const clicks = clicksIndex !== undefined ? csvInteger(values[clicksIndex]) : 0;
    const impressions = impressionsIndex !== undefined ? csvInteger(values[impressionsIndex]) : 0;
    const position = positionIndex !== undefined ? csvDecimal(values[positionIndex]) : 0;
    const ctr = ctrIndex !== undefined ? csvDecimal(values[ctrIndex]) : (impressions ? Number((clicks / impressions * 100).toFixed(2)) : 0);
    const rowDate = dateIndex !== undefined ? normalizeImportDate(values[dateIndex], importDate) : importDate;
    return normalizeRow("rankings", {
      id: uid("KW"), keyword, page: pageIndex === undefined ? "" : values[pageIndex] || "",
      position, previous: position, clicks, impressions, ctr, date: rowDate, source: file.name,
    });
  }).filter(row => row.keyword && !["total", "tong", "tổng"].includes(String(row.keyword).trim().toLowerCase()));
};
const parseStored = <T,>(value: string | null, fallback: T): T => { try { return value ? JSON.parse(value) as T : fallback; } catch { return fallback; } };
const normalizeDomain = (value: string) => value.trim().toLowerCase().replace(/\/$/, "");

const defaultSettings: SiteSettings = { name: "Air & Sea Global", domain: "https://airandseaglobal.vn", owner: "SEO Freelancer", email: "", timezone: "Asia/Ho_Chi_Minh" };

const seedData: AppData = {
  tasks: [
    { id: "TASK-001", title: "Audit technical toàn site", group: "Technical", priority: "High", status: "In progress", startDate: "2026-09-08", owner: "SEO Freelancer", estimated: 6, actual: 2, url: "https://airandseaglobal.vn", result: "" },
    { id: "TASK-002", title: "Viết bài visa Singapore", group: "Content", priority: "High", status: "Review", startDate: "2026-09-07", owner: "SEO Freelancer", estimated: 4, actual: 3, url: "", result: "Đã hoàn thiện bản nháp" },
  ],
  content: [
    { id: "CONTENT-001", topic: "Dịch vụ visa Singapore trọn gói", keyword: "visa Singapore", secondary: "xin visa Singapore, hồ sơ visa Singapore", url: "/dich-vu-visa-singapore", publishDate: "2026-09-05", owner: "SEO Freelancer", pillar: "Pillar", status: "Published", notes: "" },
  ],
  calendar: [{ id: "CAL-001", date: "2026-09-10", title: "Kinh nghiệm xin visa Úc tự túc", keyword: "visa Úc tự túc", url: "/blog/visa-uc-tu-tuc", channel: "Website", status: "Review", owner: "SEO Freelancer", approved: "", campaign: "SEO Visa" }],
  onpage: [{ id: "ONPAGE-001", url: "/dich-vu-visa-singapore", https: true, canonical: true, indexable: true, title: true, meta: true, h1: true, headings: true, intent: true, internal: true, external: true, alt: true, schema: true, mobile: true, score: 100, missing: "" }],
  audits: [{ id: "AUDIT-001", url: "/blog/visa-singapore", category: "Canonical", issue: "Canonical chưa trỏ đúng URL", severity: "High", affected: 1, value: 10, impact: 30, resolution: "Cập nhật canonical tự tham chiếu", owner: "SEO Freelancer", due: "2026-09-09", status: "Open", found: "2026-09-07", completed: "", evidence: "" }],
  indexing: [{ id: "INDEX-001", url: "/blog/visa-singapore", type: "Article", created: "2026-09-05", submitted: "2026-09-05", checked: "2026-09-07", status: "Crawled - not indexed", reason: "Chưa đủ tín hiệu chất lượng", action: "Bổ sung internal link", next: "2026-09-10", priority: "High" }],
  backlinks: [{ id: "BL-001", domain: "dulichviet.vn", sourceUrl: "https://dulichviet.vn/visa", targetUrl: "/dich-vu-visa-uc", anchor: "dịch vụ visa Úc", linkType: "Dofollow", topic: "Du lịch", authority: 72, relevance: 22, trust: 18, placement: 14, natural: 14, traffic: 12, stability: 9, score: 89, status: "Live", placed: "2026-09-02", checked: "2026-09-07" }],
  entities: [{ id: "ENTITY-001", name: "Air & Sea Global Google Business", type: "Google Business Profile", platform: "Google", url: "", account: "", nap: "Consistent", website: "https://airandseaglobal.vn", verified: "Verified", indexed: "Indexed", updated: "2026-09-07", notes: "" }],
  seeding: [{ id: "SEED-001", platform: "Facebook Group", postUrl: "", content: "Chia sẻ kinh nghiệm xin visa", account: "", posted: "2026-09-07", targetUrl: "/blog/visa-singapore", status: "Live", removed: false, checked: "2026-09-07" }],
  rankings: [{ id: "KW-001", keyword: "visa Singapore", page: "/dich-vu-visa-singapore", position: 4, previous: 6, clicks: 284, impressions: 4200, ctr: 6.76, date: "2026-09-07" }],
  analytics: [],
  worklogs: [{ id: "LOG-001", date: "2026-09-07", taskId: "TASK-001", group: "Technical", description: "Rà soát URL chưa index", start: "08:30", end: "10:00", hours: 1.5, result: "Đã cập nhật 12 URL", blockers: "", nextStep: "Kiểm tra canonical", document: "", completion: 70 }],
  changes: [{ id: "CHANGE-001", date: "2026-09-07 09:42", action: "Khởi tạo workspace", entity: "Hệ thống SEO", user: "SEO Freelancer", detail: "Tạo dữ liệu ban đầu" }],
  personnel: [{ id: "PERSON-001", name: "SEO Freelancer", role: "SEO Lead", email: "", phone: "", status: "Active", note: "" }],
  expenses: [],
};

const emptyData = (): AppData => ({
  tasks: [], content: [], calendar: [], onpage: [], audits: [], indexing: [],
  backlinks: [], entities: [], seeding: [], rankings: [], analytics: [], worklogs: [], changes: [], personnel: [], expenses: [],
});
const normalizeKeywordLines = (value: unknown) => String(value ?? "").split(/[\n,;]+/).map(item => item.trim()).filter(Boolean).join("\n");
const keywordItems = (value: unknown) => normalizeKeywordLines(value).split("\n").filter(Boolean);
const normalizeContentRow = (row: Row): Row => ({
  id: row.id,
  topic: String(row.topic ?? row.title ?? ""),
  keyword: normalizeKeywordLines(row.keyword),
  secondary: normalizeKeywordLines(row.secondary),
  url: String(row.url ?? ""),
  publishDate: String(row.publishDate ?? row.deadline ?? ""),
  owner: String(row.owner ?? ""),
  pillar: ["Pillar", "Cluster"].includes(String(row.pillar)) ? String(row.pillar) : "",
  status: String(row.status ?? "Idea"),
  notes: String(row.notes ?? ""),
});
const ensureUniqueIds = (source: AppData): AppData => {
  const next = { ...source };
  (Object.keys(next) as ModuleKey[]).forEach(module => {
    const seen = new Set<string>();
    next[module] = next[module].map(row => {
      const currentId = String(row.id || "");
      const id = currentId && !seen.has(currentId) ? currentId : uid(module.toUpperCase());
      seen.add(id);
      let normalizedRow = module === "worklogs" && !row.status ? { ...row, status: Number(row.completion || 0) >= 100 ? "Đã xong" : Number(row.completion || 0) > 0 ? "Đang làm" : "Chưa làm" } : row;
      if (module === "tasks" && !normalizedRow.startDate && normalizedRow.due) normalizedRow = { ...normalizedRow, startDate: normalizedRow.due };
      if (module === "content") normalizedRow = normalizeContentRow(normalizedRow);
      normalizedRow = applySelectDefaults(module, normalizedRow);
      return { ...normalizedRow, id };
    });
  });
  next.worklogs = next.worklogs.map(log => {
    const sourceModule = String(log.sourceModule || (log.taskId ? "tasks" : "")) as ModuleKey;
    const sourceId = String(log.sourceId || log.taskId || "");
    const sourceRow = activitySourceModules.has(sourceModule) ? next[sourceModule].find(row => String(row.id) === sourceId) : undefined;
    const occurredAt = String(log.occurredAt || [log.date, log.time].filter(Boolean).join("T"));
    return {
      ...log,
      ...(occurredAt ? { occurredAt, occurredDisplay: formatOccurredAt(occurredAt) } : {}),
      ...(sourceRow && !log.completedAt ? { completedAt: activityCompletionValue(sourceModule, sourceRow) } : {}),
    };
  });
  return next;
};

const fields: Record<ModuleKey, Field[]> = {
  tasks: [
    { key: "title", label: "Tên công việc", required: true }, { key: "group", label: "Nhóm SEO", type: "select", options: ["Content", "Technical", "On-page", "Off-page", "Entity", "Index", "Report", "General"] },
    { key: "priority", label: "Ưu tiên", type: "select", options: ["Low", "Medium", "High", "Critical"] }, { key: "status", label: "Trạng thái", type: "select", options: ["Backlog", "To do", "In progress", "Waiting", "Review", "Done", "Cancelled"] },
    { key: "startDate", label: "Ngày bắt đầu", type: "date" }, { key: "completedDate", label: "Ngày hoàn thành", type: "date" }, { key: "owner", label: "Người phụ trách" }, { key: "estimated", label: "Giờ dự kiến", type: "number" }, { key: "actual", label: "Giờ thực tế", type: "number" },
    { key: "url", label: "URL liên quan" }, { key: "result", label: "Kết quả/Ghi chú", type: "textarea" },
  ],
  content: [
    { key: "topic", label: "Tiêu đề", required: true }, { key: "keyword", label: "Từ khóa chính", type: "textarea", required: true }, { key: "secondary", label: "Từ khóa phụ", type: "textarea" }, { key: "url", label: "Link tới bài viết" },
    { key: "owner", label: "Người đăng" }, { key: "status", label: "Trạng thái", type: "select", options: ["Idea", "Outline", "In progress", "Review", "Scheduled", "Published", "Updating"] },
    { key: "publishDate", label: "Thời gian đăng", type: "date" }, { key: "pillar", label: "Pillar page", type: "select", options: ["Pillar", "Cluster"] }, { key: "notes", label: "Ghi chú", type: "textarea" },
  ],
  calendar: [{ key: "date", label: "Ngày đăng", type: "date", required: true }, { key: "title", label: "Tên bài", required: true }, { key: "keyword", label: "Keyword" }, { key: "url", label: "URL" }, { key: "channel", label: "Kênh", type: "select", options: ["Website", "Website + Social", "Facebook", "LinkedIn", "Google Business"] }, { key: "status", label: "Trạng thái", type: "select", options: ["Planned", "Review", "Scheduled", "Published"] }, { key: "owner", label: "Người phụ trách" }, { key: "approved", label: "Ngày duyệt", type: "date" }, { key: "campaign", label: "Chiến dịch/Ghi chú" }],
  onpage: [{ key: "url", label: "URL", required: true }, { key: "owner", label: "Người phụ trách" }, { key: "checked", label: "Ngày kiểm tra", type: "date" }, ...["https", "canonical", "indexable", "title", "meta", "h1", "headings", "intent", "internal", "external", "alt", "schema", "mobile"].map(key => ({ key, label: key.toUpperCase(), type: "checkbox" as const })), { key: "missing", label: "Việc còn thiếu", type: "textarea" }],
  audits: [{ key: "url", label: "URL/Khu vực", required: true }, { key: "category", label: "Nhóm lỗi", type: "select", options: ["404", "5xx", "Redirect", "Canonical", "Noindex", "Sitemap", "Duplicate", "Thin content", "Orphan page", "Page speed", "Mobile", "Schema", "Image", "Plugin & Theme", "Mã độc", "Khác"] }, { key: "issue", label: "Mô tả lỗi", required: true }, { key: "severity", label: "Mức độ", type: "select", options: ["Low", "Medium", "High", "Critical"] }, { key: "affected", label: "Số URL ảnh hưởng", type: "number" }, { key: "value", label: "Giá trị URL (1-10)", type: "number" }, { key: "resolution", label: "Cách xử lý", type: "textarea" }, { key: "owner", label: "Người xử lý" }, { key: "due", label: "Deadline", type: "date" }, { key: "status", label: "Trạng thái", type: "select", options: ["Open", "In progress", "Done", "Ignored"] }, { key: "found", label: "Ngày phát hiện", type: "date" }, { key: "completed", label: "Ngày hoàn tất", type: "date" }, { key: "beforeImages", label: "Ảnh trước xử lý", type: "textarea" }, { key: "afterImages", label: "Ảnh sau xử lý", type: "textarea" }, { key: "evidence", label: "Link bằng chứng bổ sung" }],
  indexing: [{ key: "url", label: "URL", required: true }, { key: "owner", label: "Người phụ trách" }, { key: "type", label: "Loại URL", type: "select", options: ["Article", "Landing page", "Entity", "Backlink", "Service"] }, { key: "created", label: "Ngày tạo", type: "date" }, { key: "submitted", label: "Ngày submit", type: "date" }, { key: "checked", label: "Kiểm tra gần nhất", type: "date" }, { key: "status", label: "Trạng thái", type: "select", options: ["Indexed", "Not indexed", "Crawled - not indexed", "Discovered - not indexed", "Error", "Unknown"] }, { key: "reason", label: "Lý do" }, { key: "action", label: "Hành động tiếp theo" }, { key: "next", label: "Ngày kiểm tra lại", type: "date" }, { key: "priority", label: "Ưu tiên", type: "select", options: ["Low", "Medium", "High"] }],
  backlinks: [{ key: "domain", label: "Domain", required: true }, { key: "owner", label: "Người phụ trách" }, { key: "sourceUrl", label: "URL đặt link" }, { key: "targetUrl", label: "URL đích" }, { key: "anchor", label: "Anchor text" }, { key: "linkType", label: "Loại link", type: "select", options: ["Dofollow", "Nofollow", "Sponsored", "UGC"] }, { key: "topic", label: "Chủ đề website" }, { key: "authority", label: "Authority", type: "number" }, { key: "relevance", label: "Liên quan (0-25)", type: "number" }, { key: "trust", label: "Tin cậy (0-20)", type: "number" }, { key: "placement", label: "Vị trí (0-15)", type: "number" }, { key: "natural", label: "Anchor tự nhiên (0-15)", type: "number" }, { key: "traffic", label: "Traffic (0-15)", type: "number" }, { key: "stability", label: "Ổn định (0-10)", type: "number" }, { key: "status", label: "Trạng thái", type: "select", options: ["Prospect", "Contacted", "Accepted", "Live", "Lost", "Pending check", "Risk"] }, { key: "placed", label: "Ngày đặt", type: "date" }, { key: "checked", label: "Ngày kiểm tra", type: "date" }],
  entities: [{ key: "name", label: "Entity name", required: true }, { key: "owner", label: "Người phụ trách" }, { key: "type", label: "Loại", type: "select", options: ["Google Business Profile", "Social profile", "Directory", "Partner", "PR", "Expert profile", "Local citation"] }, { key: "platform", label: "Nền tảng" }, { key: "url", label: "URL" }, { key: "account", label: "Email/Tài khoản" }, { key: "nap", label: "NAP consistency", type: "select", options: ["Consistent", "Needs review", "Incorrect"] }, { key: "website", label: "Website" }, { key: "verified", label: "Xác minh", type: "select", options: ["Draft", "Pending", "Complete", "Verified"] }, { key: "indexed", label: "Index", type: "select", options: ["Indexed", "Not indexed", "Unknown"] }, { key: "updated", label: "Ngày cập nhật", type: "date" }, { key: "notes", label: "Ghi chú", type: "textarea" }],
  seeding: [{ key: "platform", label: "Nền tảng", required: true }, { key: "owner", label: "Người phụ trách" }, { key: "postUrl", label: "Link bài seeding" }, { key: "content", label: "Nội dung seeding", type: "textarea" }, { key: "account", label: "Tài khoản" }, { key: "posted", label: "Ngày đăng", type: "date" }, { key: "targetUrl", label: "Link trỏ về" }, { key: "status", label: "Trạng thái", type: "select", options: ["Draft", "Live", "Pending check", "Removed"] }, { key: "removed", label: "Đã bị xóa", type: "checkbox" }, { key: "checked", label: "Kiểm tra gần nhất", type: "date" }],
  rankings: [{ key: "keyword", label: "Keyword", required: true }, { key: "owner", label: "Người phụ trách" }, { key: "page", label: "Landing page" }, { key: "position", label: "Vị trí hiện tại", type: "number" }, { key: "previous", label: "Vị trí trước", type: "number" }, { key: "clicks", label: "Clicks", type: "number" }, { key: "impressions", label: "Impressions", type: "number" }, { key: "ctr", label: "CTR (%)", type: "number" }, { key: "date", label: "Ngày dữ liệu", type: "date" }],
  analytics: [{ key: "date", label: "Ngày dữ liệu", type: "date", required: true }, { key: "channel", label: "Kênh traffic / Phân loại", type: "select", options: ["Organic Search", "Direct", "Referral", "Organic Social", "AI Assistant", "Paid Search", "Email", "Trang xem nhiều", "Tổng quan", "Other"] }, { key: "page", label: "Tiêu đề trang" }, { key: "views", label: "Lượt xem", type: "number" }, { key: "sessions", label: "Sessions", type: "number" }, { key: "users", label: "Total users", type: "number" }, { key: "newUsers", label: "New users", type: "number" }, { key: "engagedSessions", label: "Engaged sessions", type: "number" }, { key: "engagementRate", label: "Engagement rate (%)", type: "number" }, { key: "conversions", label: "Key events / Conversions", type: "number" }, { key: "revenue", label: "Revenue", type: "number" }, { key: "source", label: "Nguồn dữ liệu" }, { key: "notes", label: "Ghi chú", type: "textarea" }],
  worklogs: [{ key: "occurredAt", label: "Ngày phát sinh", type: "text", required: true }, { key: "completedAt", label: "Thời gian hoàn thành" }, { key: "title", label: "Tiêu đề" }, { key: "owner", label: "Người phụ trách" }, { key: "group", label: "Nhóm công việc", type: "select", options: ["Nghiên cứu từ khóa", "Content", "Technical SEO", "On-page", "Off-page", "Local SEO", "Entity SEO", "Indexing", "Social/Seeding", "Analytics & Reporting", "Khác"] }, { key: "description", label: "Nội dung thực hiện", type: "textarea", required: true }, { key: "result", label: "Kết quả", type: "textarea" }, { key: "status", label: "Trạng thái", type: "select", options: ["Chưa làm", "Đang làm", "Đã xong"] }, { key: "priority", label: "Mức độ", type: "select", options: ["Low", "Medium", "High", "Critical"] }, { key: "imageUrl", label: "Ảnh đính kèm", type: "textarea" }, { key: "document", label: "Link tài liệu" }],
  changes: [{ key: "date", label: "Thời gian" }, { key: "action", label: "Hành động" }, { key: "entity", label: "Đối tượng" }, { key: "user", label: "Người thực hiện" }, { key: "detail", label: "Chi tiết" }],
  personnel: [{ key: "name", label: "Họ tên", required: true }, { key: "role", label: "Vai trò" }, { key: "email", label: "Email" }, { key: "phone", label: "Số điện thoại" }, { key: "status", label: "Trạng thái", type: "select", options: ["Active", "Inactive"] }, { key: "updated", label: "Ngày cập nhật", type: "date" }, { key: "note", label: "Ghi chú", type: "textarea" }],
  expenses: [{ key: "date", label: "Ngày phát sinh", type: "date", required: true }, { key: "category", label: "Loại chi phí", type: "select", options: ["Công cụ SEO", "Nội dung", "Backlink", "Quảng cáo", "Kỹ thuật", "Khác"] }, { key: "description", label: "Nội dung chi phí", required: true }, { key: "amount", label: "Số tiền (VNĐ)", type: "number", required: true }, { key: "status", label: "Trạng thái", type: "select", options: ["Chưa thanh toán", "Đã thanh toán"] }, { key: "vendor", label: "Nhà cung cấp" }, { key: "owner", label: "Người phụ trách" }, { key: "note", label: "Ghi chú", type: "textarea" }],
};

const moduleMeta: Record<ModuleKey, { title: string; eyebrow: string; description: string; columns: string[]; prefix: string }> = {
  tasks: { title: "Công việc", eyebrow: "WORKFLOW MANAGEMENT", description: "Theo dõi công việc từ ngày bắt đầu đến ngày hoàn thành.", columns: ["title", "group", "priority", "startDate", "completedDate", "status", "owner"], prefix: "TASK" },
  content: { title: "Kế hoạch nội dung", eyebrow: "CONTENT OPERATIONS", description: "Quản lý tiêu đề, từ khóa, link bài viết, lịch đăng và trạng thái nội dung.", columns: ["topic", "keyword", "secondary", "url", "publishDate", "owner", "pillar", "status", "notes"], prefix: "CONTENT" },
  calendar: { title: "Lịch đăng bài", eyebrow: "PUBLISHING CALENDAR", description: "Theo dõi lịch xuất bản, duyệt bài và phân phối nội dung.", columns: ["date", "title", "keyword", "channel", "owner", "status"], prefix: "CAL" },
  onpage: { title: "On-page Checklist", eyebrow: "URL QUALITY CONTROL", description: "Chấm điểm từng URL và phát hiện hạng mục còn thiếu.", columns: ["url", "owner", "checked", "title", "meta", "h1", "internal", "alt", "schema", "score"], prefix: "ONPAGE" },
  audits: { title: "Technical SEO Audit", eyebrow: "TECHNICAL SEO", description: "Theo dõi lỗi, mức ảnh hưởng, ảnh trước/sau và tiến độ khắc phục.", columns: ["url", "owner", "category", "issue", "severity", "beforeImages", "afterImages", "due", "status"], prefix: "AUDIT" },
  indexing: { title: "Index Tracking", eyebrow: "INDEXATION", description: "Quản lý submit, trạng thái index và lịch kiểm tra 3/7/14 ngày.", columns: ["url", "owner", "type", "submitted", "status", "reason", "next", "priority"], prefix: "INDEX" },
  backlinks: { title: "Backlinks", eyebrow: "OFF-PAGE SEO", description: "Quản lý nguồn link, anchor, chất lượng và trạng thái.", columns: ["domain", "owner", "targetUrl", "anchor", "linkType", "authority", "score", "status"], prefix: "BL" },
  entities: { title: "Entity SEO", eyebrow: "BRAND ENTITY", description: "Theo dõi hồ sơ thương hiệu, NAP, xác minh và index.", columns: ["name", "owner", "type", "platform", "nap", "verified", "indexed", "updated"], prefix: "ENTITY" },
  seeding: { title: "Seeding", eyebrow: "DISTRIBUTION", description: "Theo dõi bài seeding, tài khoản, link đích và tình trạng tồn tại.", columns: ["platform", "owner", "postUrl", "targetUrl", "posted", "status", "removed", "checked"], prefix: "SEED" },
  rankings: { title: "Keyword Rankings", eyebrow: "SEARCH PERFORMANCE", description: "Quản lý vị trí, clicks, impressions và CTR.", columns: ["keyword", "owner", "page", "position", "previous", "clicks", "impressions", "ctr", "date"], prefix: "KW" },
  analytics: { title: "Google Analytics", eyebrow: "WEBSITE TRAFFIC", description: "Nhập thủ công hoặc tải file CSV GA4 để tự động trích xuất kênh traffic, tổng quan và danh sách trang xem nhiều nhất.", columns: ["date", "channel", "page", "views", "sessions", "users", "newUsers", "conversions"], prefix: "GA" },
  worklogs: { title: "Nhật ký làm việc", eyebrow: "DAILY EXECUTION", description: "Tự động ghi nhận công việc từ các mục SEO và liên kết về bản ghi gốc.", columns: ["occurredDisplay", "completedAt", "title", "description", "status", "priority", "sourceLabel", "owner"], prefix: "LOG" },
  changes: { title: "Change Log", eyebrow: "AUDIT TRAIL", description: "Lịch sử các thay đổi quan trọng trong hệ thống.", columns: ["date", "action", "entity", "user", "detail"], prefix: "CHANGE" },
  personnel: { title: "Nhân sự", eyebrow: "TEAM MANAGEMENT", description: "Quản lý người phụ trách để chọn nhanh khi tạo task và nội dung.", columns: ["name", "role", "email", "phone", "status", "updated", "note"], prefix: "PERSON" },
  expenses: { title: "Chi phí phát sinh", eyebrow: "EXPENSE TRACKING", description: "Theo dõi các khoản chi phí phát sinh trong quá trình triển khai SEO.", columns: ["date", "category", "description", "amount", "status", "vendor", "owner"], prefix: "EXPENSE" },
};

const moduleDateKeys: Record<ModuleKey, string[]> = {
  tasks: ["completedDate", "startDate"],
  content: ["publishDate"],
  calendar: ["date", "approved"],
  onpage: ["checked"],
  audits: ["completed", "found", "due"],
  indexing: ["checked", "submitted", "created", "next"],
  backlinks: ["checked", "placed"],
  entities: ["updated"],
  seeding: ["checked", "posted"],
  rankings: ["date"],
  analytics: ["date"],
  worklogs: ["date"],
  changes: ["date"],
  personnel: ["updated"],
  expenses: ["date"],
};

function applySelectDefaults(module: ModuleKey, row: Row): Row {
  const defaults = Object.fromEntries(fields[module]
    .filter(field => field.type === "select" && (row[field.key] == null || row[field.key] === "") && field.options?.[0])
    .map(field => [field.key, field.options![0]]));
  return { ...row, ...defaults };
}

const imageAttachmentFields = new Set(["imageUrl", "beforeImages", "afterImages"]);
const imageLinks = (value: unknown) => String(value || "").split(/\r?\n/).map(link => link.trim()).filter(link => link.startsWith("http"));

const normalizeFilterDate = (value: unknown) => {
  const raw = String(value || "").trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  const vietnameseDate = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  return vietnameseDate ? `${vietnameseDate[3]}-${vietnameseDate[2].padStart(2, "0")}-${vietnameseDate[1].padStart(2, "0")}` : "";
};

const navGroups: { label: string; items: [string, string][] }[] = [
  { label: "Tổng quan", items: [["dashboard", "Dashboard"]] },
  { label: "Điều hành", items: [["tasks", "Công việc"], ["content", "Nội dung"], ["calendar", "Lịch đăng bài"], ["worklogs", "Nhật ký làm việc"], ["personnel", "Nhân sự"], ["expenses", "Chi phí phát sinh"]] },
  { label: "SEO On-site", items: [["onpage", "On-page Checklist"], ["audits", "Technical Audit"], ["indexing", "Index Tracking"]] },
  { label: "SEO Off-site", items: [["backlinks", "Backlinks"], ["entities", "Entity SEO"], ["seeding", "Seeding"]] },
  { label: "Dữ liệu & báo cáo", items: [["rankings", "Keyword Rankings"], ["analytics", "Google Analytics"], ["reports", "Báo cáo SEO"], ["changes", "Change Log"]] },
];
const routeNames: Record<string, string> = Object.fromEntries(navGroups.flatMap(group => group.items));
const pagePaths: Record<string, string> = { dashboard: "/", settings: "/settings", ...Object.fromEntries(Object.keys(routeNames).filter(key => key !== "dashboard").map(key => [key, `/${key}`])) };
const pathToPage = (path: string) => { const key = Object.keys(pagePaths).find(item => pagePaths[item] === path); return key || "dashboard"; };

function normalizeRow(module: ModuleKey, draft: Row): Row {
  const row = { ...draft };
  if (module === "worklogs") {
    const occurredAt = String(row.occurredAt || "").trim();
    if (occurredAt) {
      row.date = occurredAt.slice(0, 10);
      row.time = occurredAt.slice(11, 16);
      row.occurredDisplay = formatOccurredAt(occurredAt);
    } else if (row.date) {
      row.occurredAt = [row.date, row.time].filter(Boolean).join("T");
      row.occurredDisplay = formatOccurredAt(String(row.occurredAt));
    }
  }
  if (module === "content") {
    return normalizeContentRow(row);
  }
  if (module === "onpage") {
    const keys = ["https", "canonical", "indexable", "title", "meta", "h1", "headings", "intent", "internal", "external", "alt", "schema", "mobile"];
    row.score = Math.round(keys.filter(key => Boolean(row[key])).length / keys.length * 100);
    row.missing = keys.filter(key => !row[key]).join(", ");
  }
  if (module === "audits") {
    const weight: Record<string, number> = { Low: 1, Medium: 2, High: 3, Critical: 4 };
    row.impact = (weight[String(row.severity)] || 2) * Number(row.affected || 1) * Number(row.value || 1);
  }
  if (module === "backlinks") row.score = ["relevance", "trust", "placement", "natural", "traffic", "stability"].reduce((sum, key) => sum + Number(row[key] || 0), 0);
  return row;
}

const activitySourceModules = new Set<ModuleKey>(["tasks", "content", "calendar", "onpage", "audits", "indexing", "backlinks", "entities", "seeding"]);
const sourceGroup: Partial<Record<ModuleKey, string>> = {
  tasks: "Khác", content: "Content", calendar: "Content", onpage: "On-page", audits: "Technical SEO",
  indexing: "Indexing", backlinks: "Off-page", entities: "Entity SEO", seeding: "Social/Seeding",
};
const firstText = (row: Row, keys: string[]) => keys.map(key => String(row[key] || "").trim()).find(Boolean) || "";
const activityTitle = (module: ModuleKey, row: Row) => {
  const value = firstText(row, ["title", "issue", "topic", "url", "domain", "name", "platform"]);
  return value || row.id;
};
const activityDescription = (module: ModuleKey, row: Row) => {
  const keysByModule: Partial<Record<ModuleKey, string[]>> = {
    tasks: ["result", "url"], content: ["notes", "keyword", "url"], calendar: ["campaign", "keyword", "url"],
    onpage: ["missing", "url"], audits: ["issue", "resolution", "url"], indexing: ["reason", "action", "url"],
    backlinks: ["anchor", "targetUrl", "sourceUrl"], entities: ["notes", "platform", "url"], seeding: ["content", "targetUrl", "postUrl"],
  };
  return (keysByModule[module] || []).map(key => String(row[key] || "").trim()).filter(Boolean).filter((value, index, values) => values.indexOf(value) === index).join(" · ") || moduleMeta[module].description;
};
const activityPriority = (module: ModuleKey, row: Row) => {
  if (row.priority || row.severity) return String(row.priority || row.severity);
  if (module === "onpage") return Number(row.score || 0) < 60 ? "High" : Number(row.score || 0) < 100 ? "Medium" : "Low";
  return "Medium";
};
const activityStatus = (module: ModuleKey, row: Row) => {
  if (row.status) return String(row.status);
  if (module === "onpage") return Number(row.score || 0) === 100 ? "Đã xong" : "Đang làm";
  return "Chưa làm";
};
const activityIsComplete = (module: ModuleKey, row: Row) => {
  const status = String(row.status || "").trim().toLowerCase();
  if (module === "tasks" || module === "audits") return status === "done";
  if (module === "content" || module === "calendar" || module === "seeding") return status === "published" || status === "live";
  if (module === "indexing") return status === "indexed";
  if (module === "backlinks") return status === "live";
  if (module === "entities") return status === "verified" || status === "complete";
  if (module === "onpage") return Number(row.score || 0) === 100;
  return false;
};
const activityCompletionValue = (module: ModuleKey, row: Row) => {
  if (!activityIsComplete(module, row)) return "";
  const completionKeys: Partial<Record<ModuleKey, string[]>> = {
    tasks: ["completedDate"], content: ["publishDate"], calendar: ["approved", "date"], onpage: ["checked"],
    audits: ["completed"], indexing: ["checked"], backlinks: ["placed"], entities: ["updated"], seeding: ["posted"],
  };
  return firstText(row, completionKeys[module] || []);
};
const formatDateTime = (value: unknown) => {
  if (!value) return "—";
  const date = new Date(String(value));
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return date.toLocaleDateString("vi-VN");
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString("vi-VN", { dateStyle: "short", timeStyle: "short" });
};
const formatOccurredAt = (value: string) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${date.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", hour12: false })}\n${date.toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit", year: "numeric" })}`;
};
const createActivityLog = (module: ModuleKey, row: Row, owner: string, previous?: Row): Row => {
  const created = new Date();
  const completedAt = activityIsComplete(module, row) ? String(previous?.completedAt || created.toISOString()) : "";
  return {
    id: uid("LOG"), date: today(), time: created.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" }), occurredAt: created.toISOString(), occurredDisplay: formatOccurredAt(created.toISOString()),
    title: activityTitle(module, row), description: activityDescription(module, row), status: activityStatus(module, row),
    priority: activityPriority(module, row), owner: row.owner || owner, group: sourceGroup[module] || "Khác", result: row.result || "",
    sourceModule: module, sourceId: row.id, sourceLabel: moduleMeta[module].title, automatic: true, createdAt: created.toISOString(),
    completedAt,
  };
};

function downloadFile(name: string, content: string, type: string) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([content], { type }));
  link.download = name;
  link.click();
  URL.revokeObjectURL(link.href);
}

export default function Home() {
  const [active, setActive] = useState("dashboard");
  const [performanceMonth, setPerformanceMonth] = useState(today().slice(0, 7));
  const [data, setData] = useState<AppData>(seedData);
  const [settings, setSettings] = useState<SiteSettings>(defaultSettings);
  const [projects, setProjects] = useState<Project[]>([{ id: "project-air-sea", name: "Air & Sea Global", domain: "https://airandseaglobal.vn", timezone: "Asia/Ho_Chi_Minh" }]);
  const [activeProjectId, setActiveProjectId] = useState("project-air-sea");
  const [projectLoaded, setProjectLoaded] = useState(false);
  const [loadedProjectId, setLoadedProjectId] = useState("");
  const [cloudReady, setCloudReady] = useState(false);
  const [accountEmail, setAccountEmail] = useState("");
  const [authChecked, setAuthChecked] = useState(false);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [projectModalOpen, setProjectModalOpen] = useState(false);
  const [ready, setReady] = useState(false);
  const [toast, setToast] = useState("");
  const [confirmDialog, setConfirmDialog] = useState<ConfirmConfig | null>(null);
  const [recordTarget, setRecordTarget] = useState<RecordTarget | null>(null);
  const [startupError, setStartupError] = useState("");
  const suppressCloudWriteRef = useRef(false);
  const dataRef = useRef(data);
  const settingsRef = useRef(settings);

  useEffect(() => {
    try {
      const savedProjects = localStorage.getItem("air-sea-projects-v1");
      const savedActive = localStorage.getItem("air-sea-active-project-v1");
      const storedProjects = parseStored<Project[]>(savedProjects, []);
      const projectList = storedProjects.length ? storedProjects : [{ id: "project-air-sea", name: "Air & Sea Global", domain: "https://airandseaglobal.vn", timezone: "Asia/Ho_Chi_Minh" }];
      setProjects(projectList);
      setActiveProjectId(savedActive || projectList[0].id);
      if (!localStorage.getItem(`air-sea-seo-data-${savedActive || projectList[0].id}`)) {
        const legacyData = localStorage.getItem("air-sea-seo-data-v2");
        const legacySettings = localStorage.getItem("air-sea-seo-settings-v2");
        if (legacyData) localStorage.setItem(`air-sea-seo-data-${savedActive || projectList[0].id}`, legacyData);
        if (legacySettings) localStorage.setItem(`air-sea-seo-settings-${savedActive || projectList[0].id}`, legacySettings);
      }
    } catch { /* keep valid defaults */ }
    setReady(true);
  }, []);
  useEffect(() => { dataRef.current = data; }, [data]);
  useEffect(() => { settingsRef.current = settings; }, [settings]);
  useEffect(() => {
    const syncPage = () => setActive(pathToPage(window.location.pathname));
    syncPage();
    window.addEventListener("popstate", syncPage);
    return () => window.removeEventListener("popstate", syncPage);
  }, []);
  useEffect(() => {
    if (!ready || !activeProjectId) return;
    let cancelled = false;
    setProjectLoaded(false);
    setLoadedProjectId("");
    const saved = localStorage.getItem(`air-sea-seo-data-${activeProjectId}`);
    const savedSettings = localStorage.getItem(`air-sea-seo-settings-${activeProjectId}`);
    const project = projects.find(item => item.id === activeProjectId);
    const isStarterDemo = activeProjectId === "project-air-sea";
    const savedData = parseStored<Partial<AppData> | null>(saved, null);
    const containsOnlyLeakedDemoData = !isStarterDemo && savedData && JSON.stringify(savedData) === JSON.stringify(seedData);
    const localData = ensureUniqueIds(savedData && !containsOnlyLeakedDemoData ? { ...emptyData(), ...savedData } : isStarterDemo ? seedData : emptyData());
    const localSettings = savedSettings ? { ...defaultSettings, ...parseStored<Partial<SiteSettings>>(savedSettings, {}) } : { ...defaultSettings, name: project?.name || defaultSettings.name, domain: project?.domain || defaultSettings.domain, timezone: project?.timezone || defaultSettings.timezone };
    const finishLoading = (nextData: AppData, nextSettings: SiteSettings) => {
      if (cancelled) return;
      setData(nextData);
      setSettings(nextSettings);
      try { localStorage.setItem("air-sea-active-project-v1", activeProjectId); } catch { /* Project remains available in memory. */ }
      setLoadedProjectId(activeProjectId);
      setProjectLoaded(true);
    };
    if (cloudReady && supabase) {
      const client = supabase;
      client.from("site_workspaces").select("data,settings").eq("site_id", activeProjectId).maybeSingle().then(({ data: workspace, error }) => {
        if (error) { setStartupError(`Không tải được dữ liệu cloud: ${error.message}`); return; }
        finishLoading(ensureUniqueIds(workspace?.data ? { ...emptyData(), ...workspace.data } : localData), workspace?.settings ? { ...defaultSettings, ...workspace.settings } : localSettings);
      });
    } else finishLoading(localData, localSettings);
    return () => { cancelled = true; };
  }, [activeProjectId, ready, cloudReady, projects]);
  useEffect(() => { if (ready) try { localStorage.setItem("air-sea-projects-v1", JSON.stringify(projects)); } catch { setToast("Không đủ bộ nhớ trình duyệt để lưu danh sách project"); } }, [projects, ready]);
  useEffect(() => { if (ready && projectLoaded && loadedProjectId === activeProjectId) try { localStorage.setItem(`air-sea-seo-data-${activeProjectId}`, JSON.stringify(data)); } catch { setToast("Dữ liệu lớn: trình duyệt không lưu được bản cache local"); } }, [data, ready, projectLoaded, loadedProjectId, activeProjectId]);
  useEffect(() => { if (ready && projectLoaded && loadedProjectId === activeProjectId) try { localStorage.setItem(`air-sea-seo-settings-${activeProjectId}`, JSON.stringify(settings)); } catch { setToast("Không lưu được cài đặt trên trình duyệt"); } }, [settings, ready, projectLoaded, loadedProjectId, activeProjectId]);
  useEffect(() => {
    if (!cloudReady || !supabase || !activeProjectId || !projectLoaded || loadedProjectId !== activeProjectId) return;
    if (suppressCloudWriteRef.current) { suppressCloudWriteRef.current = false; return; }
    const client = supabase;
    const timer = setTimeout(() => {
      client.from("site_workspaces").upsert({ site_id: activeProjectId, data, settings, updated_at: new Date().toISOString() }).then(({ error }) => { if (error) setToast(`Đồng bộ cloud thất bại: ${error.message}`); });
    }, 500);
    return () => clearTimeout(timer);
  }, [data, settings, activeProjectId, cloudReady, projectLoaded, loadedProjectId]);
  useEffect(() => {
    if (!cloudReady || !supabase || !activeProjectId || loadedProjectId !== activeProjectId) return;
    const client = supabase;
    const channel = client.channel(`workspace-${activeProjectId}`).on("postgres_changes", { event: "*", schema: "public", table: "site_workspaces", filter: `site_id=eq.${activeProjectId}` }, payload => {
      const workspace = payload.new as { data?: Partial<AppData>; settings?: Partial<SiteSettings> };
      if (!workspace?.data && !workspace?.settings) return;
      const nextData = workspace.data ? ensureUniqueIds({ ...emptyData(), ...workspace.data }) : dataRef.current;
      const nextSettings = workspace.settings ? { ...defaultSettings, ...workspace.settings } : settingsRef.current;
      if (JSON.stringify(nextData) === JSON.stringify(dataRef.current) && JSON.stringify(nextSettings) === JSON.stringify(settingsRef.current)) return;
      suppressCloudWriteRef.current = true;
      setData(nextData);
      setSettings(nextSettings);
      setToast("Đã nhận cập nhật mới từ cloud");
    }).subscribe();
    return () => { void client.removeChannel(channel); };
  }, [activeProjectId, cloudReady, loadedProjectId]);
  useEffect(() => {
    if (!supabaseConfigured || !supabase) {
      if (localModeAllowed) setAuthChecked(true);
      else window.location.replace("/auth?setup=required");
      return;
    }
    const client = supabase;
    let cancelled = false;
    const { data: authListener } = client.auth.onAuthStateChange((event, session) => {
      if (event === "SIGNED_OUT" || (!session && event !== "INITIAL_SESSION")) {
        setAuthChecked(false);
        window.location.replace("/auth");
        return;
      }
      if (session) setAccountEmail(session.user.email || "");
    });
    client.auth.getSession().then(async ({ data: sessionData, error: sessionError }) => {
      if (cancelled) return;
      if (sessionError || !sessionData.session) { window.location.replace("/auth"); return; }
      const user = sessionData.session.user;
      setAccountEmail(user.email || "");
      setStartupError("");
      const { data: cloudProjects, error: projectsError } = await client.from("sites").select("id,name,domain,timezone,created_at").order("created_at", { ascending: true });
      if (cancelled) return;
      if (projectsError) { setStartupError(`Không đọc được danh sách project: ${projectsError.message}`); setAuthChecked(true); return; }
      let availableProjects = cloudProjects || [];
      if (!availableProjects.length) {
        const storedProjects = parseStored<Project[]>(localStorage.getItem("air-sea-projects-v1"), []);
        const localProjects = storedProjects.length ? storedProjects : [{ id: "project-air-sea", name: defaultSettings.name, domain: defaultSettings.domain, timezone: defaultSettings.timezone }];
        for (const localProject of localProjects) {
          const { data: createdProjectData, error: createProjectError } = await client.rpc("create_site_project", { p_name: localProject.name, p_domain: normalizeDomain(localProject.domain), p_timezone: localProject.timezone || defaultSettings.timezone });
          const createdProject = createdProjectData as (Project & { created_at: string }) | null;
          if (createProjectError) {
            setStartupError(`Không tạo được project cloud: ${createProjectError.message}`);
            setAuthChecked(true);
            return;
          }
          if (!createdProject) {
            setStartupError("Không tạo được project cloud: Supabase không trả về dữ liệu project vừa tạo.");
            setAuthChecked(true);
            return;
          }
          availableProjects.push(createdProject);
          const rawData = localStorage.getItem(`air-sea-seo-data-${localProject.id}`);
          const rawSettings = localStorage.getItem(`air-sea-seo-settings-${localProject.id}`);
          const storedData = parseStored<Partial<AppData>>(rawData, {});
          const migratedData = ensureUniqueIds({ ...emptyData(), ...storedData });
          const migratedSettings = { ...defaultSettings, name: createdProject.name, domain: createdProject.domain, timezone: createdProject.timezone, ...parseStored<Partial<SiteSettings>>(rawSettings, {}) };
          const { error: migrationError } = await client.from("site_workspaces").upsert({ site_id: createdProject.id, data: migratedData, settings: migratedSettings, updated_at: new Date().toISOString() });
          if (migrationError) {
            await client.from("sites").delete().eq("id", createdProject.id);
            setStartupError(`Không chuyển được dữ liệu local lên cloud: ${migrationError.message}`);
            setAuthChecked(true);
            return;
          }
        }
      }
      if (!availableProjects.length) { setStartupError("Không tạo được project cloud. Hãy chạy đầy đủ schema.sql và multi-project.sql trong Supabase."); setAuthChecked(true); return; }
      setProjects(availableProjects);
      const savedDomain = parseStored<Project[]>(localStorage.getItem("air-sea-projects-v1"), []).find(project => project.id === localStorage.getItem("air-sea-active-project-v1"))?.domain;
      const selectedId = availableProjects.find(project => savedDomain && normalizeDomain(project.domain) === normalizeDomain(savedDomain))?.id || availableProjects[0].id;
      setActiveProjectId(selectedId);
      setProjectLoaded(false);
      setLoadedProjectId("");
      setCloudReady(true);
      setAuthChecked(true);
    }).catch(() => { if (!cancelled) window.location.replace("/auth?error=session"); });
    return () => { cancelled = true; authListener.subscription.unsubscribe(); };
  }, []);
  useEffect(() => { if (!toast) return; const timer = setTimeout(() => setToast(""), 2600); return () => clearTimeout(timer); }, [toast]);

  const addChange = (action: string, entity: string, detail = "") => setData(current => ({ ...current, changes: [{ id: uid("CHANGE"), date: new Date().toLocaleString("vi-VN"), action, entity, user: settings.owner, detail }, ...current.changes].slice(0, 500) }));
  const saveRows = (module: ModuleKey, rows: Row[]) => setData(current => ({ ...current, [module]: rows }));
  const syncActivityLog = (module: ModuleKey, row: Row, existed: boolean) => {
    if (!activitySourceModules.has(module)) return;
    setData(current => {
      const logIndex = current.worklogs.findIndex(log => log.sourceModule === module && log.sourceId === row.id);
      if (existed && logIndex < 0) return current;
      const snapshot = createActivityLog(module, row, settings.owner, logIndex >= 0 ? current.worklogs[logIndex] : undefined);
      if (logIndex < 0) return { ...current, worklogs: [snapshot, ...current.worklogs] };
      const previous = current.worklogs[logIndex];
      const updated = { ...previous, ...snapshot, id: previous.id, date: previous.date, time: previous.time, createdAt: previous.createdAt };
      return { ...current, worklogs: current.worklogs.map((log, index) => index === logIndex ? updated : log) };
    });
  };
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  useEffect(() => { try { setSidebarCollapsed(localStorage.getItem("sidebar-collapsed") === "1"); } catch {} }, []);
  const toggleSidebar = () => setSidebarCollapsed(value => { try { localStorage.setItem("sidebar-collapsed", value ? "0" : "1"); } catch {} return !value; });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); setPaletteOpen(value => !value); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => { document.title = `${active === "dashboard" ? "Dashboard" : active === "settings" ? "Cài đặt" : routeNames[active] || "SEO"} · Air & Sea SEO`; }, [active]);
  const navigate = (page: string) => {
    setPaletteOpen(false);
    setMobileNavOpen(false);
    const nextPath = pagePaths[page] || "/";
    if (window.location.pathname !== nextPath) window.history.pushState({}, "", nextPath);
    setActive(page);
  };
  const openSourceRecord = (module: ModuleKey, id: string) => {
    if (!activitySourceModules.has(module) || !data[module].some(row => row.id === id)) { setToast("Bản ghi gốc không còn tồn tại"); return; }
    setRecordTarget({ module, id });
    navigate(module);
  };
  const switchProject = (id: string) => { setActiveProjectId(id); setProjectLoaded(false); navigate("dashboard"); };
  const createProject = async (name: string, domain: string) => {
    if (!name.trim() || !domain.trim()) return;
    let project: Project = { id: uid("PROJECT").toLowerCase(), name: name.trim(), domain: normalizeDomain(domain), timezone: "Asia/Ho_Chi_Minh" };
    if (supabaseConfigured && supabase) {
      const { data: userData, error: userError } = await supabase.auth.getUser();
      if (userError || !userData.user) { setToast("Phiên đăng nhập đã hết hạn"); return; }
      const { data: insertedData, error: insertError } = await supabase.rpc("create_site_project", { p_name: project.name, p_domain: project.domain, p_timezone: project.timezone });
      const inserted = insertedData as Project | null;
      if (insertError || !inserted) { setToast(`Không tạo được project cloud: ${insertError?.message || "Lỗi không xác định"}`); return; }
      project = inserted;
    }
    setProjects(current => [...current, project]); setActiveProjectId(project.id); setProjectLoaded(false); setProjectMenuOpen(false); setProjectModalOpen(false); navigate("dashboard"); setToast(`Đã tạo project ${project.name}`);
  };
  const logout = async () => { if (supabaseConfigured && supabase) await supabase.auth.signOut({ scope: "local" }); window.location.href = "/auth"; };
  const activeProject = projects.find(project => project.id === activeProjectId) || projects[0];
  const runAutomation = () => {
    const existing = new Set(data.tasks.map(row => String(row.title)));
    const generated: Row[] = [];
    data.audits.filter(row => row.status !== "Done" && ["High", "Critical"].includes(String(row.severity))).forEach(row => {
      const title = `Xử lý audit: ${row.issue}`;
      if (!existing.has(title)) generated.push({ id: uid("TASK"), title, group: "Technical", priority: row.severity, status: "To do", startDate: today(), owner: row.owner || settings.owner, estimated: 2, actual: 0, url: row.url, result: "Tự tạo từ Technical Audit" });
    });
    data.indexing.filter(row => row.status !== "Indexed" && String(row.next) <= today()).forEach(row => {
      const title = `Kiểm tra index: ${row.url}`;
      if (!existing.has(title)) generated.push({ id: uid("TASK"), title, group: "Index", priority: row.priority || "High", status: "To do", startDate: today(), owner: settings.owner, estimated: 1, actual: 0, url: row.url, result: "Tự tạo từ Index Tracking" });
    });
    if (generated.length) { setData(current => ({ ...current, tasks: [...generated, ...current.tasks] })); addChange("Chạy tự động hóa", "Tasks", `Tạo ${generated.length} công việc`); }
    setToast(generated.length ? `Đã tạo ${generated.length} công việc cần xử lý` : "Không có cảnh báo mới");
  };
  const toastTone = /thất bại|không thể|không đủ|không lưu|lỗi|hết hạn|chưa được/i.test(toast) ? "error" : /cảnh báo|không có/i.test(toast) ? "info" : "success";

  if (!ready || !authChecked) return <div className="loading"><div className="loading-card"><span className="loading-mark">A+</span><b>Đang xác thực tài khoản…</b><small>SEO Control Center</small></div></div>;
  if (startupError) return <div className="loading"><div className="loading-card startup-error"><span className="loading-mark">!</span><b>Không thể mở dữ liệu cloud</b><small>{startupError}</small><div><button className="secondary" onClick={() => window.location.reload()}>Thử lại</button><button className="danger-button" onClick={logout}>Đăng xuất</button></div></div></div>;
  if (!projectLoaded || loadedProjectId !== activeProjectId) return <div className="loading"><div className="loading-card"><span className="loading-mark">A+</span><b>Đang tải dữ liệu dự án…</b><small>Đang mở đúng workspace của website</small></div></div>;
  const moduleKey = active as ModuleKey;
  const paletteItems = [...navGroups.flatMap(group => group.items.map(([key, label]) => ({ key, label, group: group.label }))), { key: "settings", label: "Cài đặt & dữ liệu", group: "Hệ thống" }];
  return <div className={`app-shell${sidebarCollapsed ? " collapsed" : ""}${mobileNavOpen ? " nav-open" : ""}`}>
    <div className="nav-backdrop" onClick={() => setMobileNavOpen(false)} />
    <aside className="sidebar">
      <div className="brand"><div className="brand-mark">A<span>+</span></div><div className="brand-text"><strong>Air & Sea</strong><small>SEO Command Center</small></div><button className="collapse-toggle" onClick={toggleSidebar} title={sidebarCollapsed ? "Mở rộng menu" : "Thu gọn menu"} aria-label="Thu gọn menu"><Icon name="panel" size={16} /></button></div>
      <div className="project-switcher"><label>WEBSITE PROJECT</label><button className="project-trigger" onClick={() => setProjectMenuOpen(value => !value)}><span><b>{activeProject?.name || "Chọn website"}</b><small>{activeProject?.domain?.replace(/^https?:\/\//, "")}</small></span><strong>⌄</strong></button>{projectMenuOpen && <div className="project-menu">{projects.map(project => <button key={project.id} className={project.id === activeProjectId ? "project-option selected" : "project-option"} onClick={() => { switchProject(project.id); setProjectMenuOpen(false); }}><span><b>{project.name}</b><small>{project.domain}</small></span>{project.id === activeProjectId && <em>Đang dùng</em>}</button>)}<button className="project-add" onClick={() => { setProjectModalOpen(true); setProjectMenuOpen(false); }}>＋ Tạo website mới</button></div>}</div>
      <nav>{navGroups.map(group => <div className="nav-group" key={group.label}><div className="nav-group-label">{group.label}</div>{group.items.map(([key, label]) => <button key={key} className={active === key ? "nav-item active" : "nav-item"} onClick={() => navigate(key)} title={label}><Icon name={key} /><span className="nav-label">{label}</span>{key === "tasks" && <em>{data.tasks.filter(row => row.status !== "Done").length}</em>}</button>)}</div>)}</nav>
      <div className="sidebar-bottom"><div className="sync-card"><span>●</span><div><b>Workspace đang hoạt động</b><small>Tự động lưu trên thiết bị</small></div></div><button className="settings" onClick={() => navigate("settings")} title="Cài đặt & dữ liệu"><Icon name="settings" size={16} /><span className="nav-label">Cài đặt & dữ liệu</span></button></div>
    </aside>
    <main className="main">
      <header className="topbar"><button className="menu-toggle" onClick={() => setMobileNavOpen(true)} aria-label="Mở menu"><Icon name="menu" size={20} /></button><div className="topbar-title"><div className="breadcrumb">{settings.name.toUpperCase()} <span>/</span> {new Date().toLocaleDateString("vi-VN")}</div><h1>{active === "settings" ? "Cài đặt hệ thống" : active === "reports" ? "Báo cáo SEO" : active === "dashboard" ? "Dashboard" : moduleMeta[moduleKey]?.title}</h1></div><div className="top-actions"><button className="search-trigger" onClick={() => setPaletteOpen(true)}><Icon name="search" size={15} /><span>Tìm nhanh…</span><kbd>Ctrl K</kbd></button><button className="automation" onClick={runAutomation}><Icon name="bolt" size={15} /><span>Tự động hóa</span></button><div className="account-wrap"><button className="account-button" onClick={() => setAccountMenuOpen(value => !value)}><span className="account-avatar">{supabaseConfigured && accountEmail ? accountEmail.slice(0, 1).toUpperCase() : "SEO"}</span><span><b>{supabaseConfigured && accountEmail ? accountEmail : "Local workspace"}</b><small>{supabaseConfigured ? "Tài khoản Google/Supabase" : "Chưa đăng nhập cloud"}</small></span><strong>⌄</strong></button>{accountMenuOpen && <div className="account-menu">{supabaseConfigured ? <><div className="account-menu-head"><b>{accountEmail || "Tài khoản hiện tại"}</b><small>Đang đăng nhập</small></div><button onClick={() => navigate("settings")}>Cài đặt tài khoản</button><button className="logout-button" onClick={logout}>Đăng xuất</button></> : <><div className="account-menu-head"><b>Local workspace</b><small>Dữ liệu đang lưu trên thiết bị này</small></div><button onClick={() => { window.location.href = "/auth"; }}>Đăng nhập</button></>}</div>}</div></div></header>
      <div className="content-wrap">
        {active === "dashboard" && <Dashboard data={data} settings={settings} setActive={navigate} runAutomation={runAutomation} />}
        {active === "reports" && <ReportBuilder key={activeProjectId} data={data} settings={settings} savedReports={settings.reports || []} onSaveReports={reports => setSettings({ ...settings, reports })} notify={setToast} onNavigate={navigate} projectId={activeProjectId} selectedMonth={performanceMonth} onMonthChange={setPerformanceMonth} />}
        {active === "settings" && <Settings data={data} setData={setData} settings={settings} setSettings={setSettings} notify={setToast} requestConfirm={setConfirmDialog} />}
        {moduleMeta[moduleKey] && <ModuleView key={`${activeProjectId}:${moduleKey}`} module={moduleKey} rows={data[moduleKey]} setRows={rows => saveRows(moduleKey, rows)} onChange={addChange} onRecordSaved={syncActivityLog} onOpenSource={openSourceRecord} focusRecordId={recordTarget?.module === moduleKey ? recordTarget.id : ""} onFocusHandled={() => setRecordTarget(null)} siteUrl={settings.domain} personnel={data.personnel} selectedMonth={performanceMonth} onMonthChange={setPerformanceMonth} onBackup={() => downloadFile(`seo-backup-${today()}.json`, JSON.stringify({ version: 2, settings, data }, null, 2), "application/json")} />}
      </div>
    </main>
    {toast && <div className={`toast ${toastTone}`} role="status"><span className="toast-icon">{toastTone === "error" ? "!" : toastTone === "info" ? "i" : "✓"}</span><div><b>{toastTone === "error" ? "Có lỗi xảy ra" : toastTone === "info" ? "Thông tin" : "Thành công"}</b><p>{toast}</p></div><button type="button" onClick={() => setToast("")} aria-label="Đóng thông báo">×</button></div>}
    {paletteOpen && <CommandPalette items={paletteItems} onPick={navigate} onClose={() => setPaletteOpen(false)} />}
    {projectModalOpen && <ProjectModal onClose={() => setProjectModalOpen(false)} onCreate={createProject} />}
    {confirmDialog && <ConfirmDialog {...confirmDialog} onConfirm={() => { confirmDialog.onConfirm(); setConfirmDialog(null); }} onClose={() => setConfirmDialog(null)} />}
  </div>;
}

function ConfirmDialog({ eyebrow, title, description, confirmLabel, danger = false, onConfirm, onClose }: { eyebrow: string; title: string; description: string; confirmLabel: string; danger?: boolean; onConfirm: () => void; onClose: () => void }) {
  return <div className="modal-backdrop confirm-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}><section className="confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title"><div className={danger ? "confirm-icon danger" : "confirm-icon"}>{danger ? "!" : "?"}</div><div className="confirm-copy"><p className="eyebrow">{eyebrow}</p><h2 id="confirm-title">{title}</h2><p>{description}</p></div><div className="confirm-actions"><button type="button" className="secondary" onClick={onClose}>Hủy</button><button type="button" className={danger ? "confirm-danger" : "primary"} onClick={onConfirm}>{confirmLabel}</button></div></section></div>;
}

function ProjectModal({ onClose, onCreate }: { onClose: () => void; onCreate: (name: string, domain: string) => void }) {
  const [name, setName] = useState("");
  const [domain, setDomain] = useState("https://");
  return <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}><form className="modal project-modal" onSubmit={event => { event.preventDefault(); onCreate(name, domain); }}><div className="modal-head"><div><p className="eyebrow">NEW WEBSITE PROJECT</p><h2>Tạo website mới</h2></div><button type="button" onClick={onClose}>×</button></div><p className="modal-intro">Mỗi website sẽ có bộ task, content, audit, backlink và báo cáo riêng.</p><label><span>Tên website *</span><input autoFocus required value={name} onChange={event => setName(event.target.value)} placeholder="Ví dụ: Air & Sea Global" /></label><label><span>Domain website *</span><input required value={domain} onChange={event => setDomain(event.target.value)} placeholder="https://example.com" /></label><div className="modal-actions"><button type="button" className="secondary" onClick={onClose}>Hủy</button><button className="primary" type="submit">Tạo project</button></div></form></div>;
}

function Dashboard({ data, settings, setActive, runAutomation }: { data: AppData; settings: SiteSettings; setActive: (value: string) => void; runAutomation: () => void }) {
  const done = data.tasks.filter(row => row.status === "Done").length;
  const inProgress = data.tasks.filter(row => !["Done", "Cancelled"].includes(String(row.status))).length;
  const indexed = data.indexing.filter(row => row.status === "Indexed").length;
  const hours = data.worklogs.reduce((sum, row) => sum + Number(row.hours || 0), 0);
  const rankingKeywords = gscKeywordRows(data.rankings);
  const searchStats = gscStats(data.rankings);
  const completion = data.tasks.length ? Math.round(done / data.tasks.length * 100) : 0;
  const statusColors: Record<string, string> = { Done: "#10b981", "In progress": "#5b5bf0", Review: "#8b5cf6", "To do": "#f59e0b", Cancelled: "#94a3b8" };
  const statusParts = Object.entries(data.tasks.reduce<Record<string, number>>((acc, row) => { const k = String(row.status || "To do"); acc[k] = (acc[k] || 0) + 1; return acc; }, {})).map(([label, value]) => ({ label, value, color: statusColors[label] || "#cbd5e1" }));
  const cards = [
    ["Hoàn thành task", `${completion}%`, `${done}/${data.tasks.length} công việc`, "blue", "tasks"],
    ["Công việc đang làm", inProgress, `${inProgress} công việc đang mở`, inProgress ? "orange" : "green", "worklogs"],
    ["URL đã index", `${indexed}/${data.indexing.length}`, `${data.indexing.length - indexed} URL cần theo dõi`, "orange", "indexing"],
    ["Thời gian thực hiện", `${hours}h`, "Từ nhật ký làm việc", "purple", "analytics"],
  ];
  return <>
    <section className="hero-banner"><div className="hero-copy"><p className="hero-eyebrow">TỔNG QUAN HIỆU SUẤT</p><h2>Chào mừng trở lại, {settings.owner} 👋</h2><p>Tình trạng SEO hiện tại của <b>{settings.domain}</b> — {inProgress} công việc đang mở, {data.audits.filter(row => ["High", "Critical"].includes(String(row.severity)) && row.status !== "Done").length} audit cần ưu tiên.</p><div className="button-row"><button className="hero-btn solid" onClick={() => setActive("tasks")}>Mở công việc <Icon name="arrow" size={15} /></button><button className="hero-btn" onClick={runAutomation}><Icon name="bolt" size={15} /> Quét cảnh báo</button><button className="hero-btn" onClick={() => setActive("reports")}><Icon name="reports" size={15} /> Báo cáo SEO</button></div></div><div className="hero-ring"><Ring value={completion} size={120} /><span>Tiến độ task</span></div></section>
    <section className="metric-grid">{cards.map(([label, value, note, color, icon]) => <div className="metric-card" key={String(label)}><div className={`metric-icon ${color}`}><Icon name={String(icon)} size={20} /></div><div className="metric-copy"><span>{label}</span><strong>{value}</strong><small>{note}</small></div></div>)}</section>
    <section className="dashboard-grid"><div className="panel"><div className="panel-title"><h3>Hiệu suất tìm kiếm</h3><button onClick={() => setActive("rankings")}>Chi tiết →</button></div><div className="kpi-strip"><div><span>Organic clicks</span><b>{searchStats.clicks.toLocaleString()}</b></div><div><span>Impressions</span><b>{searchStats.impressions.toLocaleString()}</b></div><div><span>CTR</span><b>{searchStats.ctr.toFixed(2)}%</b></div><div><span>Vị trí TB</span><b>{searchStats.position ? searchStats.position.toFixed(1) : "—"}</b></div></div><div className="chart-bars">{rankingKeywords.slice(0, 8).map(row => <div key={row.id}><span>{row.keyword}</span><i style={{ width: `${Math.max(8, 100 - Number(row.position) * 2)}%` }} /><b>#{row.position}</b></div>)}{!rankingKeywords.length && <p className="empty">Chưa có dữ liệu từ khóa</p>}</div></div><div className="panel"><div className="panel-title"><h3>Phân bổ công việc</h3><button onClick={() => setActive("tasks")}>Xem →</button></div><Donut parts={statusParts} /></div></section>
    <section className="dashboard-grid even"><div className="panel full"><div className="panel-head-pad"><h3>Công việc cần ưu tiên</h3><button onClick={() => setActive("tasks")}>Xem tất cả →</button></div><SimpleTable rows={data.tasks.filter(row => row.status !== "Done").slice(0, 5)} columns={["title", "group", "priority", "startDate", "status"]} /></div><div className="panel"><div className="panel-title"><h3>Trạng thái hệ thống</h3></div><div className="signal-list"><Signal label="Bài đã xuất bản" value={data.content.filter(row => row.status === "Published").length} /><Signal label="Audit High/Critical" value={data.audits.filter(row => ["High", "Critical"].includes(String(row.severity)) && row.status !== "Done").length} danger /><Signal label="Backlink đang live" value={data.backlinks.filter(row => row.status === "Live").length} /><Signal label="Entity đã xác minh" value={data.entities.filter(row => row.verified === "Verified").length} /></div></div></section>
  </>;
}

function Signal({ label, value, danger }: { label: string; value: number; danger?: boolean }) { return <div className="signal"><span className={danger ? "signal-dot danger" : "signal-dot"} /><div><b>{label}</b><small>{danger && value ? "Cần ưu tiên" : "Đang theo dõi"}</small></div><strong>{value}</strong></div>; }

function ModuleView({ module, rows, setRows, onChange, onRecordSaved, onOpenSource, focusRecordId, onFocusHandled, siteUrl, personnel, selectedMonth, onMonthChange, onBackup }: { module: ModuleKey; rows: Row[]; setRows: (rows: Row[]) => void; onChange: (action: string, entity: string, detail?: string) => void; onRecordSaved: (module: ModuleKey, row: Row, existed: boolean) => void; onOpenSource: (module: ModuleKey, id: string) => void; focusRecordId: string; onFocusHandled: () => void; siteUrl: string; personnel: Row[]; selectedMonth: string; onMonthChange: (month: string) => void; onBackup: () => void }) {
  const meta = moduleMeta[module];
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("All");
  const [auditCategory, setAuditCategory] = useState("All");
  const [workGroup, setWorkGroup] = useState("All");
  const [datePreset, setDatePreset] = useState("all");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [editing, setEditing] = useState<Row | null>(null);
  const [viewing, setViewing] = useState<Row | null>(null);
  const [deleting, setDeleting] = useState<Row | null>(null);
  const [clearing, setClearing] = useState(false);
  const [gallery, setGallery] = useState<{ images: string[]; index: number; title: string } | null>(null);
  const [open, setOpen] = useState(false);
  const [gscStatus, setGscStatus] = useState("");
  const [importDate, setImportDate] = useState(today());
  const [importFrom, setImportFrom] = useState(monthPeriod(selectedMonth).from);
  const [importTo, setImportTo] = useState(monthPeriod(selectedMonth).to);
  const [pendingImport, setPendingImport] = useState<ImportPlan | null>(null);
  const [undoImport, setUndoImport] = useState<{ before: Row[]; after: Row[] } | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [rankBand, setRankBand] = useState("All");
  const [rankSort, setRankSort] = useState("position");
  const [rankDirection, setRankDirection] = useState<"asc" | "desc">("asc");
  const [rankPage, setRankPage] = useState(1);
  const [analyticsCategory, setAnalyticsCategory] = useState("All");
  const fileRef = useRef<HTMLInputElement>(null);
  const dateKeys = moduleDateKeys[module];
  const isPerformance = module === "rankings" || module === "analytics";
  const performancePeriod = monthPeriod(selectedMonth);
  const periodRows = isPerformance ? rowsInPeriod(rows, performancePeriod) : rows;
  useEffect(() => { const period = monthPeriod(selectedMonth); setImportFrom(period.from); setImportTo(period.to); setImportDate(period.to); }, [selectedMonth]);
  useEffect(() => { setPendingImport(null); setUndoImport(null); setGscStatus(""); }, [module]);
  useEffect(() => {
    if (!focusRecordId) return;
    const target = rows.find(row => row.id === focusRecordId);
    if (target) setViewing(target);
    onFocusHandled();
  }, [focusRecordId, onFocusHandled, rows]);
  const applyDatePreset = (preset: string) => {
    const end = new Date();
    const format = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
    setDatePreset(preset);
    if (preset === "all") { setDateFrom(""); setDateTo(""); return; }
    if (preset === "today") { setDateFrom(today()); setDateTo(today()); return; }
    if (preset === "7days" || preset === "30days") { const start = new Date(end); start.setDate(start.getDate() - (preset === "7days" ? 6 : 29)); setDateFrom(format(start)); setDateTo(format(end)); return; }
    if (preset === "previousMonth") { const start = new Date(end.getFullYear(), end.getMonth() - 1, 1); const last = new Date(end.getFullYear(), end.getMonth(), 0); setDateFrom(format(start)); setDateTo(format(last)); return; }
    if (preset === "custom" && !dateFrom && !dateTo) { setDateFrom(today()); setDateTo(today()); }
  };
  const filtered = useMemo(() => {
    const result = (module === "rankings" ? gscKeywordsForPeriod(rows, performancePeriod) : isPerformance ? rowsInPeriod(rows, performancePeriod) : rows).filter(row => {
      if (module === "rankings" && row.gscSummary === true) return false;
      const matchesQuery = Object.values(row).join(" ").toLowerCase().includes(query.toLowerCase());
      const matchesStatus = status === "All" || String(row.status) === status;
      const matchesAuditCategory = module !== "audits" || auditCategory === "All" || String(row.category || "") === auditCategory;
      const matchesWorkGroup = module !== "worklogs" || workGroup === "All" || String(row.group || "") === workGroup;
      const matchesAnalyticsCategory = module !== "analytics" || analyticsCategory === "All" ||
        (analyticsCategory === "channels" && row.channel !== "Tổng quan" && row.channel !== "Trang xem nhiều" && !row.page) ||
        (analyticsCategory === "pages" && (row.channel === "Trang xem nhiều" || Boolean(row.page))) ||
        (analyticsCategory === "overview" && row.channel === "Tổng quan");
      const rowDate = dateKeys.map(key => normalizeFilterDate(row[key])).find(Boolean) || "";
      const matchesDate = (!dateFrom && !dateTo) || Boolean(rowDate && (!dateFrom || rowDate >= dateFrom) && (!dateTo || rowDate <= dateTo));
      if (module !== "rankings") return matchesQuery && matchesStatus && matchesAuditCategory && matchesWorkGroup && matchesAnalyticsCategory && matchesDate;
      const position = Number(row.position || 0);
      const matchesBand = rankBand === "All" || (rankBand === "top3" && position > 0 && position <= 3) || (rankBand === "top10" && position > 0 && position <= 10) || (rankBand === "top20" && position > 0 && position <= 20) || (rankBand === "21-50" && position > 20 && position <= 50) || (rankBand === "51-100" && position > 50 && position <= 100) || (rankBand === "100+" && position > 100) || (rankBand === "unknown" && position <= 0);
      return matchesQuery && matchesStatus && matchesAuditCategory && matchesWorkGroup && matchesBand && matchesDate;
    });
    if (module === "analytics") {
      return [...result].sort((a, b) => {
        const aType = a.channel === "Tổng quan" ? 0 : (a.channel === "Trang xem nhiều" || Boolean(a.page)) ? 2 : 1;
        const bType = b.channel === "Tổng quan" ? 0 : (b.channel === "Trang xem nhiều" || Boolean(b.page)) ? 2 : 1;
        if (aType !== bType) return aType - bType;
        if (aType === 1) return Number(b.sessions || 0) - Number(a.sessions || 0);
        if (aType === 2) return Number(b.views || 0) - Number(a.views || 0);
        return 0;
      });
    }
    if (module !== "rankings") return [...result].sort((left, right) => Number(["done", "đã xong"].includes(String(left.status || "").toLowerCase())) - Number(["done", "đã xong"].includes(String(right.status || "").toLowerCase())));
    return result.sort((left, right) => {
      if (rankSort === "keyword") return String(left.keyword || "").localeCompare(String(right.keyword || ""), "vi") * (rankDirection === "asc" ? 1 : -1);
      const difference = Number(left[rankSort] || 0) - Number(right[rankSort] || 0);
      return (difference || String(left.keyword || "").localeCompare(String(right.keyword || ""), "vi")) * (rankDirection === "asc" ? 1 : -1);
    });
  }, [rows, query, status, auditCategory, workGroup, module, rankBand, rankSort, rankDirection, dateKeys, dateFrom, dateTo, analyticsCategory, selectedMonth]);
  const rankPageSize = 30;
  const isPaginated = module === "rankings" || (module === "analytics" && filtered.length > rankPageSize);
  const rankTotalPages = isPaginated ? Math.max(1, Math.ceil(filtered.length / rankPageSize)) : 1;
  const visibleRows = isPaginated ? filtered.slice((rankPage - 1) * rankPageSize, rankPage * rankPageSize) : filtered;
  useEffect(() => { setDatePreset("all"); setDateFrom(""); setDateTo(""); setWorkGroup("All"); setAuditCategory("All"); setAnalyticsCategory("All"); }, [module]);
  useEffect(() => {
    const imageLabels = fields[module].filter(field => imageAttachmentFields.has(field.key)).map(field => field.label);
    if (!imageLabels.length) return;
    const timer = window.setTimeout(() => {
      document.querySelectorAll(".panel.full table").forEach(table => {
        const headers = Array.from(table.querySelectorAll("thead th"));
        imageLabels.forEach(label => {
          const imageColumn = headers.findIndex(header => (header.textContent || "").trim() === label);
          if (imageColumn < 0) return;
          table.querySelectorAll("tbody tr").forEach(row => {
            const cell = row.children[imageColumn];
            if (!cell || cell.querySelector("img")) return;
            const links = imageLinks(cell.textContent);
            if (!links.length) return;
            cell.textContent = "";
            const wrapper = document.createElement("div"); wrapper.className = "attachment-previews";
            links.forEach((link, index) => { const anchor = document.createElement("a"); anchor.href = link; anchor.title = `Xem ${label.toLowerCase()}`; anchor.addEventListener("click", event => { event.preventDefault(); setGallery({ images: links, index, title: label }); }); const image = document.createElement("img"); image.src = link; image.alt = `${label} ${index + 1}`; image.loading = "lazy"; anchor.appendChild(image); wrapper.appendChild(anchor); });
            cell.appendChild(wrapper);
          });
        });
      });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [module, visibleRows]);
  useEffect(() => { if (module === "rankings" || module === "analytics") setRankPage(1); }, [module, query, status, rankBand, rankSort, rankDirection, analyticsCategory, rows.length, selectedMonth]);
  useEffect(() => {
    const onEsc = (event: KeyboardEvent) => { if (event.key !== "Escape") return; setOpen(false); setEditing(null); setViewing(null); setGallery(null); setDeleting(null); setClearing(false); setPendingImport(null); };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, []);
  useEffect(() => { if (rankPage > rankTotalPages) setRankPage(rankTotalPages); }, [rankPage, rankTotalPages]);
  const statuses = Array.from(new Set(rows.map(row => String(row.status || "")).filter(Boolean)));
  const auditCategories = module === "audits"
    ? Array.from(new Set([...(fields.audits.find(field => field.key === "category")?.options || []), ...rows.map(row => String(row.category || "")).filter(Boolean)]))
    : [];
  const workGroups = Array.from(new Set(rows.map(row => String(row.group || "")).filter(Boolean)));

  const save = (draft: Row) => {
    let normalized = normalizeRow(module, draft);
    if (module === "tasks") {
      normalized = { ...normalized, startDate: normalized.startDate || today() };
      if (normalized.status === "Done" && !normalized.completedDate) normalized.completedDate = today();
      if (normalized.status !== "Done") normalized.completedDate = "";
    }
    const exists = rows.some(row => row.id === normalized.id);
    setRows(exists ? rows.map(row => row.id === normalized.id ? normalized : row) : [normalized, ...rows]);
    onRecordSaved(module, normalized, exists);
    onChange(exists ? "Cập nhật" : "Tạo mới", `${meta.title}: ${normalized.id}`);
    setOpen(false); setEditing(null);
  };
  const remove = (row: Row) => setDeleting(row);
  const confirmRemove = () => { if (!deleting) return; setRows(rows.filter(item => item.id !== deleting.id)); onChange("Xóa", `${meta.title}: ${deleting.id}`); setDeleting(null); };
  const confirmClearAll = () => { const count = rows.length; setRows([]); onChange("Xóa sạch dữ liệu", meta.title, `${count} bản ghi`); setGscStatus(`Đã xóa sạch ${count} dòng dữ liệu`); setClearing(false); };
  const exportCsv = () => { const exported = isPerformance ? periodRows : rows; const keys = [...new Set([...fields[module].map(field => field.key), ...(isPerformance ? ["periodStart", "periodEnd", "granularity", "gscSummary", "source", ...exported.flatMap(row => Object.keys(row))] : [])])]; const content = "\uFEFF" + [keys.map(csvEscape).join(","), ...exported.map(row => keys.map(key => csvEscape(row[key])).join(","))].join("\n"); downloadFile(`${module}-${isPerformance ? selectedMonth : today()}.csv`, content, "text/csv;charset=utf-8"); };
  const previewImport = (incoming: Row[], source: string, period = { from: importFrom, to: importTo }) => {
    if (module !== "rankings" && module !== "analytics") return;
    const plan = planImport(module, rows, incoming, period, source);
    setPendingImport(plan); setGscStatus(`Đã đọc ${plan.incoming.length} dòng. Kiểm tra kỳ và dữ liệu thay thế trước khi nhập.`);
  };
  const confirmImport = () => {
    if (!pendingImport) return;
    try {
      const plan = planImport(pendingImport.module, rows, pendingImport.incoming, pendingImport.period, pendingImport.source);
      const after = [...plan.incoming, ...plan.preserved];
      setRows(after); setUndoImport({ before: rows, after }); setPendingImport(null);
      onMonthChange(plan.period.to.slice(0, 7));
      onChange("Nhập dữ liệu theo kỳ", meta.title, `${periodLabel(plan.period)} · ${plan.incoming.length} dòng · thay ${plan.replaced.length} dòng`);
      setGscStatus(`Đã nhập ${plan.incoming.length} dòng cho ${periodLabel(plan.period)}. Các kỳ khác được giữ nguyên.`);
    } catch (error) { setGscStatus(error instanceof Error ? error.message : "Không nhập được dữ liệu."); }
  };
  const importCsv = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]; if (!file) return;
    if (isPerformance && !validPeriod({ from: importFrom, to: importTo })) { setGscStatus("Không nhập được: hãy chọn khoảng ngày hợp lệ."); event.target.value = ""; return; }
    setSyncing(true);

    if (module === "rankings" && file.name.toLowerCase().endsWith(".zip")) {
      if (file.size > 50 * 1024 * 1024) { setGscStatus("File ZIP vượt quá giới hạn 50 MB."); event.target.value = ""; setSyncing(false); return; }
      setGscStatus("Đang giải nén và phân tích dữ liệu GSC từ file ZIP…");
      try {
        const archive = await JSZip.loadAsync(file);
        const csvEntries = Object.values(archive.files).filter(entry => {
          const lower = entry.name.toLowerCase();
          return !entry.dir && lower.endsWith(".csv") && !entry.name.includes("__MACOSX") && !entry.name.split("/").pop()?.startsWith("._");
        });
        if (!csvEntries.length) {
          setGscStatus("File ZIP không chứa file .csv nào. Hãy đảm bảo bạn tải trực tiếp file ZIP từ Google Search Console.");
          event.target.value = "";
          return;
        }
        let extractedBytes = 0;
        const parsedGroups: Row[][] = [];
        for (const entry of csvEntries) {
          try {
            const content = await entry.async("uint8array");
            extractedBytes += content.byteLength;
            if (extractedBytes > 100 * 1024 * 1024) throw new Error("Dữ liệu giải nén vượt quá giới hạn 100 MB");
            const baseName = entry.name.split("/").pop() || entry.name;
            const groupRows = await parseGscFile(new File([content], baseName, { type: "text/csv" }), importDate);
            if (groupRows.length) parsedGroups.push(groupRows);
          } catch (entryErr) {
            throw new Error(`Không đọc đủ file ${entry.name} trong ZIP: ${entryErr instanceof Error ? entryErr.message : "file không hợp lệ"}. Chưa nhập dữ liệu.`);
          }
        }
        const parsedRows = parsedGroups.flat();
        if (!parsedRows.length) {
          setGscStatus("Không tìm thấy dữ liệu từ khóa hoặc hiệu suất trong file ZIP. Vui lòng đảm bảo file ZIP chứa 'Cụm từ tìm kiếm' (Queries.csv).");
          event.target.value = "";
          return;
        }
        const dates = parsedRows.filter(row => row.gscSummary === true).map(row => String(row.date)).sort();
        previewImport(parsedRows, file.name, dates.length ? { from: dates[0], to: dates[dates.length - 1] } : { from: importFrom, to: importTo });
        event.target.value = "";
        return;
      } catch (error) {
        setGscStatus(error instanceof Error ? `Không đọc được ZIP: ${error.message}` : "Không đọc được file ZIP GSC.");
        event.target.value = "";
        return;
      } finally { setSyncing(false); }
    }

    try {
      const lines = await decodeTabularFile(file);
      if (!lines.length) { setGscStatus("File CSV rỗng hoặc không có dữ liệu hợp lệ."); event.target.value = ""; return; }
      const delimiter = detectDelimiter(lines);
      let headers = parseCsvLine(lines[0], delimiter);
      let dataLines = lines.slice(1);
      if (isPerformance && headers.includes("periodStart") && headers.includes("periodEnd")) {
        const restored = dataLines.map(line => {
          const values = parseCsvLine(line, delimiter); const row: Row = { id: uid(meta.prefix) };
          headers.forEach((header, index) => { if (header !== "id") row[header] = ["gscSummary", "partialDataset"].includes(header) ? values[index] === "true" : values[index] || ""; });
          return row;
        });
        previewImport(restored, file.name); return;
      }
      let reportDate = importDate;
      const exportDate = (aliases: string[]) => {
        const line = lines.find(line => aliases.some(alias => normalizeCsvHeader(line).startsWith(`# ${alias}:`)));
        return line ? normalizeImportDate(line.slice(line.indexOf(":") + 1).trim(), "") : "";
      };
      const fileStart = exportDate(["ngay bat dau", "start date"]);
      const fileEnd = exportDate(["ngay ket thuc", "end date"]);
      const imported = module === "rankings" ? await parseGscFile(file, importDate) : module === "analytics" ? (() => {
        const isOverviewReport = lines.some(line => {
          const normalized = normalizeCsvHeader(line);
          return normalized.includes("tong quan nhanh ve bao cao") || normalized.includes("reports snapshot");
        }) || (lines.some(line => normalizeCsvHeader(line).includes("first user default channel") || normalizeCsvHeader(line).includes("nhom kenh chinh co nguoi dung lan dau")) && lines.some(line => normalizeCsvHeader(line).includes("page title") || normalizeCsvHeader(line).includes("tieu de trang")));
        reportDate = fileEnd || importTo;
        const readBlock = (headerMatcher: (normalizedHeaders: string[]) => boolean) => {
          const headerIndex = lines.findIndex(line => headerMatcher(parseCsvLine(line, delimiter).map(normalizeCsvHeader)));
          if (headerIndex < 0) return { headers: [] as string[], rows: [] as string[][] };
          const blockHeaders = parseCsvLine(lines[headerIndex], delimiter);
          const rows: string[][] = [];
          for (let index = headerIndex + 1; index < lines.length; index += 1) {
            const rawLine = lines[index].trim();
            if (!rawLine || rawLine.startsWith("#")) break;
            const values = parseCsvLine(lines[index], delimiter);
            if (values.some(Boolean)) rows.push(values);
          }
          return { headers: blockHeaders, rows };
        };
        if (isOverviewReport) {
          const sessionsBlock = readBlock(h => h.some(v => v.includes("nhom kenh chinh cua phien") || v.includes("session default channel")) && h.some(v => v.includes("phien") || v.includes("session")));
          const newUsersBlock = readBlock(h => h.some(v => v.includes("nhom kenh chinh co nguoi dung lan dau") || v.includes("first user default channel")) && h.some(v => v.includes("nguoi dung moi") || v.includes("new users")));
          const pagesBlock = readBlock(h => h.some(v => v.includes("tieu de trang") || v.includes("page title") || v.includes("loai man hinh")) && h.some(v => v.includes("luot xem") || v.includes("views")));
          const eventsBlock = readBlock(h => h.some(v => v.includes("ten su kien") || v.includes("event name")) && h.some(v => v.includes("so luong su kien") || v.includes("event count")));
          const revenueBlock = readBlock(h => h.some(v => v.includes("tong doanh thu") || v.includes("total revenue")));

          const eventMap = new Map<string, number>();
          eventsBlock.rows.forEach(values => {
            const eventName = String(values[0] || "").trim().toLowerCase();
            eventMap.set(eventName, csvInteger(values[1]));
          });

          const revenue = revenueBlock.rows.reduce((sum, values) => sum + csvDecimal(values[1]), 0);
          const totalViewsFromEvents = eventMap.get("page_view") || 0;
          const totalSessionsFromEvents = eventMap.get("session_start") || 0;
          const totalNewUsersFromEvents = eventMap.get("first_visit") || 0;

          const channelMap = new Map<string, Row>();
          sessionsBlock.rows.forEach(values => {
            const channel = String(values[0] || "Other").trim();
            if (!channel || channel.toLowerCase() === "total") return;
            channelMap.set(channel, {
              id: uid(meta.prefix),
              date: reportDate,
              channel,
              page: "",
              views: 0,
              sessions: csvInteger(values[1]),
              users: 0,
              newUsers: 0,
              engagedSessions: 0,
              engagementRate: 0,
              conversions: 0,
              revenue: 0,
              source: file.name
            });
          });

          newUsersBlock.rows.forEach(values => {
            const channel = String(values[0] || "Other").trim();
            if (!channel || channel.toLowerCase() === "total") return;
            const existing = channelMap.get(channel) || {
              id: uid(meta.prefix),
              date: reportDate,
              channel,
              page: "",
              views: 0,
              sessions: 0,
              users: 0,
              newUsers: 0,
              engagedSessions: 0,
              engagementRate: 0,
              conversions: 0,
              revenue: 0,
              source: file.name
            };
            existing.newUsers = csvInteger(values[1]);
            channelMap.set(channel, existing);
          });

          const channelRows = [...channelMap.values()];
          const channelTotalSessions = channelRows.reduce((sum, r) => sum + Number(r.sessions || 0), 0);
          const channelTotalNewUsers = channelRows.reduce((sum, r) => sum + Number(r.newUsers || 0), 0);

          const pageRows: Row[] = [];
          pagesBlock.rows.forEach(values => {
            const pageTitle = String(values[0] || "").trim();
            const views = csvInteger(values[1]);
            if (!pageTitle || views <= 0) return;
            pageRows.push({
              id: uid(meta.prefix),
              date: reportDate,
              channel: "Trang xem nhiều",
              page: pageTitle,
              views,
              partialDataset: true,
              sessions: 0,
              users: 0,
              newUsers: 0,
              engagedSessions: 0,
              engagementRate: 0,
              conversions: 0,
              revenue: 0,
              source: file.name,
              notes: `Lượt xem trang từ GA4 (${views} views)`
            });
          });

          const sumViews = pageRows.reduce((sum, r) => sum + Number(r.views || 0), 0);
          const finalTotalViews = eventMap.has("page_view") ? totalViewsFromEvents : sumViews;
          const finalTotalSessions = eventMap.has("session_start") ? totalSessionsFromEvents : channelTotalSessions;
          const finalTotalNewUsers = eventMap.has("first_visit") ? totalNewUsersFromEvents : channelTotalNewUsers;

          const overviewRow: Row = {
            id: uid(meta.prefix),
            date: reportDate,
            channel: "Tổng quan",
            reportType: "snapshot",
            page: "",
            ...(eventMap.has("page_view") ? { views: finalTotalViews } : {}),
            ...(eventMap.has("session_start") || sessionsBlock.rows.length ? { sessions: finalTotalSessions } : {}),
            ...(eventMap.has("first_visit") || newUsersBlock.rows.length ? { newUsers: finalTotalNewUsers } : {}),
            revenue,
            source: file.name,
            notes: "Tổng quan từ báo cáo GA4. File snapshot không đủ chỉ số người dùng toàn kỳ, phiên tương tác và sự kiện chính; nhập báo cáo có các cột chỉ số đó để so sánh."
          };

          const allRows = [overviewRow, ...channelRows, ...pageRows];
          return allRows.map(row => normalizeRow(module, row));
        }
        const headerRowIndex = lines.findIndex(line => parseCsvLine(line, delimiter).some(header => ["sessions", "phien", "so phien", "views", "luot xem"].includes(normalizeCsvHeader(header))));
        if (headerRowIndex < 0) return null;
        headers = parseCsvLine(lines[headerRowIndex], delimiter);
        dataLines = [];
        for (let index = headerRowIndex + 1; index < lines.length; index += 1) {
          if (lines[index].trim().startsWith("#")) break;
          dataLines.push(lines[index]);
        }
        const headerMap = new Map(headers.map((header, index) => [normalizeCsvHeader(header), index]));
        const findColumn = (...names: string[]) => names.map(name => headerMap.get(normalizeCsvHeader(name))).find(index => index !== undefined);
        const dateIndex = findColumn("Date", "Ngày", "Day");
        const channelIndex = findColumn("Session default channel group", "Session primary channel group (Default Channel Group)", "Default channel group", "Channel", "Kênh traffic", "Nhóm kênh mặc định của phiên", "Nhóm kênh chính của phiên");
        const pageIndex = findColumn("Page title", "Page", "Tiêu đề trang", "Trang", "Landing page");
        const viewsIndex = findColumn("Views", "Lượt xem", "Số lượt xem", "Pageviews");
        const sessionsIndex = findColumn("Sessions", "Phiên", "Số phiên");
        const usersIndex = findColumn("Total users", "Users", "Tổng số người dùng", "Người dùng");
        const newUsersIndex = findColumn("New users", "Người dùng mới");
        const engagedIndex = findColumn("Engaged sessions", "Phiên có sự tương tác");
        const engagementRateIndex = findColumn("Engagement rate", "Tỷ lệ tương tác");
        const conversionsIndex = findColumn("Key events", "Conversions", "Sự kiện chính", "Lượt chuyển đổi");
        const revenueIndex = findColumn("Total revenue", "Revenue", "Tổng doanh thu", "Doanh thu");
        if (sessionsIndex === undefined && viewsIndex === undefined) return null;
        const valueAt = (values: string[], index: number | undefined) => index === undefined ? "" : values[index] || "";
        return dataLines.map(line => {
          const values = parseCsvLine(line, delimiter);
          const channel = valueAt(values, channelIndex) || (pageIndex !== undefined ? "Trang xem nhiều" : "Tổng quan");
          const page = valueAt(values, pageIndex);
          const views = csvInteger(valueAt(values, viewsIndex));
          const rawRate = valueAt(values, engagementRateIndex);
          const rate = csvNumber(rawRate);
          return normalizeRow(module, {
            id: uid(meta.prefix), date: normalizeImportDate(valueAt(values, dateIndex), reportDate), granularity: dateIndex !== undefined ? "day" : "period", channel, page,
            ...(viewsIndex !== undefined ? { views } : {}), ...(sessionsIndex !== undefined ? { sessions: csvInteger(valueAt(values, sessionsIndex)) } : {}),
            ...(usersIndex !== undefined ? { users: csvInteger(valueAt(values, usersIndex)) } : {}), ...(newUsersIndex !== undefined ? { newUsers: csvInteger(valueAt(values, newUsersIndex)) } : {}),
            ...(engagedIndex !== undefined ? { engagedSessions: csvInteger(valueAt(values, engagedIndex)) } : {}), ...(engagementRateIndex !== undefined ? { engagementRate: rawRate.includes("%") || rate > 1 ? rate : rate * 100 } : {}),
            ...(conversionsIndex !== undefined ? { conversions: csvDecimal(valueAt(values, conversionsIndex)) } : {}), ...(revenueIndex !== undefined ? { revenue: csvDecimal(valueAt(values, revenueIndex)) } : {}), source: file.name,
          });
        }).filter(row => !["total", "tong", "tong cong"].includes(normalizeCsvHeader(String(row.channel || ""))));
      })() : dataLines.map(line => { const values = parseCsvLine(line, delimiter); const row: Row = { id: uid(meta.prefix) }; headers.forEach((key, index) => row[key] = values[index] ?? ""); return normalizeRow(module, row); });

      if (!imported?.length) {
        setGscStatus(module === "analytics" ? "Không nhận diện được cột Sessions hoặc file không có dòng dữ liệu GA4." : module === "rankings" ? "Không đọc được file CSV GSC. Cần có: Cụm từ tìm kiếm/Truy vấn, Số lượt nhấp, Số lượt hiển thị." : "Không đọc được dữ liệu từ file CSV.");
        event.target.value = "";
        return;
      }

      if (module === "rankings" || module === "analytics") {
        const dates = imported.filter(row => row.gscSummary === true || row.granularity === "day").map(row => String(row.date)).sort();
        const period = fileStart && fileEnd ? { from: fileStart, to: fileEnd } : dates.length ? { from: dates[0], to: dates[dates.length - 1] } : { from: importFrom, to: importTo };
        previewImport(imported, file.name, period);
        return;
      } else setRows([...imported, ...rows]);
      onChange("Import CSV", meta.title, `${imported.length} bản ghi`);
    } catch (err) {
      console.error("Lỗi khi nhập file CSV:", err);
      setGscStatus(err instanceof Error ? `Lỗi nhập file: ${err.message}` : "Có lỗi khi xử lý file CSV.");
    } finally {
      event.target.value = "";
      setSyncing(false);
    }
  };
  const syncSearchConsole = async () => {
    if (!validPeriod(performancePeriod)) return;
    setGscStatus("Đang lấy dữ liệu cho tháng đã chọn…"); setSyncing(true);
    try {
    const { from: start, to: end } = performancePeriod;
    const session = supabaseConfigured && supabase ? (await supabase.auth.getSession()).data.session : null;
    const property = siteUrl.startsWith("sc-domain:") || siteUrl.endsWith("/") ? siteUrl : `${siteUrl}/`;
    const response = await fetch(`/api/search-console/query?siteUrl=${encodeURIComponent(property)}&startDate=${start}&endDate=${end}`, { headers: session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {} });
    const result = await response.json();
    if (!response.ok) { setGscStatus(result.error || "Không lấy được dữ liệu"); return; }
    type GscApiRow = { keys?: string[]; clicks?: number; impressions?: number; ctr?: number; position?: number };
    const imported: Row[] = (result.rows || []).map((item: GscApiRow) => ({ id: uid("KW"), keyword: item.keys?.[0] || "", page: item.keys?.[1] || "", position: Number(item.position || 0), clicks: Number(item.clicks || 0), impressions: Number(item.impressions || 0), ctr: Number(((item.ctr || 0) * 100).toFixed(2)), date: end }));
    const summaries: Row[] = (result.summaryRows || []).map((item: GscApiRow) => ({ id: uid("GSC-TOTAL"), keyword: `Tổng hiệu suất GSC ${item.keys?.[0]}`, page: "", gscSummary: true, position: Number(item.position || 0), clicks: Number(item.clicks || 0), impressions: Number(item.impressions || 0), date: item.keys?.[0] || "" }));
    if (!imported.length && !summaries.length) { setGscStatus("Không có dữ liệu GSC đã hoàn tất trong kỳ. Lịch sử được giữ nguyên."); return; }
    const effectiveEnd = summaries.map(row => String(row.date)).sort().at(-1) || end;
    previewImport([...imported, ...summaries], "Google Search Console API · Web", { from: start, to: effectiveEnd });
    } catch (error) { setGscStatus(error instanceof Error ? error.message : "Không kết nối được Google Search Console."); }
    finally { setSyncing(false); }
  };
  const rowActions = (row: Row) => <>{module === "entities" && /^https?:\/\//i.test(String(row.url || "").trim()) && <a className="table-action" href={String(row.url).trim()} target="_blank" rel="noopener noreferrer">Xem entity ↗</a>}{module === "worklogs" && row.sourceModule && row.sourceId && <button className="table-action source-link" onClick={() => onOpenSource(String(row.sourceModule) as ModuleKey, String(row.sourceId))}>Xem công việc →</button>}<button className="table-action" onClick={() => setViewing(row)}>Chi tiết</button><button className="table-action" onClick={() => { setEditing(row); setOpen(true); }}>Sửa</button><button className="table-action delete" onClick={() => remove(row)}>Xóa</button></>;

  const gaData = analyticsMetrics(rows, performancePeriod);
  const gaOverview = gaData.overview;
  const gaChannelRows = gaData.channels;
  const gaPageRows = gaData.pages;

  return <>
    <section className="page-heading"><div><p className="eyebrow">{meta.eyebrow}</p><h2>{meta.title}</h2><p className="muted">{meta.description}</p>{(module === "rankings" || module === "analytics") && gscStatus && <p className={gscStatus.startsWith("Không") ? "sync-status error" : "sync-status"}>{gscStatus}</p>}</div><div className="button-row">{module === "rankings" && <><button className="secondary" onClick={() => { window.location.href = "/api/search-console/auth?returnTo=/rankings"; }}>Kết nối GSC</button><button className="secondary" disabled={syncing || Boolean(pendingImport)} onClick={syncSearchConsole}>{syncing ? "Đang lấy dữ liệu…" : "↻ Đồng bộ tháng đã chọn"}</button></>}{(module === "rankings" || module === "analytics") && <button className="danger-button" disabled={!rows.length} onClick={() => setClearing(true)}>Xóa sạch dữ liệu</button>}<button className="primary" onClick={() => { setEditing(null); setOpen(true); }}>＋ Thêm bản ghi</button></div></section>
    {dateKeys.length > 0 && !isPerformance && <DateFilterBar preset={datePreset} from={dateFrom} to={dateTo} onPreset={applyDatePreset} onFrom={value => { setDatePreset("custom"); setDateFrom(value); }} onTo={value => { setDatePreset("custom"); setDateTo(value); }} />}
    {isPerformance && <><MonthPicker month={selectedMonth} onChange={onMonthChange} /><MetricStrip metrics={comparisonMetrics(module as "rankings" | "analytics", rows, performancePeriod)} label="Hiệu suất so với tháng trước" />
      {periodRows.length > 0 && !(module === "rankings" ? gscMetrics(rows, performancePeriod).complete : gaData.complete) && <p className="period-notice">Dữ liệu chưa phủ đủ kỳ đang xem. Các số hiện có được giữ nguyên; chưa tính % so sánh cho đến khi đủ cả hai kỳ.</p>}
      {periodRows.some(row => !row.periodStart && row.gscSummary !== true) && <p className="period-notice">Dữ liệu cũ chỉ có ngày áp dụng, chưa xác định đủ kỳ. Nhập lại file và kiểm tra khoảng ngày để tính % so sánh chính xác.</p>}
      {overlappingRows(rows, performancePeriod).length > periodRows.length && <p className="period-notice">Có báo cáo tổng hợp chồng lấn kỳ đang xem. Hãy nhập báo cáo đúng khoảng ngày; hệ thống không chia ước lượng số liệu theo ngày.</p>}
      {undoImport && rows === undoImport.after && <p className="period-notice">Đã lưu lần nhập gần nhất. <button className="secondary" onClick={() => { setRows(undoImport.before); setUndoImport(null); setGscStatus("Đã hoàn tác lần nhập gần nhất."); onChange("Hoàn tác import", meta.title); }}>Hoàn tác lần nhập</button></p>}
    </>}
    <div className="toolbar"><div className="toolbar-left"><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Tìm kiếm dữ liệu…" />{statuses.length > 0 && <select value={status} onChange={event => setStatus(event.target.value)}><option>All</option>{statuses.map(item => <option key={item}>{item}</option>)}</select>}{module === "audits" && auditCategories.length > 0 && <select aria-label="Lọc theo nhóm lỗi" value={auditCategory} onChange={event => setAuditCategory(event.target.value)}><option value="All">Tất cả nhóm lỗi</option>{auditCategories.map(item => <option key={item}>{item}</option>)}</select>}{module === "worklogs" && workGroups.length > 0 && <select value={workGroup} onChange={event => setWorkGroup(event.target.value)}><option value="All">Tất cả nhóm công việc</option>{workGroups.map(item => <option key={item}>{item}</option>)}</select>}{module === "analytics" && <select aria-label="Phân loại dữ liệu GA4" value={analyticsCategory} onChange={event => setAnalyticsCategory(event.target.value)}><option value="All">Tất cả dữ liệu GA4 ({periodRows.length})</option><option value="channels">Kênh traffic ({gaChannelRows.length})</option><option value="pages">Trang xem nhiều ({gaPageRows.length})</option><option value="overview">Tổng quan website ({gaOverview ? 1 : 0})</option></select>}{module === "rankings" && <><select value={rankBand} onChange={event => setRankBand(event.target.value)}><option value="All">Tất cả thứ hạng</option><option value="top3">Top 3</option><option value="top10">Top 10</option><option value="top20">Top 20</option><option value="21-50">Top 21–50</option><option value="51-100">Top 51–100</option><option value="100+">Ngoài Top 100</option><option value="unknown">Chưa có thứ hạng</option></select><select value={rankSort} onChange={event => setRankSort(event.target.value)}><option value="position">Sắp xếp: Vị trí</option><option value="keyword">Sắp xếp: Keyword</option><option value="clicks">Sắp xếp: Clicks</option><option value="impressions">Sắp xếp: Impressions</option><option value="ctr">Sắp xếp: CTR</option></select><button className="secondary sort-direction" onClick={() => setRankDirection(current => current === "asc" ? "desc" : "asc")}>{rankDirection === "asc" ? "Tăng dần ↑" : "Giảm dần ↓"}</button></>}<span className="result-count">{filtered.length} bản ghi{module === "entities" && <> · {filtered.filter(row => /^https?:\/\//i.test(String(row.url || "").trim())).length} link</>}</span></div><div className="button-row">{(module === "rankings" || module === "analytics") && <div className="import-period"><label>Từ ngày<input aria-label="Nhập dữ liệu từ ngày" type="date" value={importFrom} onChange={event => setImportFrom(event.target.value)} /></label><label>Đến ngày<input aria-label="Nhập dữ liệu đến ngày" type="date" value={importTo} onChange={event => { setImportTo(event.target.value); setImportDate(event.target.value); }} /></label></div>}<input ref={fileRef} hidden type="file" accept={module === "rankings" ? ".zip,.csv,.tsv,application/zip,application/x-zip-compressed,multipart/x-zip,text/csv,text/tab-separated-values" : ".csv,.tsv,text/csv,text/tab-separated-values"} onChange={importCsv} /><button className="secondary" disabled={syncing || Boolean(pendingImport)} onClick={() => fileRef.current?.click()}>{module === "rankings" ? "Nhập ZIP / CSV GSC" : module === "analytics" ? "Nhập CSV GA4" : "Nhập CSV"}</button><button className="secondary" onClick={exportCsv}>Xuất CSV</button></div></div>
    {module === "rankings" && <p className="import-help">Có thể nhập thẳng file <b>.zip</b> tải từ Search Console (tiếng Việt hoặc tiếng Anh). Hệ thống tự nhận diện file từ khóa (<b>Queries.csv</b> / <b>Cụm từ tìm kiếm.csv</b>) và ngày hiệu suất (<b>Dates.csv</b> / <b>Ngày.csv</b> / <b>Sơ đồ.csv</b>), tự động tính CTR và cập nhật thứ hạng.</p>}
    {module === "analytics" && <p className="import-help">Hỗ trợ nhập trực tiếp file báo cáo <b>Tổng quan nhanh về báo cáo</b> xuất từ Google Analytics 4 (GA4). Hệ thống tự động bóc tách chỉ số tổng quan, phân loại các kênh traffic (Organic Search, Direct, Social...) và toàn bộ danh sách trang có lượt xem cao nhất.</p>}
    <div className="panel full">{module === "content" ? <ContentPlanTable rows={visibleRows} actions={rowActions} /> : <SimpleTable rows={visibleRows} columns={meta.columns} showIndex={module === "entities" || module === "rankings" || (module === "analytics" && analyticsCategory === "pages")} indexOffset={isPaginated ? (rankPage - 1) * rankPageSize : 0} actions={rowActions} />}</div>
    {isPaginated && filtered.length > rankPageSize && <div className="pagination"><span>Hiển thị {filtered.length ? (rankPage - 1) * rankPageSize + 1 : 0}–{Math.min(rankPage * rankPageSize, filtered.length)} / {filtered.length} {module === "rankings" ? "keyword" : "bản ghi"}</span><div><button className="secondary" disabled={rankPage <= 1} onClick={() => setRankPage(page => Math.max(1, page - 1))}>← Trước</button><b>Trang {rankPage} / {rankTotalPages}</b><button className="secondary" disabled={rankPage >= rankTotalPages} onClick={() => setRankPage(page => Math.min(rankTotalPages, page + 1))}>Sau →</button></div></div>}
    {open && <EditorModal title={`${editing ? "Sửa" : "Thêm"} ${meta.title}`} module={module} row={editing || { id: uid(meta.prefix) }} personnel={personnel} defaultOwner={personnel.find(person => String(person.status || "Active") !== "Inactive")?.name?.toString() || ""} onSave={save} onClose={() => { setOpen(false); setEditing(null); }} />}
    {viewing && <DetailModal title={`Thông tin ${meta.title}`} module={module} row={viewing} onOpenGallery={(images, index, title) => setGallery({ images, index, title })} onClose={() => setViewing(null)} />}
    {gallery && <GalleryModal title={gallery.title} images={gallery.images} initialIndex={gallery.index} onClose={() => setGallery(null)} />}
    {deleting && <ConfirmDialog eyebrow="XÁC NHẬN XÓA" title="Xóa bản ghi này?" description={`Bản ghi ${deleting.id} sẽ bị xóa khỏi ${meta.title}. Hành động này không thể hoàn tác.`} confirmLabel="Xóa bản ghi" danger onConfirm={confirmRemove} onClose={() => setDeleting(null)} />}
    {clearing && <ConfirmDialog eyebrow="XÓA TOÀN BỘ DỮ LIỆU" title={`Xóa sạch ${meta.title}?`} description={`Toàn bộ ${rows.length} bản ghi hiện có sẽ bị xóa để bạn nhập lại file mới. Hành động này không thể hoàn tác.`} confirmLabel="Xóa sạch dữ liệu" danger onConfirm={confirmClearAll} onClose={() => setClearing(false)} />}
    {pendingImport && <div className="modal-backdrop"><section className="modal import-preview" role="dialog" aria-modal="true" aria-labelledby="import-preview-title"><div className="modal-head"><h2 id="import-preview-title">Kiểm tra trước khi nhập</h2><button aria-label="Đóng xem trước" onClick={() => setPendingImport(null)}>×</button></div><p><b>{pendingImport.source}</b></p><p>Kỳ dữ liệu: <b>{periodLabel(pendingImport.period)}</b></p><dl><div><dt>Dòng trong file mới</dt><dd>{pendingImport.incoming.length}</dd></div><div><dt>Dòng cũ được thay thế</dt><dd>{pendingImport.replaced.length}</dd></div><div><dt>Dòng cũ được giữ lại</dt><dd>{pendingImport.preserved.length}</dd></div></dl><p>Khoảng ngày trong file được ưu tiên khi nhận diện được. Kiểm tra đúng website và bộ lọc nguồn trước khi nhập.</p><div className="modal-actions"><button className="secondary" onClick={onBackup}>Tải backup toàn bộ workspace</button><button className="secondary" onClick={() => setPendingImport(null)}>Hủy</button><button className="primary" onClick={confirmImport}>Nhập dữ liệu kỳ này</button></div></section></div>}
  </>;
}

function DateFilterBar({ preset, from, to, onPreset, onFrom, onTo }: { preset: string; from: string; to: string; onPreset: (value: string) => void; onFrom: (value: string) => void; onTo: (value: string) => void }) {
  const options = [["all", "Tất cả"], ["today", "Hôm nay"], ["7days", "7 ngày qua"], ["30days", "30 ngày qua"], ["previousMonth", "Tháng trước"], ["custom", "Tùy chỉnh"]];
  return <div className="date-filter-bar"><div className="date-filter-options">{options.map(([value, label]) => <button type="button" key={value} className={preset === value ? "active" : ""} onClick={() => onPreset(value)}>{label}</button>)}</div>{preset === "custom" && <div className="custom-date-range"><label><span>Từ ngày</span><input type="date" value={from} onChange={event => onFrom(event.target.value)} /></label><span className="date-range-separator">→</span><label><span>Đến ngày</span><input type="date" value={to} min={from || undefined} onChange={event => onTo(event.target.value)} /></label></div>}</div>;
}

function SimpleTable({ rows, columns, actions, showIndex = false, indexOffset = 0 }: { rows: Row[]; columns: string[]; actions?: (row: Row) => ReactNode; showIndex?: boolean; indexOffset?: number }) {
  const labels: Record<string, string> = { sourceLabel: "Nguồn", occurredDisplay: "Ngày phát sinh", ...Object.values(fields).flat().reduce((map, field) => ({ ...map, [field.key]: field.label }), {}) };
  rows = rows.map(row => row.amount == null ? row : { ...row, amount: formatCurrency(row.amount) });
  const formatCell = (column: string, value: unknown, row: Row) => {
    if (value == null || value === "") return "—";
    if (column === "completedAt") return formatDateTime(value);
    if (column === "page" && row.channel === "Tổng quan") return "Toàn bộ website";
    if (typeof value === "number") {
      if (value === 0 && (column === "sessions" || column === "users" || column === "newUsers") && (row.channel === "Trang xem nhiều" || Boolean(row.page))) {
        return "—";
      }
      if (value === 0 && column === "views" && row.channel !== "Trang xem nhiều" && row.channel !== "Tổng quan") {
        return "—";
      }
      if (["views", "sessions", "users", "newUsers", "engagedSessions", "conversions", "clicks", "impressions"].includes(column)) {
        return value.toLocaleString("vi-VN");
      }
    }
    return String(value);
  };
  return <div className="table-wrap"><table><thead><tr>{showIndex && <th>STT</th>}{columns.map(column => <th key={column}>{labels[column] || column}</th>)}{actions && <th>Thao tác</th>}</tr></thead><tbody>{rows.length ? rows.map((row, rowIndex) => <tr key={row.id}>{showIndex && <td className="row-number">{indexOffset + rowIndex + 1}</td>}{columns.map(column => <td key={column}>{typeof row[column] === "boolean" ? <span className={row[column] ? "check yes" : "check no"}>{row[column] ? "✓" : "×"}</span> : ["status", "priority", "severity", "verified", "indexed"].includes(column) ? <Badge value={String(row[column] ?? "")} /> : column === "score" || column === "impact" ? <strong className="score-value">{String(row[column] ?? 0)}</strong> : <span className={column === columns[0] ? "cell-main" : ""}>{formatCell(column, row[column], row)}</span>}</td>)}{actions && <td><div className="row-actions">{actions(row)}</div></td>}</tr>) : <tr><td colSpan={columns.length + (showIndex ? 1 : 0) + (actions ? 1 : 0)}><EmptyState title="Chưa có dữ liệu" hint="Bấm “Thêm bản ghi” hoặc nhập CSV để bắt đầu." /></td></tr>}</tbody></table></div>;
}

function ContentPlanTable({ rows, actions }: { rows: Row[]; actions: (row: Row) => ReactNode }) {
  return <div className="table-wrap content-plan-table"><table><thead><tr><th>Tiêu đề & bài viết</th><th>Từ khóa</th><th>Lịch đăng</th><th>Loại bài</th><th>Trạng thái</th><th>Ghi chú</th><th>Thao tác</th></tr></thead><tbody>{rows.length ? rows.map(row => {
    const primaryKeywords = keywordItems(row.keyword);
    const secondaryKeywords = keywordItems(row.secondary);
    const keywords = [...primaryKeywords.map(value => ({ value, type: "primary" })), ...secondaryKeywords.map(value => ({ value, type: "secondary" }))];
    const rawUrl = String(row.url || "").trim();
    const articleUrl = rawUrl && !rawUrl.startsWith("/") && !rawUrl.startsWith("http://") && !rawUrl.startsWith("https://") ? `https://${rawUrl}` : rawUrl;
    const topic = String(row.topic || "—");
    const notes = String(row.notes || "").trim();
    return <tr key={row.id}><td><div className="content-title-cell"><strong title={topic}>{topic}</strong>{articleUrl ? <a className="content-article-link" href={articleUrl} target="_blank" rel="noreferrer">Mở bài viết ↗</a> : <span className="content-empty-link">Chưa có link bài viết</span>}</div></td><td><div className="keyword-list">{keywords.length ? keywords.map(({ value, type }, index) => <span className={`keyword-chip ${type}`} key={`${type}-${value}-${index}`} title={value}>{value}</span>) : <span className="content-empty">Chưa có từ khóa</span>}</div></td><td><div className="content-publish"><strong>{row.publishDate ? formatDateTime(row.publishDate) : "Chưa hẹn đăng"}</strong><span>{String(row.owner || "Chưa gán người đăng")}</span></div></td><td><span className={`content-type ${String(row.pillar || "").toLowerCase()}`}>{String(row.pillar || "—")}</span></td><td><Badge value={String(row.status || "")} /></td><td><p className="content-note" title={notes}>{notes || "—"}</p></td><td><div className="row-actions">{actions(row)}</div></td></tr>;
  }) : <tr><td colSpan={7}><EmptyState title="Chưa có nội dung" hint="Bấm “Thêm bản ghi” để lên kế hoạch bài viết đầu tiên." /></td></tr>}</tbody></table></div>;
}

function Badge({ value }: { value: string }) {
  const lower = value.trim().toLowerCase();
  const tone = ["critical", "high", "error", "lost", "removed", "risk", "cancelled", "not indexed", "crawled - not indexed", "discovered - not indexed", "inactive"].some(item => lower === item)
    ? "bad"
    : ["done", "đã xong", "published", "indexed", "live", "verified", "complete", "active"].includes(lower)
      ? "good"
      : ["in progress", "đang làm", "updating", "contacted"].includes(lower)
        ? "progress"
        : ["review", "waiting", "scheduled", "pending check"].includes(lower)
          ? "review"
          : ["medium", "open", "accepted"].includes(lower)
            ? "warn"
            : "neutral";
  return <span className={`badge ${tone}`}>{value || "—"}</span>;
}

function EditorModal({ title, module, row, personnel, defaultOwner, onSave, onClose }: { title: string; module: ModuleKey; row: Row; personnel: Row[]; defaultOwner: string; onSave: (row: Row) => void | Promise<void>; onClose: () => void }) {
  const [draft, setDraft] = useState<Row>(() => ({
    ...row,
    ...Object.fromEntries(fields[module]
      .filter(field => field.type === "select" && row[field.key] == null && field.options?.[0])
      .map(field => [field.key, field.options?.[0]])),
    ...(fields[module].some(field => field.key === "owner") && !row.owner && defaultOwner ? { owner: defaultOwner } : {}),
    ...(module === "tasks" && !row.startDate ? { startDate: today() } : {}),
    ...(module === "worklogs" && !row.occurredAt ? { occurredAt: `${today()}T${new Date().toLocaleTimeString("en-CA", { hour: "2-digit", minute: "2-digit", hour12: false })}` } : {}),
    ...(module === "onpage" && !row.checked ? { checked: today() } : {}),
    ...(module === "personnel" && !row.updated ? { updated: today() } : {})
  }));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const uploadPastedImageFile = async (imageFile: File, fieldKey: string) => {
    setSaving(true); setError("");
    try {
      const formData = new FormData();
      formData.append("file", imageFile, imageFile.name || "pasted-image.png");
      const response = await fetch("/api/cloudinary/upload-from-url", { method: "POST", body: formData });
      const result = await response.json() as { url?: string; error?: string };
      if (!response.ok || !result.url) throw new Error(result.error || "Upload ảnh thất bại.");
      setDraft(current => ({ ...current, [fieldKey]: [String(current[fieldKey] || "").trim(), result.url].filter(Boolean).join("\n") }));
    } catch (pasteError) {
      setError(pasteError instanceof Error ? pasteError.message : "Không thể upload ảnh dán vào.");
    } finally { setSaving(false); }
  };
  useEffect(() => {
    if (!fields[module].some(field => imageAttachmentFields.has(field.key))) return;
    const handlePaste = (event: ClipboardEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLTextAreaElement)) return;
      const fieldKey = target.dataset.imageField;
      if (!fieldKey || !imageAttachmentFields.has(fieldKey)) return;
      const imageFile = Array.from(event.clipboardData?.files || []).find(file => file.type.startsWith("image/"));
      if (!imageFile) return;
      event.preventDefault();
      void uploadPastedImageFile(imageFile, fieldKey);
    };
    window.addEventListener("paste", handlePaste);
    return () => window.removeEventListener("paste", handlePaste);
  }, [module]);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true); setError("");
    try {
      let nextDraft = { ...draft };
      for (const field of fields[module].filter(item => imageAttachmentFields.has(item.key))) {
        if (!String(draft[field.key] || "").trim()) continue;
        const links = String(draft[field.key]).split(/\r?\n/).map(link => link.trim()).filter(Boolean);
        const uploadedLinks: string[] = [];
        for (const imageUrl of links) {
          if (imageUrl.includes("res.cloudinary.com/")) { uploadedLinks.push(imageUrl); continue; }
          const response = await fetch("/api/cloudinary/upload-from-url", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ imageUrl }) });
          const result = await response.json() as { url?: string; error?: string };
          if (!response.ok || !result.url) throw new Error(result.error || "Upload ảnh thất bại.");
          uploadedLinks.push(result.url);
        }
        nextDraft = { ...nextDraft, [field.key]: uploadedLinks.join("\n") };
      }
      await onSave(nextDraft);
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : "Không thể lưu bản ghi.");
    } finally { setSaving(false); }
  };
  return <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !saving) onClose(); }}><form className="modal" onSubmit={submit}><div className="modal-head"><div><p className="eyebrow">DATA EDITOR</p><h2>{title}</h2></div><button type="button" disabled={saving} onClick={onClose}>×</button></div><div className="form-grid">{fields[module].map(field => <label key={field.key} className={field.type === "textarea" ? "wide" : ""}>{field.type === "checkbox" ? <span className="checkbox-label"><input type="checkbox" checked={Boolean(draft[field.key])} onChange={event => setDraft({ ...draft, [field.key]: event.target.checked })} /> {field.label}</span> : <><span>{field.label}{field.required && " *"}</span>{field.key === "owner" ? <select value={String(draft[field.key] ?? "")} onChange={event => setDraft({ ...draft, [field.key]: event.target.value })}><option value="">Chưa gán</option>{personnel.filter(person => String(person.status || "Active") !== "Inactive").map(person => <option key={person.id} value={String(person.name)}>{String(person.name)}{person.role ? ` — ${person.role}` : ""}</option>)}</select> : field.type === "select" ? <select required={field.required} value={String(draft[field.key] ?? field.options?.[0] ?? "")} onChange={event => setDraft({ ...draft, [field.key]: event.target.value })}>{field.options?.map(option => <option key={option}>{option}</option>)}</select> : field.type === "textarea" ? <textarea required={field.required} data-image-field={imageAttachmentFields.has(field.key) ? field.key : undefined} placeholder={imageAttachmentFields.has(field.key) ? "Dán ảnh chụp màn hình hoặc link ảnh, mỗi dòng một ảnh" : module === "content" && (field.key === "keyword" || field.key === "secondary") ? "Mỗi từ khóa một dòng" : undefined} value={String(draft[field.key] ?? "")} onChange={event => setDraft({ ...draft, [field.key]: event.target.value })} /> : <input required={field.required} type={field.type || "text"} step={field.type === "number" ? "any" : undefined} value={String(draft[field.key] ?? "")} onChange={event => setDraft({ ...draft, [field.key]: field.type === "number" ? Number(event.target.value) : event.target.value })} />}</>}</label>)}</div>{error && <p className="form-error">{error}</p>}<div className="modal-actions"><button type="button" className="secondary" disabled={saving} onClick={onClose}>Hủy</button><button className="primary" disabled={saving} type="submit">{saving ? "Đang tải ảnh..." : "Lưu dữ liệu"}</button></div></form></div>;
}

function DetailModal({ title, module, row, onOpenGallery, onClose }: { title: string; module: ModuleKey; row: Row; onOpenGallery: (images: string[], index: number, title: string) => void; onClose: () => void }) {
  const moduleFields = fields[module];
  useEffect(() => {
    const imageFields = moduleFields.map((field, index) => ({ field, index })).filter(({ field }) => imageAttachmentFields.has(field.key));
    if (!imageFields.length) return;
    const timer = window.setTimeout(() => {
      imageFields.forEach(({ field, index: fieldIndex }) => {
        const item = document.querySelectorAll(".detail-modal .detail-item")[fieldIndex];
        const links = imageLinks(row[field.key]);
        if (!item || !links.length || item.querySelector("img")) return;
        const strong = item.querySelector("strong"); if (strong) strong.remove();
        const wrapper = document.createElement("div"); wrapper.className = "detail-attachment-album";
        links.forEach((link, index) => { const button = document.createElement("button"); button.type = "button"; button.title = `Xem ${field.label.toLowerCase()}`; button.addEventListener("click", () => onOpenGallery(links, index, field.label)); const image = document.createElement("img"); image.src = link; image.alt = `${field.label} ${index + 1}`; image.loading = "lazy"; button.appendChild(image); wrapper.appendChild(button); });
        item.appendChild(wrapper);
      });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [moduleFields, onOpenGallery, row]);
  return <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}><section className="modal detail-modal"><div className="modal-head"><div><p className="eyebrow">VIEW DETAILS</p><h2>{title}</h2></div><button type="button" onClick={onClose}>×</button></div><div className="detail-grid">{moduleFields.map(field => <div className="detail-item" key={field.key}><span>{field.label}</span><strong>{typeof row[field.key] === "boolean" ? (row[field.key] ? "Có" : "Không") : field.key === "completedAt" ? formatDateTime(row[field.key]) : String(row[field.key] ?? "—")}</strong></div>)}</div><div className="modal-actions"><button type="button" className="primary" onClick={onClose}>Đóng</button></div></section></div>;
}

function GalleryModal({ title, images, initialIndex, onClose }: { title: string; images: string[]; initialIndex: number; onClose: () => void }) {
  const [index, setIndex] = useState(initialIndex);
  const previous = () => setIndex(current => (current - 1 + images.length) % images.length);
  const next = () => setIndex(current => (current + 1) % images.length);
  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); else if (event.key === "ArrowLeft") previous(); else if (event.key === "ArrowRight") next(); };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [images.length, onClose]);
  return <div className="gallery-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}><section className="gallery-modal"><div className="gallery-head"><div><strong>{title}</strong><span>{index + 1} / {images.length}</span></div><button type="button" onClick={onClose} aria-label="Đóng">×</button></div><div className="gallery-stage">{images.length > 1 && <button className="gallery-nav previous" type="button" onClick={previous} aria-label="Ảnh trước">‹</button>}<img src={images[index]} alt={`${title} ${index + 1}`} />{images.length > 1 && <button className="gallery-nav next" type="button" onClick={next} aria-label="Ảnh tiếp theo">›</button>}</div>{images.length > 1 && <div className="gallery-thumbnails">{images.map((image, imageIndex) => <button type="button" className={imageIndex === index ? "active" : ""} key={`${image}-${imageIndex}`} onClick={() => setIndex(imageIndex)}><img src={image} alt={`Xem ảnh ${imageIndex + 1}`} /></button>)}</div>}</section></div>;
}

function ReportWithGsc({ data, settings }: { data: AppData; settings: SiteSettings }) {
  const firstDay = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, "0")}-01`;
  const [from, setFrom] = useState(firstDay);
  const [to, setTo] = useState(today());
  const inRange = (value: unknown) => { const date = String(value || ""); return Boolean(date && date >= from && date <= to); };
  const logs = data.worklogs.filter(row => inRange(row.date));
  const tasks = data.tasks.filter(row => row.status === "Done" && inRange(row.completedDate || row.startDate));
  const content = data.content.filter(row => inRange(row.publishDate));
  const audits = data.audits.filter(row => inRange(row.completed || row.found || row.due));
  const indexing = data.indexing.filter(row => inRange(row.checked || row.submitted));
  const backlinks = data.backlinks.filter(row => inRange(row.placed || row.checked));
  const rankingRows = data.rankings.filter(row => inRange(row.date));
  const rankings = gscKeywordRows(rankingRows);
  const searchStats = gscStats(rankingRows);
  const { clicks, impressions, ctr, position: avgPosition } = searchStats;
  const top3 = rankings.filter(row => Number(row.position) <= 3).length;
  const top10 = rankings.filter(row => Number(row.position) <= 10).length;
  const top20 = rankings.filter(row => Number(row.position) <= 20).length;
  const improved = rankings.filter(row => Number(row.position) < Number(row.previous)).length;
  const hours = logs.reduce((sum, row) => sum + Number(row.hours || 0), 0);
  const topQueries = [...rankings]
    .filter(row => Number(row.clicks || 0) > 0 || Number(row.impressions || 0) > 0)
    .sort((a, b) => Number(b.clicks || 0) - Number(a.clicks || 0) || Number(b.impressions || 0) - Number(a.impressions || 0))
    .slice(0, 10);
  const pageMap = new Map<string, Row>();
  rankings.forEach(row => { const page = String(row.page || ""); const current = pageMap.get(page) || { id: uid("PAGE"), page, clicks: 0, impressions: 0, position: 0, ctr: 0 }; current.clicks = Number(current.clicks) + Number(row.clicks || 0); current.impressions = Number(current.impressions) + Number(row.impressions || 0); current.position = Number(row.position || 0); current.ctr = Number(current.impressions) ? Number(current.clicks) / Number(current.impressions) * 100 : 0; pageMap.set(page, current); });
  const topPages = [...pageMap.values()].sort((a, b) => Number(b.clicks || 0) - Number(a.clicks || 0)).slice(0, 10);
  const metricRows = [["GSC Clicks", clicks.toLocaleString()], ["GSC Impressions", impressions.toLocaleString()], ["GSC CTR", `${ctr.toFixed(2)}%`], ["Vị trí trung bình", avgPosition ? avgPosition.toFixed(1) : "—"], ["Keyword Top 3", top3], ["Keyword Top 10", top10], ["Keyword Top 20", top20], ["Keyword tăng hạng", improved], ["Task hoàn thành", tasks.length], ["Giờ làm việc", `${hours}h`], ["Bài đã đăng", content.filter(row => row.status === "Published").length], ["Audit đã xử lý", audits.filter(row => row.status === "Done").length]];
  const exportReport = () => { const rows = [["Báo cáo SEO", settings.name, from, to], ...metricRows, ["Top keyword", "Page", "Position", "Clicks", "Impressions", "CTR"], ...topQueries.map(row => [row.keyword, row.page, row.position, row.clicks, row.impressions, row.ctr])]; downloadFile(`bao-cao-seo-${from}-${to}.csv`, "\uFEFF" + rows.map(row => row.map(csvEscape).join(",")).join("\n"), "text/csv;charset=utf-8"); };
  return <><section className="page-heading print-hide"><div><p className="eyebrow">PERFORMANCE REPORTING + SEARCH CONSOLE</p><h2>Báo cáo SEO chi tiết</h2><p className="muted">Công việc vận hành và chỉ số Google Search Console trong cùng một khoảng thời gian.</p></div><div className="button-row"><button className="secondary" onClick={exportReport}>Xuất CSV</button><button className="primary" onClick={() => window.print()}>In / Lưu PDF</button></div></section><div className="report-filter panel print-hide"><div><label>Từ ngày<input type="date" value={from} onChange={event => setFrom(event.target.value)} /></label><label>Đến ngày<input type="date" value={to} onChange={event => setTo(event.target.value)} /></label></div><div className="quick-ranges"><button onClick={() => { setFrom(today()); setTo(today()); }}>Hôm nay</button><button onClick={() => { const date = new Date(); date.setDate(date.getDate() - 6); setFrom(date.toISOString().slice(0, 10)); setTo(today()); }}>7 ngày</button><button onClick={() => { setFrom(firstDay); setTo(today()); }}>Tháng này</button></div><span className="range-label">Đang xem: <b>{from}</b> → <b>{to}</b></span></div><div className="report-title"><h2>Báo cáo SEO — {settings.name}</h2><p>{from} → {to} · {settings.domain}</p></div><div className="report-grid">{metricRows.map(([label, value]) => <div className="report-card" key={String(label)}><span>{label}</span><strong>{value}</strong></div>)}</div><section className="report-detail-grid"><div className="panel"><div className="panel-title"><h3>Google Search Console</h3><span className="range-label">{rankings.length} dòng dữ liệu</span></div><div className="gsc-summary"><div><span>Clicks</span><b>{clicks.toLocaleString()}</b></div><div><span>Impressions</span><b>{impressions.toLocaleString()}</b></div><div><span>CTR</span><b>{ctr.toFixed(2)}%</b></div><div><span>Vị trí TB</span><b>{avgPosition ? avgPosition.toFixed(1) : "—"}</b></div></div><h4>Top từ khóa theo clicks</h4><SimpleTable rows={topQueries} columns={["keyword", "page", "position", "clicks", "impressions", "ctr"]} /></div><div className="panel"><div className="panel-title"><h3>Landing page hiệu suất cao</h3><span className="range-label">Xếp theo clicks</span></div><SimpleTable rows={topPages} columns={["page", "clicks", "impressions", "position", "ctr"]} /></div></section><section className="report-detail-grid"><div className="panel"><div className="panel-title"><h3>Nhật ký công việc ({logs.length})</h3><span className="range-label">{hours} giờ</span></div><SimpleTable rows={logs} columns={["date", "taskId", "group", "completedAt", "hours", "result"]} /></div><div className="panel"><div className="panel-title"><h3>Task, content, audit</h3></div><SimpleTable rows={[...tasks.map(row => ({ ...row, recordType: "Task" })), ...content.map(row => ({ ...row, recordType: "Content" })), ...audits.map(row => ({ ...row, recordType: "Audit" }))]} columns={["recordType", "title", "topic", "issue", "status", "startDate", "due"]} /></div></section><section className="report-detail-grid"><div className="panel"><div className="panel-title"><h3>Index tracking</h3></div><SimpleTable rows={indexing} columns={["url", "type", "status", "checked", "next", "priority"]} /></div><div className="panel"><div className="panel-title"><h3>Backlink triển khai</h3></div><SimpleTable rows={backlinks} columns={["domain", "targetUrl", "anchor", "status", "placed", "score"]} /></div></section></>;
}

function DetailedReports({ data, settings }: { data: AppData; settings: SiteSettings }) {
  const firstDay = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, "0")}-01`;
  const [from, setFrom] = useState(firstDay);
  const [to, setTo] = useState(today());
  const inRange = (value: unknown) => { const date = String(value || ""); return Boolean(date && date >= from && date <= to); };
  const tasks = data.tasks.filter(row => row.status === "Done" && inRange(row.completedDate || row.startDate));
  const logs = data.worklogs.filter(row => inRange(row.date));
  const content = data.content.filter(row => inRange(row.publishDate));
  const audits = data.audits.filter(row => inRange(row.completed || row.found || row.due));
  const indexRows = data.indexing.filter(row => inRange(row.checked || row.submitted));
  const backlinks = data.backlinks.filter(row => inRange(row.placed || row.checked));
  const rankingRows = data.rankings.filter(row => inRange(row.date));
  const rankings = gscKeywordRows(rankingRows);
  const searchStats = gscStats(rankingRows);
  const { clicks: gscClicks, impressions: gscImpressions, ctr: gscCtr, position: gscPosition } = searchStats;
  const top3 = rankings.filter(row => Number(row.position) <= 3).length;
  const top10 = rankings.filter(row => Number(row.position) <= 10).length;
  const top20 = rankings.filter(row => Number(row.position) <= 20).length;
  const improved = rankings.filter(row => Number(row.position) < Number(row.previous)).length;
  const topQueries = [...rankings]
    .filter(row => Number(row.clicks || 0) > 0 || Number(row.impressions || 0) > 0)
    .sort((a, b) => Number(b.clicks || 0) - Number(a.clicks || 0) || Number(b.impressions || 0) - Number(a.impressions || 0))
    .slice(0, 10);
  const pageMap = new Map<string, Row>();
  rankings.forEach(row => { const key = String(row.page || ""); const current = pageMap.get(key) || { id: uid("PAGE"), page: key, clicks: 0, impressions: 0, position: 0, ctr: 0 }; current.clicks = Number(current.clicks || 0) + Number(row.clicks || 0); current.impressions = Number(current.impressions || 0) + Number(row.impressions || 0); current.position = Number(row.position || 0); current.ctr = Number(current.impressions) ? Number(current.clicks) / Number(current.impressions) * 100 : 0; pageMap.set(key, current); });
  const topPages = [...pageMap.values()].sort((a, b) => Number(b.clicks || 0) - Number(a.clicks || 0)).slice(0, 10);
  const hours = logs.reduce((sum, row) => sum + Number(row.hours || 0), 0);
  const estimated = tasks.reduce((sum, row) => sum + Number(row.estimated || 0), 0);
  const actual = tasks.reduce((sum, row) => sum + Number(row.actual || 0), 0) + hours;
  const withCompletionDate = tasks.filter(row => row.completedDate).length;
  const taskCountInRange = data.tasks.filter(row => inRange(row.completedDate || row.startDate)).length;
  const completion = taskCountInRange ? Math.round(tasks.length / taskCountInRange * 100) : 0;
  const metrics = [
    ["Đầu việc hoàn thành", tasks.length], ["Giờ đã làm", `${hours}h`], ["Bài đã đăng", content.filter(row => row.status === "Published").length], ["Audit đã xử lý", audits.filter(row => row.status === "Done").length],
    ["Tỷ lệ hoàn thành", `${completion}%`], ["Có ngày hoàn thành", `${withCompletionDate}/${tasks.length}`], ["URL đã kiểm tra", indexRows.length], ["Backlink triển khai", backlinks.length],
    ["GSC Clicks", gscClicks.toLocaleString()], ["GSC Impressions", gscImpressions.toLocaleString()], ["GSC CTR", `${gscCtr.toFixed(2)}%`], ["Vị trí trung bình", gscPosition ? gscPosition.toFixed(1) : "—"],
    ["Keyword Top 3", top3], ["Keyword Top 10", top10], ["Keyword Top 20", top20], ["Keyword tăng hạng", improved],
  ];
  const exportReport = () => {
    const sections = [
      ["BÁO CÁO SEO", settings.name, `${from} đến ${to}`],
      ["CHỈ SỐ", ...metrics.flatMap(([label, value]) => [label, value])],
      ["NHẬT KÝ CÔNG VIỆC", "Ngày phát sinh", "Task", "Nhóm", "Thời gian hoàn thành", "Số giờ", "Kết quả"],
      ...logs.map(row => [row.date, row.taskId, row.group, formatDateTime(row.completedAt), row.hours, row.result]),
      ["TASK HOÀN THÀNH", "Tên task", "Nhóm", "Ngày bắt đầu", "Ngày hoàn thành", "Giờ thực tế", "Kết quả"],
      ...tasks.map(row => [row.title, row.group, row.startDate, row.completedDate, row.actual, row.result]),
    ];
    downloadFile(`bao-cao-seo-${from}-${to}.csv`, "\uFEFF" + sections.map(row => row.map(csvEscape).join(",")).join("\n"), "text/csv;charset=utf-8");
  };
  return <><section className="page-heading print-hide"><div><p className="eyebrow">PERFORMANCE REPORTING</p><h2>Báo cáo theo thời gian</h2><p className="muted">Lọc và xuất chi tiết công việc, thời gian và số liệu trong khoảng mày chọn.</p></div><div className="button-row"><button className="secondary" onClick={exportReport}>Xuất báo cáo CSV</button><button className="primary" onClick={() => window.print()}>In / Lưu PDF</button></div></section><div className="report-filter panel print-hide"><div><label>Từ ngày<input type="date" value={from} onChange={event => setFrom(event.target.value)} /></label><label>Đến ngày<input type="date" value={to} onChange={event => setTo(event.target.value)} /></label></div><div className="quick-ranges"><button onClick={() => { setFrom(today()); setTo(today()); }}>Hôm nay</button><button onClick={() => { const date = new Date(); date.setDate(date.getDate() - 6); setFrom(date.toISOString().slice(0, 10)); setTo(today()); }}>7 ngày</button><button onClick={() => { setFrom(firstDay); setTo(today()); }}>Tháng này</button></div><span className="range-label">Đang xem: <b>{from}</b> → <b>{to}</b></span></div><div className="report-title"><h2>Báo cáo SEO — {settings.name}</h2><p>{from} → {to} · {settings.domain}</p></div><div className="report-grid">{metrics.map(([label, value]) => <div className="report-card" key={String(label)}><span>{label}</span><strong>{value}</strong></div>)}</div><section className="report-detail-grid"><div className="panel"><div className="panel-title"><h3>Nhật ký đã thực hiện ({logs.length})</h3><span className="range-label">{hours} giờ</span></div><SimpleTable rows={logs} columns={["date", "taskId", "group", "completedAt", "hours", "result"]} /></div><div className="panel"><div className="panel-title"><h3>Task hoàn thành ({tasks.length})</h3><span className="range-label">{actual} giờ thực tế</span></div><SimpleTable rows={tasks} columns={["title", "group", "completedDate", "actual", "result"]} /></div></section><section className="report-detail-grid"><div className="panel"><div className="panel-title"><h3>Nội dung và audit</h3></div><SimpleTable rows={[...content.map(row => ({ ...row, recordType: "Content" })), ...audits.map(row => ({ ...row, recordType: "Audit" }))]} columns={["recordType", "topic", "issue", "status", "publishDate", "completed"]} /></div><div className="panel"><div className="panel-title"><h3>Index và off-page</h3></div><SimpleTable rows={[...indexRows.map(row => ({ ...row, recordType: "Index" })), ...backlinks.map(row => ({ ...row, recordType: "Backlink" }))]} columns={["recordType", "url", "domain", "status", "checked", "placed"]} /></div></section></>;
}

function Reports({ data, settings }: { data: AppData; settings: SiteSettings }) {
  const done = data.tasks.filter(row => row.status === "Done").length;
  const completion = data.tasks.length ? Math.round(done / data.tasks.length * 100) : 0;
  const withCompletionDate = data.tasks.filter(row => row.status === "Done" && row.completedDate).length;
  const { clicks, impressions } = gscStats(data.rankings);
  const stats = [
    ["Bài đã đăng", data.content.filter(row => row.status === "Published").length], ["Task hoàn thành", done], ["Tỷ lệ hoàn thành", `${completion}%`], ["Có ngày hoàn thành", `${withCompletionDate}/${done}`],
    ["URL đã audit", data.audits.length], ["Lỗi đã xử lý", data.audits.filter(row => row.status === "Done").length], ["Backlink live", data.backlinks.filter(row => row.status === "Live").length], ["Entity đã tạo", data.entities.length],
    ["URL đã index", data.indexing.filter(row => row.status === "Indexed").length], ["Giờ làm việc", `${data.worklogs.reduce((sum, row) => sum + Number(row.hours || 0), 0)}h`], ["Organic clicks", clicks], ["Impressions", impressions.toLocaleString()],
  ];
  const exportSummary = () => downloadFile(`bao-cao-seo-${today()}.csv`, "\uFEFF" + stats.map(row => row.map(csvEscape).join(",")).join("\n"), "text/csv;charset=utf-8");
  return <><section className="page-heading print-hide"><div><p className="eyebrow">PERFORMANCE REPORTING</p><h2>Báo cáo KPI</h2><p className="muted">Tổng hợp dữ liệu vận hành và hiệu suất SEO.</p></div><div className="button-row"><button className="secondary" onClick={exportSummary}>Xuất CSV</button><button className="primary" onClick={() => window.print()}>In / Lưu PDF</button></div></section><div className="report-title"><h2>Báo cáo SEO — {settings.name}</h2><p>{today()} · {settings.domain}</p></div><div className="report-grid">{stats.map(([label, value]) => <div className="report-card" key={String(label)}><span>{label}</span><strong>{value}</strong></div>)}</div><div className="panel"><h3>Nhận định tự động</h3><p className="report-copy">Tỷ lệ hoàn thành công việc hiện ở mức {completion}%. Có {data.indexing.filter(row => row.status !== "Indexed").length} URL chưa index và {data.audits.filter(row => ["High", "Critical"].includes(String(row.severity)) && row.status !== "Done").length} lỗi ưu tiên cao cần xử lý. Tổng dữ liệu Search Performance ghi nhận {clicks.toLocaleString()} clicks trên {impressions.toLocaleString()} impressions.</p></div></>;
}

function Settings({ data, setData, settings, setSettings, notify, requestConfirm }: { data: AppData; setData: (data: AppData) => void; settings: SiteSettings; setSettings: (settings: SiteSettings) => void; notify: (message: string) => void; requestConfirm: (config: ConfirmConfig) => void }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const backup = () => downloadFile(`seo-backup-${today()}.json`, JSON.stringify({ version: 2, settings, data }, null, 2), "application/json");
  const restore = async (event: ChangeEvent<HTMLInputElement>) => { const file = event.target.files?.[0]; if (!file) return; try { const parsed = JSON.parse(await file.text()); setData(ensureUniqueIds({ ...seedData, ...parsed.data })); if (parsed.settings) setSettings({ ...defaultSettings, ...parsed.settings }); notify("Khôi phục dữ liệu thành công"); } catch { notify("File backup không hợp lệ"); } event.target.value = ""; };
  const reset = () => requestConfirm({ eyebrow: "KHÔI PHỤC DỮ LIỆU", title: "Khôi phục workspace ban đầu?", description: "Toàn bộ dữ liệu hiện tại sẽ được thay bằng dữ liệu mẫu. Hãy tải file backup trước nếu cần giữ lại thông tin.", confirmLabel: "Khôi phục dữ liệu", danger: true, onConfirm: () => { setData(seedData); setSettings(defaultSettings); notify("Đã khôi phục workspace ban đầu"); } });
  const askNotification = async () => { if (!("Notification" in window)) return notify("Trình duyệt không hỗ trợ thông báo"); const result = await Notification.requestPermission(); notify(result === "granted" ? "Đã bật thông báo" : "Chưa được cấp quyền thông báo"); };
  return <><section className="page-heading"><div><p className="eyebrow">WORKSPACE CONFIGURATION</p><h2>Cài đặt & dữ liệu</h2><p className="muted">Quản lý thông tin website, thông báo và sao lưu dữ liệu.</p></div></section><div className="settings-grid"><div className="panel settings-form"><h3>Thông tin website</h3>{(["name", "domain", "owner", "email", "timezone"] as const).map(key => <label key={key}><span>{{ name: "Tên website", domain: "Domain", owner: "Người phụ trách", email: "Email báo cáo", timezone: "Múi giờ" }[key]}</span><input value={settings[key]} onChange={event => setSettings({ ...settings, [key]: event.target.value })} /></label>)}<p className="save-note">Mọi thay đổi được tự động lưu.</p></div><div className="panel"><h3>Tiện ích dữ liệu</h3><div className="settings-actions"><button className="secondary" onClick={backup}>Tải file backup JSON</button><button className="secondary" onClick={() => fileRef.current?.click()}>Khôi phục từ backup</button><input ref={fileRef} hidden type="file" accept=".json" onChange={restore} /><button className="secondary" onClick={askNotification}>Bật thông báo trình duyệt</button><button className="danger-button" onClick={reset}>Khôi phục dữ liệu ban đầu</button></div><div className="storage-status"><span>●</span><div><b>Local Workspace</b><small>{Object.values(data).reduce((sum, rows) => sum + rows.length, 0)} bản ghi · tự động lưu · có backup/restore</small></div></div><p className="integration-note">Khi cấu hình Supabase, dữ liệu có thể đồng bộ nhiều thiết bị và phân quyền người dùng. Bản local hiện tại vẫn dùng đầy đủ trên một trình duyệt.</p></div></div></>;
}
