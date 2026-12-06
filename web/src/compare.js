import { probeDomain } from "./probe-engine.js";
import { independentPqcCheck } from "./lib/qprobe/independent.js";
import { benchmarkPqcProbe, reconcileBenchmark } from "./lib/qprobe/external-benchmark.js";

/**
 * Comparison engine: run the main probe AND an independent verification lane
 * against the same domain, then reconcile. The independent lane (see
 * lib/qprobe/independent.js) uses a PQ-only ClientHello and its own message
 * walker; when the two lanes disagree we say so instead of printing one
 * engine's opinion as truth.
 *
 * Also names the established open-source tools worth running by hand and what
 * each one adds — the free external lanes have no PQC-hybrid API flag, so they
 * stay manual corroboration, not automated votes.
 */

const EXTERNAL_TOOLS = [
    {
        name: "testssl.sh",
        kind: "open-source TLS scanner",
        command: "testssl.sh --tlslib tls13 https://<domain>",
        adds: "cipher/protocol grading, HSTS, cert chain — complements (does not duplicate) PQC detection; node-based raw probing is what qProbe does uniquely",
        apiAuto: false
    },
    {
        name: "SSL Labs (SSLLabs)",
        kind: "free online scanner",
        command: "https://www.ssllabs.com/ssltest/analyze.html?d=<domain>",
        adds: "protocol grading (A+ … F), known-vulnerability checks; its API does not yet flag ML-KEM/PQC-hybrid support, so it corroborates TLS hygiene but not the PQC verdict",
        apiAuto: false
    },
    {
        name: "testcontainers / openssl s_client -groups",
        kind: "openssl CLI (OpenSSL 3.5+)",
        command: "openssl s_client -connect <domain>:443 -groups X25519MLKEM768 -tls1_3 </dev/null",
        adds: "direct CLI cross-check of the PQ group; OpenSSL must be >= 3.5 for ML-KEM groups",
        apiAuto: false
    },
    {
        name: "curl (OpenSSL/BoringSSL builds with ML-KEM)",
        kind: "open-source HTTP client",
        command: "curl -vI https://<domain>/ 2>&1 | grep -i 'SSL connection using'",
        adds: "quick second opinion on negotiated group from a completely different stack",
        apiAuto: false
    }
];

/** Reconcile main-engine verdict vs independent lane for one host. */
function reconcile(primaryPqc, lane) {
    if (lane.verdict === "unreachable" || lane.verdict === "inconclusive") {
        return { result: "uncorroborated", note: `independent lane: ${lane.verdict} (${lane.evidence.join("; ")})` };
    }
    const lanePqc = lane.verdict === "pqc-hybrid";
    if (primaryPqc === lanePqc) {
        return { result: "agree", note: `both lanes agree (${lane.evidence.join("; ")})` };
    }
    // The main engine only calls HRR hybrid. If the independent lane found
    // explicit 0x11EC selection, the main engine likely under-called it.
    if (lanePqc && !primaryPqc) {
        return { result: "independent-lane-more-strict", note: `independent lane found explicit X25519MLKEM768 selection the main engine did not classify as hybrid (${lane.evidence.join("; ")})` };
    }
    return { result: "DISAGREE", note: `main engine says hybrid but independent lane did not confirm (${lane.evidence.join("; ")})` };
}

/**
 * @param {string} targetInput
 * @param {object} options forwarded to probeDomain (e.g. { ai: false })
 */
export async function compareAgainstIndependentEngine(targetInput, options = {}) {
    const primary = await probeDomain(targetInput, options);
    if (primary.status === "error") {
        return { host: targetInput, status: "error", error: primary.error, agreement: "primary-error" };
    }

    const host = primary.host;
    const port = primary.port || 443;

    // Cross-check apex + up to 3 leaves from the primary scan (bounded: each
    // probe is one TCP handshake, no full TLS).
    const hostsToCheck = [
        { host, role: "apex", primaryPqc: Boolean(primary.hybridSelected) },
        ...(primary.leafEndpoints || [])
            .filter(l => l.host !== host && l.reachable !== false)
            .slice(0, 3)
            .map(l => ({ host: l.host, role: l.name, primaryPqc: Boolean(l.hybridSelected) })),
    ];

    const rows = [];
    let agree = 0, disagree = 0, unc = 0, laneMoreStrict = 0;
    const benchmarks = [];
    for (const item of hostsToCheck) {
        const lane = await independentPqcCheck(item.host, port);
        const rec = reconcile(item.primaryPqc, lane);
        // Third-party benchmark lane: open-source pqcprobe (pyOpenSSL/OpenSSL).
        let benchRec = null;
        try {
            const bench = await benchmarkPqcProbe(item.host, port);
            benchRec = reconcileBenchmark(item.primaryPqc ? "pqc-hybrid" : "classical", bench);
            benchmarks.push({ ...bench, reconciliation: { result: benchRec.result, note: benchRec.note } });
        } catch { /* benchmark lane is best-effort */ }
        rows.push({ host: item.host, role: item.role,
                    quantwarden: item.primaryPqc ? "pqc-hybrid" : "classical",
                    independent: lane.verdict,
                    pqcprobe: benchRec ? { kex: benchRec.external?.pqcprobeKex ?? null, verdict: benchRec.external?.pqcprobeVerdict ?? null, result: benchRec.result } : null,
                    ...rec });
        if (rec.result === "agree") agree++;
        else if (rec.result === "DISAGREE") disagree++;
        else if (rec.result === "uncorroborated") unc++;
        else if (rec.result === "independent-lane-more-strict") laneMoreStrict++;
    }

    const total = rows.length;
    let agreement;
    if (disagree > 0) agreement = "mixed";
    else if (laneMoreStrict > 0) agreement = "independent-lane-flagged";
    else if (agree === total) agreement = "full";
    else agreement = "partial";

    return {
        host,
        status: "ok",
        score: primary.readinessScore,
        hybridSelected: primary.hybridSelected,
        agreement,
        summary: { hosts: total, agree, disagree, uncorroborated: unc, independentLaneFlagged: laneMoreStrict },
        rows,
        engines: [
            { name: "QuantWarden main probe (qProbe)", method: "raw TLS 1.3 ClientHello with X25519MLKEM768 key_share; HRR/ServerHello classification" },
            { name: "Independent verification lane", method: "PQ-first ClientHello, separate message walker, explicit 0x11EC selection detection" },
            { name: "pqcprobe (opratr/pqcprobe)", method: "third-party open-source scanner (pyOpenSSL/OpenSSL); negotiated group via python -m pqcprobe --json --no-verify" },
        ],
        benchmarks,
        externalTools: EXTERNAL_TOOLS,
    };
}