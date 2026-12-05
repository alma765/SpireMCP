#!/usr/bin/env node
// Spire Systems read-only MCP connector (Spire API v2).
// Only HTTP GET requests are ever sent to Spire.
import https from "node:https";
import http from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const BASE = (process.env.SPIRE_URL || "https://localhost:10880").replace(/\/+$/, "");
const USER = process.env.SPIRE_USERNAME || "";
const PASS = process.env.SPIRE_PASSWORD || "";
const DEFAULT_COMPANY = process.env.SPIRE_COMPANY || "";
// Spire servers usually use a self-signed certificate; allow it unless told otherwise.
const ALLOW_SELF_SIGNED = !/^(false|0|no)$/i.test(process.env.SPIRE_ALLOW_SELF_SIGNED || "true");
const MAX_CHARS = 60000;

function spireGet(path, params = {}) {
  const url = new URL(`${BASE}/api/v2/${path.replace(/^\/+/, "")}`);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    url.searchParams.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
  }
  const lib = url.protocol === "http:" ? http : https;
  const auth = Buffer.from(`${USER}:${PASS}`).toString("base64");
  return new Promise((resolve, reject) => {
    const req = lib.request(
      url,
      {
        method: "GET",
        headers: { Authorization: `Basic ${auth}`, Accept: "application/json" },
        rejectUnauthorized: !ALLOW_SELF_SIGNED,
        timeout: 30000,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => {
          if (res.statusCode >= 400) {
            const hint =
              res.statusCode === 401 ? " (check the Spire username/password and that the user has API access)" :
              res.statusCode === 404 ? " (check the company name and the path)" : "";
            return reject(new Error(`Spire returned HTTP ${res.statusCode}${hint}: ${body.slice(0, 500)}`));
          }
          try { resolve(JSON.parse(body)); } catch { resolve(body); }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error(`Timed out reaching Spire at ${BASE}`)));
    req.on("error", (e) => reject(new Error(`Could not reach Spire at ${BASE}: ${e.message}`)));
    req.end();
  });
}

function out(data) {
  let text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  if (text.length > MAX_CHARS) {
    text = text.slice(0, MAX_CHARS) + `\n\n[truncated — narrow the search with q/filter or use a smaller limit / higher start]`;
  }
  return { content: [{ type: "text", text }] };
}

function fail(e) {
  return { content: [{ type: "text", text: String(e.message || e) }], isError: true };
}

function company(c) {
  const name = c || DEFAULT_COMPANY;
  if (!name) throw new Error("No company given. Call spire_list_companies and pass one of the company names.");
  return encodeURIComponent(name);
}

const listArgs = {
  company: z.string().optional().describe("Spire company (database) name. Defaults to the configured company."),
  q: z.string().optional().describe("Free-text search, e.g. a name, number or part no."),
  filter: z.record(z.any()).optional().describe('Spire filter object, e.g. {"status":"O"} or {"orderDate":{"$gte":"2026-01-01"}}'),
  sort: z.string().optional().describe("Field to sort by; prefix with - for descending, e.g. -orderDate"),
  fields: z.string().optional().describe("Comma-separated fields to return, to keep results small"),
  start: z.number().int().min(0).optional().describe("Offset of first record (default 0)"),
  limit: z.number().int().min(1).max(1000).optional().describe("Number of records (default 25, max 1000)"),
};

const server = new McpServer({ name: "spire", version: "1.0.0" });

server.tool("spire_list_companies", "List the company databases on the Spire server.", {}, async () => {
  try { return out(await spireGet("companies/")); } catch (e) { return fail(e); }
});

const collections = [
  ["spire_customers", "customers/", "Search or list customers (accounts receivable)."],
  ["spire_vendors", "vendors/", "Search or list vendors (suppliers)."],
  ["spire_inventory_items", "inventory/items/", "Search or list inventory items, with stock levels and pricing."],
  ["spire_sales_orders", "sales/orders/", "Search or list open sales orders."],
  ["spire_sales_history", "sales/history/", "Search or list invoiced / historical sales orders."],
  ["spire_purchase_orders", "purchasing/orders/", "Search or list purchase orders."],
];

for (const [name, path, desc] of collections) {
  server.tool(name, `${desc} Read-only.`, listArgs, async (a) => {
    try {
      return out(await spireGet(`companies/${company(a.company)}/${path}`, {
        q: a.q, filter: a.filter, sort: a.sort, fields: a.fields,
        start: a.start ?? 0, limit: a.limit ?? 25,
      }));
    } catch (e) { return fail(e); }
  });
}

server.tool(
  "spire_get_record",
  "Get one record by its Spire id, e.g. collection 'customers', 'inventory/items', 'sales/orders', 'sales/history', 'purchasing/orders', 'vendors'.",
  {
    company: listArgs.company,
    collection: z.string().describe("Collection path, e.g. sales/orders"),
    id: z.union([z.string(), z.number()]).describe("Record id (the numeric 'id' field)"),
  },
  async (a) => {
    try {
      return out(await spireGet(`companies/${company(a.company)}/${a.collection.replace(/^\/+|\/+$/g, "")}/${encodeURIComponent(a.id)}`));
    } catch (e) { return fail(e); }
  }
);

// ---------- Financial statements (income statement + balance sheet) ----------
const YEAR_KEY = { L: "lastYear", T: "thisYear", N: "nextYear" };
const num = (x) => Number(x) || 0;
const sumTo = (arr, n) => (arr || []).slice(0, n).reduce((s, x) => s + num(x), 0);
const fmt = (x) => (Math.abs(x) < 0.005 ? "0" : x.toLocaleString("en-CA", { minimumFractionDigits: 0, maximumFractionDigits: 0 }));

async function fetchAll(path, fields) {
  const out = [];
  for (let start = 0; ; start += 1000) {
    const page = await spireGet(path, { start, limit: 1000, fields });
    out.push(...(page.records || []));
    if (!page.records || page.records.length < 1000 || out.length >= (page.count ?? 0)) break;
  }
  return out;
}

server.tool(
  "spire_financial_statements",
  "Build an income statement and balance sheet from the Spire general ledger. Income statement covers the fiscal year to date through the period containing as_of (or from start_date, within the same fiscal year). Balance sheet is as at the end of that period. Amounts are from posted GL balances; entries dated after the period are excluded.",
  {
    company: listArgs.company,
    as_of: z.string().optional().describe("Date in the period to report through, YYYY-MM-DD. Defaults to today."),
    start_date: z.string().optional().describe("Optional income statement start date (YYYY-MM-DD) within the same fiscal year. Defaults to fiscal year start."),
    detail: z.boolean().optional().describe("Include account-level lines under each group (default false)"),
  },
  async (a) => {
    try {
      const co = company(a.company);
      const [periods, groups, accounts] = await Promise.all([
        fetchAll(`companies/${co}/gl/periods/`),
        fetchAll(`companies/${co}/gl/groups/`),
        fetchAll(`companies/${co}/gl/accounts/`, "accountNo,name,accountType,groupNo,inactive,openingBalance,lastYear,thisYear,nextYear"),
      ]);
      const asOf = a.as_of || new Date().toISOString().slice(0, 10);
      const inP = (d) => periods.find((p) => p.startDate && p.startDate <= d && d <= p.endDate);
      const endP = inP(asOf);
      if (!endP || !YEAR_KEY[endP.year]) throw new Error(`No open fiscal period in Spire contains ${asOf}.`);
      const yk = YEAR_KEY[endP.year];
      let p0 = 1;
      if (a.start_date) {
        const sp = inP(a.start_date);
        if (!sp || sp.year !== endP.year || sp.period > endP.period) throw new Error("start_date must be in the same fiscal year, on or before as_of.");
        p0 = sp.period;
      }
      const p1 = endP.period;
      const fyPeriods = periods.filter((p) => p.year === endP.year);
      const fyStart = periods.find((p) => p.year === endP.year && p.period === p0).startDate;
      const gName = Object.fromEntries(groups.map((g) => [g.groupNo, g.name]));
      const order = ["L", "T", "N"];

      // natural-sign cumulative balance through end period
      const cum = (r) => {
        let v = num(r.openingBalance);
        for (const y of order) {
          const arr = r[YEAR_KEY[y]];
          if (y === endP.year) { v += sumTo(arr, p1); break; }
          v += sumTo(arr, 13);
        }
        return v;
      };
      const range = (r) => sumTo(r[yk], p1) - sumTo(r[yk], p0 - 1);

      const isGroups = {}, bsGroups = {};
      let unclosed = 0;
      const addTo = (bucket, key, r, v) => {
        bucket[key] ??= { total: 0, lines: [] };
        bucket[key].total += v;
        if (Math.abs(v) >= 0.5) bucket[key].lines.push([`${r.accountNo} ${r.name}`, v]);
      };
      for (const r of accounts) {
        const t = r.accountType;
        if (t === "R" || t === "X") {
          addTo(isGroups, `${t}|${r.groupNo}`, r, range(r));
          unclosed += t === "R" ? cum(r) : -cum(r);
        } else if (t === "A" || t === "L") {
          addTo(bsGroups, `${t}|${r.groupNo}`, r, cum(r));
        }
      }
      const L = [];
      const line = (label, v, ind = 2) => L.push(`${" ".repeat(ind)}${label.padEnd(44 - ind)}${fmt(v).padStart(14)}`);
      const section = (bucket, type, title) => {
        L.push(title);
        let tot = 0;
        for (const k of Object.keys(bucket).filter((k) => k.startsWith(type + "|")).sort()) {
          const g = bucket[k];
          if (Math.abs(g.total) < 0.5 && !g.lines.length) continue;
          line(gName[k.split("|")[1]] || k.split("|")[1], g.total);
          if (a.detail) for (const [n, v] of g.lines) line(n, v, 6);
          tot += g.total;
        }
        return tot;
      };
      L.push(`INCOME STATEMENT — ${decodeURIComponent(co)}`, `${fyStart} to ${endP.endDate} (fiscal year ending ${endP.yearEnd}, periods ${p0}–${p1})`, "");
      const rev = section(isGroups, "R", "Revenue");
      line("Total revenue", rev, 0);
      L.push("");
      const exp = section(isGroups, "X", "Expenses");
      line("Total expenses", exp, 0);
      L.push("");
      line("NET INCOME", rev - exp, 0);
      const gs = isGroups["R|400"]?.total, cogs = isGroups["X|700"]?.total;
      if (gs && cogs !== undefined) L.push(`Gross margin on gross sales: ${(((gs - cogs) / gs) * 100).toFixed(1)}%`);
      L.push("", "", `BALANCE SHEET — as at ${endP.endDate}`, "");
      const assets = section(bsGroups, "A", "Assets");
      line("Total assets", assets, 0);
      L.push("");
      const liab = section(bsGroups, "L", "Liabilities & equity");
      line("Earnings not yet closed to retained earnings", unclosed);
      line("Total liabilities & equity", liab + unclosed, 0);
      const diff = assets - liab - unclosed;
      L.push("", Math.abs(diff) < 0.01 ? "Check: balance sheet balances." : `WARNING: balance sheet is out by ${fmt(diff)}.`);
      const neg = Object.entries(bsGroups).filter(([k, g]) => g.total < -0.5).map(([k]) => gName[k.split("|")[1]]);
      if (neg.length) L.push(`Note: these groups have balances opposite to their normal side (often intercompany or misclassified accounts): ${neg.join(", ")}.`);
      L.push("Note: unaudited, from posted GL balances; month-end and year-end adjustments may not be posted yet.");
      return out(L.join("\n"));
    } catch (e) { return fail(e); }
  }
);

// ---------- Multi-year income statement (handles closed years and closing entries) ----------
async function fetchAllFiltered(path, filter, fields) {
  const out = [];
  for (let start = 0; ; start += 1000) {
    const page = await spireGet(path, { start, limit: 1000, fields, filter });
    out.push(...(page.records || []));
    if (!page.records || page.records.length < 1000 || out.length >= (page.count ?? 0)) break;
  }
  return out;
}

async function incomeByYear(co, years) {
  const [periods, groups, accounts] = await Promise.all([
    fetchAll(`companies/${co}/gl/periods/`),
    fetchAll(`companies/${co}/gl/groups/`),
    fetchAll(`companies/${co}/gl/accounts/`, "accountNo,name,accountType,groupNo,lastYear,thisYear,nextYear"),
  ]);
  const acct = {};
  for (const a of accounts) acct[a.accountNo] ??= a;
  const reAccts = accounts.filter((a) => /retained earnings|current earnings/i.test(a.name)).map((a) => a.accountNo);
  const yearEndOf = {};
  for (const p of periods) if (YEAR_KEY[p.year] && p.yearEnd) yearEndOf[p.year] = p.yearEnd;
  const refEnd = yearEndOf.T || yearEndOf.N || yearEndOf.L;
  const md = refEnd.slice(4);
  const results = {};
  for (const fy of years) {
    const yearEnd = `${fy}${md}`;
    const openKey = Object.keys(yearEndOf).find((k) => yearEndOf[k] === yearEnd);
    const startDate = new Date(Date.UTC(fy - 1, Number(md.slice(1, 3)), 1)).toISOString().slice(0, 10); // month after year-end month, prior year
    const totals = {}; // accountNo -> debit-positive amount
    const add = (no, v) => { totals[no] = (totals[no] || 0) + v; };
    let closingPath, closingFilterBase;
    if (openKey) {
      for (const a of accounts) {
        if (a.accountType !== "R" && a.accountType !== "X") continue;
        const v = sumTo(a[YEAR_KEY[openKey]], 13);
        add(a.accountNo, a.accountType === "R" ? -v : v);
      }
      closingPath = `companies/${co}/gl/transactions/`;
      closingFilterBase = { date: { $gte: startDate, $lte: yearEnd } };
    } else {
      const rows = await fetchAllFiltered(`companies/${co}/gl/history/transactions/`, { yearEnd }, "accountNo,debitAmt,creditAmt");
      if (!rows.length) { results[fy] = null; continue; }
      for (const r of rows) add(r.accountNo, num(r.debitAmt) - num(r.creditAmt));
      closingPath = `companies/${co}/gl/history/transactions/`;
      closingFilterBase = { yearEnd };
    }
    // Remove year-end closing entries: transactions that post to retained/current earnings.
    const closingTrans = new Set();
    for (const re of reAccts) {
      const rows = await fetchAllFiltered(closingPath, { ...closingFilterBase, accountNo: re }, "transNo");
      rows.forEach((r) => closingTrans.add(r.transNo));
    }
    let closingRemoved = 0;
    for (const t of closingTrans) {
      const lines = await fetchAllFiltered(closingPath, { ...closingFilterBase, transNo: t }, "accountNo,debitAmt,creditAmt");
      const touchesPL = lines.some((l) => ["R", "X"].includes(acct[l.accountNo]?.accountType));
      if (!touchesPL) continue;
      for (const l of lines) {
        const ty = acct[l.accountNo]?.accountType;
        if (ty === "R" || ty === "X") { const v = num(l.debitAmt) - num(l.creditAmt); add(l.accountNo, -v); closingRemoved += Math.abs(v); }
      }
    }
    const byGroup = {};
    for (const [no, v] of Object.entries(totals)) {
      const a = acct[no];
      const ty = a?.accountType;
      if (ty !== "R" && ty !== "X") continue;
      const key = `${ty}|${a.groupNo}`;
      byGroup[key] = (byGroup[key] || 0) + (ty === "R" ? -v : v);
    }
    results[fy] = { byGroup, startDate, yearEnd, closingRemoved };
  }
  return { results, gName: Object.fromEntries(groups.map((g) => [g.groupNo, g.name])) };
}

server.tool(
  "spire_income_statement_years",
  "Compare full fiscal-year income statements across several years (including closed prior years), for one company or several companies added together. Year-end closing entries are excluded so each year shows its real activity. Intercompany transactions are not eliminated.",
  {
    companies: z.array(z.string()).optional().describe("Spire company names to add together. Defaults to the configured company."),
    fiscal_years: z.array(z.number().int()).describe("Fiscal years by the calendar year they end in, e.g. [2024, 2025, 2026]"),
  },
  async (a) => {
    try {
      const cos = (a.companies?.length ? a.companies : [DEFAULT_COMPANY]).map((c) => company(c));
      const years = [...a.fiscal_years].sort();
      const agg = {}; let gName = {}; const notes = [];
      for (const co of cos) {
        const r = await incomeByYear(co, years);
        gName = { ...gName, ...r.gName };
        for (const fy of years) {
          const y = r.results[fy];
          if (!y) { notes.push(`${decodeURIComponent(co)}: no ledger data for FY${fy}.`); continue; }
          for (const [k, v] of Object.entries(y.byGroup)) { agg[k] ??= {}; agg[k][fy] = (agg[k][fy] || 0) + v; }
        }
      }
      const W = 14;
      const L = [`INCOME STATEMENT BY FISCAL YEAR — ${cos.map(decodeURIComponent).join(" + ")}`, ""];
      L.push("".padEnd(36) + years.map((y) => `FY${y}`.padStart(W)).join(""));
      const tot = { R: {}, X: {} };
      for (const [type, title] of [["R", "Revenue"], ["X", "Expenses"]]) {
        L.push(title);
        for (const k of Object.keys(agg).filter((k) => k[0] === type).sort()) {
          if (years.every((y) => Math.abs(agg[k][y] || 0) < 0.5)) continue;
          L.push(`  ${(gName[k.split("|")[1]] || k).padEnd(34)}` + years.map((y) => fmt(agg[k][y] || 0).padStart(W)).join(""));
          for (const y of years) tot[type][y] = (tot[type][y] || 0) + (agg[k][y] || 0);
        }
        L.push(`Total ${title.toLowerCase()}`.padEnd(36) + years.map((y) => fmt(tot[type][y] || 0).padStart(W)).join(""), "");
      }
      L.push("NET INCOME".padEnd(36) + years.map((y) => fmt((tot.R[y] || 0) - (tot.X[y] || 0)).padStart(W)).join(""));
      const gm = years.map((y) => { const s = agg["R|400"]?.[y], c = agg["X|700"]?.[y]; return s ? `${(((s - (c || 0)) / s) * 100).toFixed(1)}%` : "-"; });
      L.push("Gross margin on gross sales".padEnd(36) + gm.map((g) => g.padStart(W)).join(""));
      L.push("", ...notes, "Note: unaudited, from Spire GL; year-end closing entries excluded; intercompany not eliminated.");
      return out(L.join("\n"));
    } catch (e) { return fail(e); }
  }
);

server.tool(
  "spire_get",
  "Advanced: GET any Spire API v2 path under /api/v2/ (e.g. 'companies/ACME/gl/accounts/'). Collections end with '/'. Read-only.",
  {
    path: z.string().describe("Path after /api/v2/"),
    params: z.record(z.any()).optional().describe("Query parameters such as q, filter, sort, start, limit"),
  },
  async (a) => {
    try { return out(await spireGet(a.path, a.params || {})); } catch (e) { return fail(e); }
  }
);

await server.connect(new StdioServerTransport());
