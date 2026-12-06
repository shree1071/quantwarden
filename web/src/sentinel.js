import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { probeDomain } from "./probe-engine.js";
import { compareAgainstIndependentEngine } from "./compare.js";

/**
 * Sentinel scheduler: periodic background scans of a watched-domain list.
 *
 * - Scans run on a fixed cadence (every 24h by default, or weekly).
 * - Results are appended to data/sentinel-log.jsonl (one JSON line per scan).
 * - A report can be delivered through Composio (email/slack/webhook via the
 *   user's Composio account) when COMPOSIO_API_KEY is set; otherwise the
 *   report is simply stored and shown in the dashboard.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "..", "..", "data");
const LOG_FILE = path.join(DATA_DIR, "sentinel-log.jsonl");
const CONFIG_FILE = path.join(DATA_DIR, "sentinel-config.json");

const DEFAULT_CONFIG = {
    domains: ["github.com", "cloudflare.com", "nist.gov"],
    intervalHours: 24,
    composeReport: true,
    composioUserId: "quantwarden-sentinel",
};

// ---------------------------------------------------------------- config ---

export function loadConfig() {
    try {
        const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
        return { ...DEFAULT_CONFIG, ...raw };
    } catch {
        return { ...DEFAULT_CONFIG };
    }
}

export function saveConfig(patch) {
    const next = { ...loadConfig(), ...patch };
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2));
    return next;
}

// ------------------------------------------------------------ scan cycle ---

export async function runSentinelScan({ withCrossCheck = true } = {}) {
    const config = loadConfig();
    const startedAt = new Date().toISOString();
    const entries = [];
    for (const domain of config.domains) {
        try {
            const probe = await probeDomain(domain, { ai: false });
            const entry = {
                domain,
                host: probe.host,
                status: probe.status,
                score: probe.readinessScore ?? null,
                hybridSelected: Boolean(probe.hybridSelected),
                leaves: (probe.leafEndpoints || []).map(l => ({
                    host: l.host,
                    reachable: l.reachable !== false,
                    hybridSelected: Boolean(l.hybridSelected),
                })),
                crossCheck: null,
            };
            if (withCrossCheck && probe.status !== "error") {
                try {
                    const cmp = await compareAgainstIndependentEngine(domain, { ai: false });
                    entry.crossCheck = { agreement: cmp.agreement, summary: cmp.summary };
                } catch { /* cross-check is best-effort */ }
            }
            entries.push(entry);
        } catch (err) {
            entries.push({ domain, status: "error", score: null, error: err?.message || String(err) });
        }
    }
    const record = { startedAt, finishedAt: new Date().toISOString(), results: entries };
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, JSON.stringify(record) + "\n");
    return record;
}

export function readScanHistory(limit = 20) {
    try {
        const lines = fs.readFileSync(LOG_FILE, "utf8").trim().split("\n").filter(Boolean);
        return lines.slice(-limit).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).reverse();
    } catch {
        return [];
    }
}

// ------------------------------------------------------------- reporting ---

function renderReportText(record) {
    const lines = [];
    lines.push(`QuantWarden Sentinel Report — ${record.finishedAt}`);
    lines.push("");
    for (const r of record.results) {
        if (r.status === "error") { lines.push(`✕ ${r.domain}: scan failed (${r.error})`); continue; }
        const reachable = r.leaves.filter(l => l.reachable);
        const pqc = reachable.filter(l => l.hybridSelected).length;
        lines.push(`${r.hybridSelected ? "✓" : "✕"} ${r.domain}: score ${r.score}/100 · ${pqc}/${reachable.length} reachable leaves PQC` +
            (r.crossCheck ? ` · cross-engine: ${r.crossCheck.agreement}` : ""));
        for (const l of r.leaves.filter(l => l.reachable && !l.hybridSelected)) {
            lines.push(`    ✕ ${l.host}: classical (HNDL exposure)`);
        }
        for (const l of r.leaves.filter(l => !l.reachable)) {
            lines.push(`    ○ ${l.host}: unreachable (excluded)`);
        }
    }
    return lines.join("\n");
}

/**
 * Deliver a report through Composio using the v3.1 sessions API
 * (backend.composio.dev/api/v3.1) with COMPOSIO_API_KEY:
 *   1. POST /tool_router/session  {"user_id": ...}
 *   2. POST /v3.1/tools/execute/{GMAIL_GMAIL_SEND_EMAIL} with the session-scoped call
 * If no key is set — or the email toolkit isn't connected in the user's
 * Composio account — the report is returned undelivered and shown locally.
 */
export async function composeReport(reportText) {
    const apiKey = process.env.COMPOSIO_API_KEY;
    if (!apiKey) {
        return { delivered: false, reason: "COMPOSIO_API_KEY not set — report stored locally only" };
    }
    const config = loadConfig();
    const base = "https://backend.composio.dev/api/v3.1";
    const headers = { "x-api-key": apiKey, "Content-Type": "application/json" };
    try {
        // 1. Create (or reuse) a tool-router session for the sentinel user.
        const sessRes = await fetch(`${base}/tool_router/session`, {
            method: "POST", headers,
            body: JSON.stringify({ user_id: config.composioUserId }),
        });
        if (!sessRes.ok) {
            const text = await sessRes.text().catch(() => "");
            return { delivered: false, reason: `Composio session failed (${sessRes.status}): ${text.slice(0, 300)}` };
        }
        const session = await sessRes.json();
        const sessionId = session.session_id;

        // 2. Execute the Gmail send tool via the session.
        const tool = config.reportTool || "GMAIL_GMAIL_SEND_EMAIL";
        const execRes = await fetch(`${base}/tools/execute/${tool}`, {
            method: "POST", headers,
            body: JSON.stringify({
                arguments: {
                    to: config.reportEmail || "",
                    subject: "QuantWarden Sentinel — scheduled scan report",
                    body: reportText,
                },
                session_id: sessionId,
                user_id: config.composioUserId,
            }),
        });
        if (!execRes.ok) {
            const text = await execRes.text().catch(() => "");
            return { delivered: false, reason: `Composio execute failed (${execRes.status}): ${text.slice(0, 300)} — connect the ${tool} toolkit in your Composio account` };
        }
        return { delivered: true, tool, sessionId };
    } catch (err) {
        return { delivered: false, reason: err?.message || String(err) };
    }
}

// --------------------------------------------------------------- cron loop ---

let timer = null;

export function startScheduler() {
    if (timer) return timer;
    const tick = async () => {
        try {
            const record = await runSentinelScan();
            const config = loadConfig();
            if (config.composeReport) {
                const delivery = await composeReport(renderReportText(record));
                console.log(`[sentinel] scan done — delivery: ${delivery.delivered ? "sent" : delivery.reason}`);
            } else {
                console.log(`[sentinel] scan done — report stored`);
            }
        } catch (err) {
            console.error(`[sentinel] scan failed:`, err?.message || err);
        }
    };
    const config = loadConfig();
    timer = setInterval(tick, config.intervalHours * 3600 * 1000);
    timer.unref?.();
    return timer;
}