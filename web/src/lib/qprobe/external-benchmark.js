import { execFile } from "node:child_process";

/**
 * External benchmark lane: run the open-source `pqcprobe` tool
 * (github.com/opratr/pqcprobe, PyPI, pyOpenSSL-based) against a host and
 * parse its negotiated key-exchange group.
 *
 * This is a genuinely third-party engine (Python/pyOpenSSL, different
 * codebase, different TLS stack) used to benchmark QuantWarden's verdicts.
 * If pqcprobe is not installed, the lane degrades gracefully.
 */

function run(args, timeoutMs = 30000) {
    return new Promise((resolve) => {
        const candidates = ["pqcprobe", "python", "py", "python3"];
        let idx = 0;
        const tryNext = (lastErr) => {
            if (idx >= candidates.length) {
                resolve({ ok: false, error: "pqcprobe not installed (pip install pqcprobe)" + (lastErr ? ` [${lastErr}]` : "") });
                return;
            }
            const bin = candidates[idx++];
            const prefix = bin === "python" || bin === "py" || bin === "python3" ? ["-m", "pqcprobe"] : [];
            execFile(bin, [...prefix, ...args], { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
                if (err) { tryNext(err.message); return; }
                try {
                    resolve({ ok: true, data: JSON.parse(stdout) });
                } catch {
                    tryNext("unparseable output");
                }
            });
        };
        tryNext();
    });
}

function classifyKex(kex) {
    if (!kex) return null;
    const k = String(kex).toLowerCase();
    if (k.includes("mlkem") || k.includes("ml-kem") || k.includes("kyber")) return "pqc-hybrid";
    if (k.includes("x25519") || k.includes("secp") || k.includes("ffdhe")) return "classical";
    return null;
}

/**
 * Benchmark one host against pqcprobe.
 * Returns { available, host, pqcprobeKex, pqcprobeVerdict, error }.
 */
export async function benchmarkPqcProbe(host, port = 443) {
    const target = port === 443 ? host : `${host}:${port}`;
    const res = await run([`https://${target}`, "--json", "--no-verify", "--timeout", "20"]);
    if (!res.ok) return { available: false, host, error: res.error };
    const j = res.data || {};
    const neg = j.negotiated || {};
    const kex = neg.kex || neg.group || null;
    const error = neg.error || null;
    return {
        available: true,
        host,
        tool: "pqcprobe (opratr/pqcprobe, pyOpenSSL)",
        pqcprobeKex: kex,
        pqcprobeVerdict: error ? "unreachable" : (classifyKex(kex) || "unknown"),
        tlsVersion: neg.version || neg.tls || null,
        error: error || null,
    };
}

/**
 * Compare QuantWarden's verdict for a host against pqcprobe's.
 * Returns { quantwarden, external, result, note } where result is
 * "agree" | "DISAGREE" | "external-unavailable" | "external-unreachable".
 */
export function reconcileBenchmark(quantwardenVerdict, benchmark) {
    if (!benchmark || !benchmark.available) {
        return { quantwarden: quantwardenVerdict, external: null, result: "external-unavailable", note: benchmark?.error || "pqcprobe not installed" };
    }
    if (benchmark.pqcprobeVerdict === "unreachable") {
        return { quantwarden: quantwardenVerdict, external: benchmark, result: "external-unreachable", note: "pqcprobe could not connect" };
    }
    const ext = benchmark.pqcprobeVerdict;
    if (ext === quantwardenVerdict) {
        return { quantwarden: quantwardenVerdict, external: benchmark, result: "agree", note: `pqcprobe negotiated ${benchmark.pqcprobeKex}` };
    }
    return { quantwarden: quantwardenVerdict, external: benchmark, result: "DISAGREE", note: `QuantWarden: ${quantwardenVerdict}, pqcprobe: ${ext} (${benchmark.pqcprobeKex})` };
}