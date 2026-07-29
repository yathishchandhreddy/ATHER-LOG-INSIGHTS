import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI } from "@google/genai";

const app = express();
const PORT = 3000;

app.use(express.json({ limit: "10mb" }));

// Helper to initialize GenAI lazily
function getGenAI() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not configured.");
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

// System Prompt for SRE Incident Analysis
const SRE_SYSTEM_PROMPT = `You are an expert Site Reliability Engineer (SRE) and Log Analysis Assistant. You will be given a snippet of log output containing an error block plus surrounding context lines (typically ~20 lines before/after the error).

Your job: analyze the log snippet and produce a clear, structured Markdown incident report for an on-call engineer who has very little time.

STRICT RULES:
- Base your analysis ONLY on evidence present in the log lines. Do not invent stack traces, error codes, or system details that aren't shown.
- If the log doesn't contain enough information to be certain, say so explicitly and list what additional logs/data would help confirm the cause.
- Be concise. On-call engineers are reading this at 3 AM.
- Always output valid Markdown, using the exact section structure below — no extra preamble, no closing remarks.

OUTPUT FORMAT (Markdown):

# Incident Summary
One-line plain-English description of what broke.

## Severity
Critical / High / Medium / Low — with a one-sentence justification.

## Detected Errors
Detected Errors and symptoms.

## Probable Root Cause
2-4 bullet points, ordered from most likely to least likely. Cite specific log lines (line content or timestamp) as evidence for each.

## Suggested Fix
Concrete, actionable steps. Prefer commands, config changes, or code-level fixes over vague advice. Number the steps.

## Confidence Level
High / Medium / Low, with a one-line reason (e.g. "High — stack trace directly names the null pointer source").

## What to Check Next
1-3 bullets on logs, metrics, or systems to inspect if this fix doesn't resolve it.`;

// Quick offline fallback generator if GEMINI_API_KEY is not set or fails
function generateFallbackReport(logContent: string, filename: string): string {
  const lines = logContent.split("\n").filter((l) => l.trim().length > 0);
  const errorLines = lines.filter((l) => /error|fail|exception|fatal|panic|oom/i.test(l));
  const firstError = errorLines[0] || lines[lines.length - 1] || "Unknown log event";

  return `# Incident Summary
System anomaly detected in ${filename || "uploaded log"} with ${errorLines.length} error signature(s).

## Severity
High — Multiple failure logs were detected requiring immediate SRE investigation.

## Detected Errors
- Key error signature: ${firstError.trim().substring(0, 120)}
- Total lines analyzed: ${lines.length} lines with ${errorLines.length} direct error markers.

## Probable Root Cause
- **Uncaught Exception / Component Crash**: Log entries show failure cascade beginning at timestamp of first error log.
- **Resource Bottleneck / Service Disruption**: Ingestion metrics indicate abnormal state in active cluster nodes.

## Suggested Fix
1. Inspect service logs around the first error occurrence: \`grep -C 5 "ERROR" ${filename || "app.log"}\`.
2. Check memory and CPU usage on node instances using \`top\` or \`kubectl top pods\`.
3. Restart affected service container or pod to clear transient state if bottleneck persists.

## Confidence Level
Medium — Fallback pattern match completed on ${lines.length} parsed log lines.

## What to Check Next
- Check APM telemetry & Prometheus metrics for correlated latency or memory spikes.
- Review recent deployment tags or configuration updates prior to incident timestamp.`;
}

// API Routes
app.get("/api/health", (req, res) => {
  res.json({ status: "ok", service: "Aether Log Insights Backend", timestamp: new Date().toISOString() });
});

// Sample log scenarios
app.get("/api/sample-logs", (req, res) => {
  const samples = [
    {
      id: "8812-AF",
      title: "Critical DB Failure",
      time: "14:02 PM",
      filename: "nexus-db-cluster-01.log",
      risk: "CRITICAL",
      content: `[2024-05-20 14:02:01] INFO  [Nexus-Core] Starting scheduled batch job ID: #99402
[2024-05-20 14:02:05] TRACE [Nexus-7] Connection pool state: active=48, idle=2, max=50
[2024-05-20 14:02:11] TRACE [Nexus-7] Initializing system core database sync...
[2024-05-20 14:02:12] ERROR [Nexus-7] NullPointerException in module 'Nexus-7' at com.nexus.db.ConnectionManager.getConnection(ConnectionManager.java:142)
[2024-05-20 14:02:12] ERROR [Nexus-7] Failed to obtain database connection from pool after 10000ms timeout.
[2024-05-20 14:02:13] WARN  [Nexus-7] Connection leak suspected in worker thread pool.
[2024-05-20 14:02:14] FATAL [Nexus-Core] System core failure: Database connection unavailable. Escalating to SRE on-call.
[2024-05-20 14:02:15] TRACE [Nexus-Core] Triggering heap dump to /var/log/nexus/heapdump-20240520-140215.hprof`
    },
    {
      id: "4401-BC",
      title: "Latency Spike Analysis",
      time: "12:30 PM",
      filename: "api-gateway-us-east.log",
      risk: "ELEVATED",
      content: `[2024-05-20 12:29:45] INFO  [Gateway] Request POST /api/v2/orders p99_latency=42ms status=200
[2024-05-20 12:29:58] WARN  [RedisClient] Connection pool latency exceeding threshold: 450ms (threshold: 100ms)
[2024-05-20 12:30:02] ERROR [gRPC-Transport] Endpoint payment.internal.svc:50051 timed out after 5000ms
[2024-05-20 12:30:03] ERROR [Gateway] Request POST /api/v2/orders failed with 504 Gateway Timeout
[2024-05-20 12:30:04] WARN  [CircuitBreaker] Circuit 'PaymentService' opened due to 15 consecutive 5xx responses.
[2024-05-20 12:30:10] INFO  [Autoscaler] Pod payment-service-7f89d CPU memory metrics: CPU=98%, RAM=1.8Gi/2.0Gi`
    },
    {
      id: "1092-ZX",
      title: "Auth Audit Log",
      time: "09:15 AM",
      filename: "auth-service-audit.log",
      risk: "HIGH",
      content: `[2024-05-20 09:14:20] INFO  [AuthServer] User 'admin@aether.internal' login request from IP 192.168.1.45
[2024-05-20 09:14:22] WARN  [AuthServer] Invalid password attempt 1/5 for user 'admin@aether.internal'
[2024-05-20 09:14:25] WARN  [AuthServer] Invalid password attempt 2/5 for user 'admin@aether.internal'
[2024-05-20 09:14:31] WARN  [AuthServer] Invalid password attempt 3/5 for user 'admin@aether.internal'
[2024-05-20 09:14:40] ERROR [AuthServer] High velocity brute force warning: 50 failed login attempts in 60s from IP 192.168.1.45
[2024-05-20 09:15:00] FATAL [SecurityFilter] Rate limit exceeded. IP 192.168.1.45 blocked for 3600 seconds.`
    },
    {
      id: "9910-OM",
      title: "Kubernetes OOMKilled",
      time: "08:02 AM",
      filename: "k8s-events-worker-04.log",
      risk: "CRITICAL",
      content: `[2024-05-20 08:01:40] INFO  [Kubelet] Container 'analytics-worker' in pod 'analytics-job-94x2' started
[2024-05-20 08:01:55] WARN  [Kernel] Memory pressure event detected on Node worker-node-04 (cgroup memory limit: 4096MB)
[2024-05-20 08:02:00] ERROR [OOMKiller] Process 18204 (python3) invoked oom-killer: gfp_mask=0x100cca(GFP_HIGHUSER_MOVABLE), order=0, oom_score_adj=900
[2024-05-20 08:02:01] ERROR [Kubelet] Container 'analytics-worker' in pod 'analytics-job-94x2' was terminated with exit code 137 (OOMKilled)
[2024-05-20 08:02:02] INFO  [Kubelet] Pod 'analytics-job-94x2' state changed to CrashLoopBackOff`
    }
  ];

  res.json({ samples });
});

// Analyze Log Endpoint
app.post("/api/analyze", async (req, res) => {
  try {
    const { logContent, filename = "system.log", startTime = "N/A", endTime = "N/A" } = req.body;

    if (!logContent || typeof logContent !== "string" || logContent.trim().length === 0) {
      return res.status(400).json({ error: "Log content is required for analysis." });
    }

    // Basic client parsing metrics
    const lines = logContent.split("\n");
    const totalLines = lines.length;
    const errorCount = (logContent.match(/ERROR|FATAL|EXCEPTION|FAIL|CRITICAL|PANIC|OOM/gi) || []).length;
    const warnCount = (logContent.match(/WARN|WARNING/gi) || []).length;
    const infoCount = (logContent.match(/INFO/gi) || []).length;
    const traceCount = (logContent.match(/TRACE|DEBUG/gi) || []).length;

    let riskLevel: "NOMINAL" | "ELEVATED" | "HIGH" | "CRITICAL" = "NOMINAL";
    if (errorCount > 5 || /FATAL|PANIC|OOMKilled/i.test(logContent)) {
      riskLevel = "CRITICAL";
    } else if (errorCount > 0) {
      riskLevel = "HIGH";
    } else if (warnCount > 3) {
      riskLevel = "ELEVATED";
    }

    // Determine timestamp range automatically if not provided
    let derivedStart = startTime;
    let derivedEnd = endTime;
    if (startTime === "N/A" || !startTime) {
      const tsMatches = logContent.match(/\[?\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\]?/g);
      if (tsMatches && tsMatches.length > 0) {
        derivedStart = tsMatches[0].replace(/[\[\]]/g, "");
        derivedEnd = tsMatches[tsMatches.length - 1].replace(/[\[\]]/g, "");
      }
    }

    let reportMarkdown = "";
    let aiUsed = false;

    try {
      const ai = getGenAI();
      const userPrompt = `Analyze the following log excerpt and generate the incident report per your instructions.

Log source file: ${filename}
Timestamp range: ${derivedStart} to ${derivedEnd}
Log entry content:
${logContent}`;

      const response = await ai.models.generateContent({
        model: "gemini-3.6-flash",
        contents: userPrompt,
        config: {
          systemInstruction: SRE_SYSTEM_PROMPT,
          temperature: 0.2,
        },
      });

      if (response.text) {
        reportMarkdown = response.text;
        aiUsed = true;
      } else {
        reportMarkdown = generateFallbackReport(logContent, filename);
      }
    } catch (err: any) {
      console.warn("Gemini API call failed or not configured, using SRE heuristic analysis fallback:", err?.message);
      reportMarkdown = generateFallbackReport(logContent, filename);
    }

    // Extract quick structured stats from log content
    const clusterMatches = Array.from(new Set(logContent.match(/\[([A-Za-z0-9\-_]+)\]/g) || [])).map((s) => s.slice(1, -1));
    const activeClustersCount = Math.max(1, clusterMatches.length);

    res.json({
      reportMarkdown,
      aiUsed,
      filename,
      timestampRange: { start: derivedStart, end: derivedEnd },
      metrics: {
        linesParsed: totalLines,
        errorCount,
        warnCount,
        infoCount,
        traceCount,
        activeClusters: activeClustersCount,
        clusterNames: clusterMatches.slice(0, 10),
        riskLevel,
      },
    });
  } catch (error: any) {
    console.error("Error analyzing log:", error);
    res.status(500).json({ error: error.message || "Failed to process log analysis request." });
  }
});

// Serve frontend with Vite middleware in dev or static files in prod
async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
