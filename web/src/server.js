import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { probeDomain } from "./probe-engine.js";
import { generateDomainAnalysis, chatWithGemini } from "./ai-engine.js";
import { compareAgainstIndependentEngine } from "./compare.js";
import { loadConfig, saveConfig, runSentinelScan, readScanHistory, composeReport, startScheduler } from "./sentinel.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "..", "public");

const PORT = parseInt(process.env.PORT || "3000", 10);

// In-memory cache for recent domain scans to avoid re-probing within 60 seconds
const scanCache = new Map();

function getMimeType(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    const map = {
        ".html": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".js": "application/javascript; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".svg": "image/svg+xml",
        ".png": "image/png",
        ".ico": "image/x-icon"
    };
    return map[ext] || "application/octet-stream";
}

export async function handleRequest(req, res) {
    const reqUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const pathname = reqUrl.pathname;

    // CORS headers for API
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
    }

    // Health check
    if (pathname === "/api/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
            status: "healthy",
            engine: "Quantguard PQC Sentinel & Live Domain Scanner",
            pqcStandard: "NIST FIPS 203 (ML-KEM) & FIPS 204 (ML-DSA)",
            uptime: process.uptime()
        }));
        return;
    }

    // API: /api/probe?domain=...
    if (pathname === "/api/probe") {
        const domain = reqUrl.searchParams.get("domain") || reqUrl.searchParams.get("target");
        const port = parseInt(reqUrl.searchParams.get("port") || "443", 10);
        const mode = reqUrl.searchParams.get("mode") || "auto";
        const skipAi = reqUrl.searchParams.get("ai") === "false";

        if (!domain) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Missing required 'domain' parameter." }));
            return;
        }

        const cacheKey = `${domain}:${port}:${mode}`;
        const cached = scanCache.get(cacheKey);
        if (cached && (Date.now() - cached.cachedAt < 60000)) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, cached: true, data: cached.data }));
            return;
        }

        try {
            const probeResult = await probeDomain(domain, { port, mode });

            if (probeResult.status === "error") {
                res.writeHead(422, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: probeResult.error, data: probeResult }));
                return;
            }

            let aiReport = null;
            if (!skipAi) {
                aiReport = await generateDomainAnalysis(probeResult);
            }

            const payload = {
                ...probeResult,
                ai: aiReport
            };

            scanCache.set(cacheKey, { cachedAt: Date.now(), data: payload });

            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, data: payload }));
        } catch (err) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
        }
        return;
    }

    // AI chat: grounded Q&A — probes any domains mentioned in the message first
    if (pathname === "/api/chat" && req.method === "POST") {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", async () => {
            try {
                const { message } = JSON.parse(body || "{}");
                if (!message) throw new Error("message is required");
                const domains = (message.match(/\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}\b/gi) || [])
                    .filter((d, i, a) => a.indexOf(d) === i).slice(0, 3);
                const probeContext = [];
                for (const d of domains) {
                    try {
                        const p = await probeDomain(d, { ai: false });
                        probeContext.push(JSON.stringify({
                            domain: p.host, status: p.status, readinessScore: p.readinessScore ?? null,
                            hybridSelected: Boolean(p.hybridSelected),
                            leaves: (p.leafEndpoints || []).map(l => ({ host: l.host, reachable: l.reachable !== false, hybridSelected: Boolean(l.hybridSelected) })).slice(0, 12),
                        }));
                    } catch { /* ignore probe failures */ }
                }
                if (!process.env.GEMINI_API_KEY) {
                    // No AI key configured — answer deterministically from probe data.
                    let reply;
                    if (!probeContext.length) {
                        reply = "No domain data was probed (no domains detected in your message). Name a domain like github.com and I'll probe it live.";
                    } else {
                        reply = "GEMINI_API_KEY is not configured, so here is the raw probe data instead:\n\n" +
                            probeContext.map(c => {
                                const p = JSON.parse(c);
                                return `${p.domain}: ${p.readinessScore ?? "—"}/100 · apex ${p.hybridSelected ? "PQC hybrid (ML-KEM)" : "classical"} · ` +
                                    `${p.leaves.filter(l => l.reachable && l.hybridSelected).length}/${p.leaves.filter(l => l.reachable).length} reachable leaves PQC`;
                            }).join("\n") +
                            "\n\nSet GEMINI_API_KEY for full AI analysis.";
                    }
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ ok: true, data: { reply, probedDomains: domains, grounded: true } }));
                    return;
                }
                const prompt = probeContext.length
                    ? `The user asked: "${message}"\n\nFresh live TLS/PQC probe data (ground truth — answer ONLY from this, do not invent):\n${probeContext.join("\n")}\n\nAnswer concisely.`
                    : `The user asked: "${message}"\n\nNo domain data was probed (no domains detected or probes failed). If the question is about a specific domain, say the probe data is unavailable; otherwise answer briefly about QuantWarden's capabilities.`;
                const reply = await chatWithGemini(prompt);
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ ok: true, data: { reply, probedDomains: domains, grounded: true } }));
            } catch (err) {
                res.writeHead(500, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: err?.message || "chat failed" }));
            }
        });
        return;
    }

    // Sentinel scheduler API
    if (pathname === "/api/sentinel/config") {
        if (req.method === "GET") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, data: { config: loadConfig(), composioKeySet: Boolean(process.env.COMPOSIO_API_KEY), schedulerRunning: Boolean(globalThis.__sentinelTimer) } }));
            return;
        }
        if (req.method === "POST") {
            let body = "";
            req.on("data", (c) => { body += c; });
            req.on("end", () => {
                try {
                    const patch = JSON.parse(body || "{}");
                    const config = saveConfig(patch);
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ ok: true, data: config }));
                } catch (err) {
                    res.writeHead(400, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ ok: false, error: err?.message || "invalid JSON" }));
                }
            });
            return;
        }
    }

    if (pathname === "/api/sentinel/history") {
        const limit = parseInt(reqUrl.searchParams.get("limit") || "20", 10);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, data: readScanHistory(limit) }));
        return;
    }

    if (pathname === "/api/sentinel/run" && req.method === "POST") {
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, message: "sentinel scan started" }));
        (async () => {
            try {
                const record = await runSentinelScan();
                const config = loadConfig();
                if (config.composeReport) await composeReport(JSON.stringify(record.results, null, 2));
            } catch (err) {
                console.error("[sentinel] manual run failed:", err?.message);
            }
        })();
        return;
    }

    if (pathname === "/api/sentinel/cron" && req.method === "POST") {
        const timer = startScheduler();
        globalThis.__sentinelTimer = timer;
        const config = loadConfig();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, running: Boolean(timer), intervalHours: config.intervalHours }));
        return;
    }

    // API: /api/compare?domain=...  — main probe vs independent verification lane
    if (pathname === "/api/compare") {
        const domain = reqUrl.searchParams.get("domain");
        if (!domain) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Missing required 'domain' parameter." }));
            return;
        }
        try {
            const cmp = await compareAgainstIndependentEngine(domain, {
                ai: false,
                port: parseInt(reqUrl.searchParams.get("port") || "443", 10)
            });
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, data: cmp }));
        } catch (err) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
        }
        return;
    }

    // API: /api/cbom?domain=...
    if (pathname === "/api/cbom") {
        const domain = reqUrl.searchParams.get("domain");
        if (!domain) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Missing domain" }));
            return;
        }

        const probeResult = await probeDomain(domain);
        if (probeResult.cbom) {
            res.writeHead(200, {
                "Content-Type": "application/json",
                "Content-Disposition": `attachment; filename="${domain}-cbom.json"`
            });
            res.end(JSON.stringify(probeResult.cbom, null, 2));
        } else {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Failed to generate CBOM" }));
        }
        return;
    }

    // API: /api/sarif?domain=...
    if (pathname === "/api/sarif") {
        const domain = reqUrl.searchParams.get("domain");
        if (!domain) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Missing domain" }));
            return;
        }

        const probeResult = await probeDomain(domain);
        if (probeResult.sarif) {
            res.writeHead(200, {
                "Content-Type": "application/json",
                "Content-Disposition": `attachment; filename="${domain}.sarif"`
            });
            res.end(JSON.stringify(probeResult.sarif, null, 2));
        } else {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Failed to generate SARIF" }));
        }
        return;
    }

    // Static File Serving
    let filePath = path.join(PUBLIC_DIR, pathname === "/" ? "index.html" : pathname);
    
    // Security: avoid path traversal
    if (!filePath.startsWith(PUBLIC_DIR)) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
    }

    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        const mime = getMimeType(filePath);
        res.writeHead(200, { "Content-Type": mime });
        fs.createReadStream(filePath).pipe(res);
    } else {
        // Fallback to index.html for SPA
        const indexHtml = path.join(PUBLIC_DIR, "index.html");
        if (fs.existsSync(indexHtml)) {
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            fs.createReadStream(indexHtml).pipe(res);
        } else {
            res.writeHead(404);
            res.end("Not Found");
        }
    }
}

export const server = http.createServer(handleRequest);

export function startServer(port = PORT) {
    return new Promise((resolve) => {
        server.listen(port, () => {
            console.log(`\n  \x1b[38;2;16;185;129m●\x1b[0m \x1b[1mQuantguard Domain Scanner is live!\x1b[0m`);
            console.log(`    Local:   \x1b[36mhttp://localhost:${port}\x1b[0m`);
            console.log(`    Engine:  \x1b[90mTLS 1.3 X25519MLKEM768 (0x11EC) & NIST FIPS 203/204\x1b[0m`);
            console.log(`    AI:      \x1b[90mGoogle Gemini 2.5/3.8 Flash Active\x1b[0m\n`);
            resolve(server);
        });
    });
}

// Auto-start if run directly
if (process.argv[1] && process.argv[1].endsWith("server.js")) {
    const portArgIdx = process.argv.indexOf("--port");
    const cliPort = portArgIdx !== -1 ? parseInt(process.argv[portArgIdx + 1], 10) : PORT;
    startServer(cliPort);
    // Sentinel scheduler: set SENTINEL_CRON=true (and optionally
    // SENTINEL_RUN_NOW=true) to start periodic scans automatically.
    if (process.env.SENTINEL_CRON === "true") {
        startScheduler();
        console.log("  Sentinel scheduler started");
        if (process.env.SENTINEL_RUN_NOW === "true") {
            runSentinelScan().then(r => console.log(`  Initial sentinel scan done: ${r.results.length} domains`)).catch(() => {});
        }
    }
}
