// Zero-cost Cloudflare Worker external monitor for Qualiadept Stream & A Fost Odata.
// Runs outside Oracle Cloud every 5 minutes via Cron Triggers and sends alerts to Discord.
// Required secret (set via `wrangler secret put DISCORD_WEBHOOK_URL` or Cloudflare Dashboard):
//   DISCORD_WEBHOOK_URL
// Optional secret (for triggering `/test` manually via HTTP):
//   TEST_TOKEN

const DEFAULT_TIMEOUT_MS = 12000;

async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        "User-Agent": "QualiadeptExternalMonitor/1.0",
        ...(options.headers || {}),
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

async function checkManifestAndSample(env) {
  const manifestUrl = env.MANIFEST_URL || "https://media.qualiadept.eu/afostodata/manifest.json";
  const minItems = Number(env.MIN_MANIFEST_ITEMS || 5000);
  const start = Date.now();
  const res = await fetchWithTimeout(manifestUrl, { method: "GET" }, 15000);
  const elapsedMs = Date.now() - start;

  if (!res.ok) {
    return { ok: false, detail: `HTTP ${res.status} (${elapsedMs}ms)` };
  }

  let items;
  try {
    items = await res.json();
  } catch (err) {
    return { ok: false, detail: `JSON invalid (${err.message})` };
  }

  if (!Array.isArray(items) || items.length < minItems) {
    const len = Array.isArray(items) ? items.length : 0;
    return { ok: false, detail: `Doar ${len} fișiere în manifest (< ${minItems})` };
  }

  // Pick a deterministic sample file (prefer .epub or .mp3) to verify decrypted rclone-crypt + Caddy by-id delivery
  const sample =
    items.find((x) => x && x.id && typeof x.name === "string" && /\.(mp3|m4b|epub)$/i.test(x.name)) ||
    items[0];
  if (!sample || !sample.id || !sample.name) {
    return { ok: true, detail: `${items.length} fișiere (${elapsedMs}ms)` };
  }

  const extMatch = sample.name.match(/\.([a-z0-9]+)$/i);
  const ext = extMatch ? `.${extMatch[1].toLowerCase()}` : "";
  const origin = new URL(manifestUrl).origin;
  const basePath = manifestUrl.replace(/\/manifest\.json(?:\?.*)?$/i, "");
  const sampleUrl = `${basePath || `${origin}/afostodata`}/by-id/${encodeURIComponent(sample.id)}${ext}`;

  const sampleRes = await fetchWithTimeout(sampleUrl, {
    method: "GET",
    headers: { Range: "bytes=0-15" },
  });
  // Drain small range body to avoid stalled connections
  try { await sampleRes.arrayBuffer(); } catch (_) {}

  if (sampleRes.status !== 200 && sampleRes.status !== 206) {
    return {
      ok: false,
      detail: `Manifest OK (${items.length}), dar sample by-id a dat HTTP ${sampleRes.status}`,
    };
  }

  return {
    ok: true,
    detail: `${items.length} fișiere + sample by-id OK (${elapsedMs}ms)`,
  };
}

async function checkHttpOk(url, expectedBodySubstr = "") {
  const start = Date.now();
  const res = await fetchWithTimeout(url, { method: "GET" });
  const elapsedMs = Date.now() - start;
  const text = await res.text();
  if (!res.ok) {
    return { ok: false, detail: `HTTP ${res.status} (${elapsedMs}ms)` };
  }
  if (expectedBodySubstr && !text.includes(expectedBodySubstr)) {
    return { ok: false, detail: `Răspuns neașteptat: "${text.slice(0, 60)}"` };
  }
  return { ok: true, detail: `HTTP ${res.status} (${elapsedMs}ms)` };
}

async function runChecks(env) {
  const results = {};

  try {
    results["CDN A Fost Odata (crypt + by-id)"] = await checkManifestAndSample(env);
  } catch (err) {
    results["CDN A Fost Odata (crypt + by-id)"] = { ok: false, detail: err.message || String(err) };
  }

  const jellyfinUrl = env.JELLYFIN_HEALTH_URL || "https://media.qualiadept.eu/health";
  try {
    results["Jellyfin (qualiadept-stream)"] = await checkHttpOk(jellyfinUrl, "Healthy");
  } catch (err) {
    results["Jellyfin (qualiadept-stream)"] = { ok: false, detail: err.message || String(err) };
  }

  if (env.FRONTEND_URL && env.FRONTEND_URL.trim()) {
    try {
      results["Frontend A Fost Odata"] = await checkHttpOk(env.FRONTEND_URL.trim());
    } catch (err) {
      results["Frontend A Fost Odata"] = { ok: false, detail: err.message || String(err) };
    }
  }

  return results;
}

async function sendDiscord(webhookUrl, title, description, color) {
  if (!webhookUrl) return;
  const res = await fetchWithTimeout(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      embeds: [
        {
          title,
          description: description.slice(0, 3900),
          color,
          footer: { text: "Cloudflare Edge Monitor • External" },
          timestamp: new Date().toISOString(),
        },
      ],
    }),
  });
  if (!res.ok) {
    console.error(`Discord webhook failed: HTTP ${res.status}`);
  }
}

export default {
  async scheduled(event, env, ctx) {
    const webhookUrl = env.DISCORD_WEBHOOK_URL;
    if (!webhookUrl) {
      console.error("Missing DISCORD_WEBHOOK_URL secret");
      return;
    }

    const failThreshold = Math.max(1, Number(env.FAIL_THRESHOLD || 2));
    const results = await runChecks(env);
    const now = Date.now();
    const nowDate = new Date(now);
    const todayKey = nowDate.toISOString().slice(0, 10);
    const summaryHour = Number(env.DAILY_SUMMARY_HOUR_UTC ?? 7);

    // Load previous state from KV if bound
    let state = { checks: {}, lastSummaryDate: "" };
    if (env.STATE_KV) {
      try {
        const raw = await env.STATE_KV.get("monitor_state", "json");
        if (raw && typeof raw === "object") {
          state = { checks: raw.checks || {}, lastSummaryDate: raw.lastSummaryDate || "" };
        }
      } catch (err) {
        console.error("KV read failed:", err);
      }
    }

    const downAlerts = [];
    const recoveries = [];
    const nextChecks = {};

    for (const [name, cur] of Object.entries(results)) {
      const prev = state.checks[name] || { ok: true, failStreak: 0, alerted: false, downSince: null };
      if (!cur.ok) {
        const failStreak = Number(prev.failStreak || 0) + 1;
        const downSince = prev.downSince || now;
        let alerted = Boolean(prev.alerted);

        // If no KV is bound, failThreshold check would reset each run, so alert immediately when KV absent
        const effectiveThreshold = env.STATE_KV ? failThreshold : 1;
        if (failStreak >= effectiveThreshold && !alerted) {
          downAlerts.push(`• **${name}**: \`${cur.detail}\``);
          alerted = true;
        }
        nextChecks[name] = { ok: false, detail: cur.detail, failStreak, alerted, downSince };
      } else {
        if (prev.alerted) {
          const mins = prev.downSince ? Math.max(1, Math.round((now - prev.downSince) / 60000)) : "?";
          recoveries.push(`• **${name}**: \`${cur.detail}\` *(indisponibil ~${mins} min)*`);
        }
        nextChecks[name] = { ok: true, detail: cur.detail, failStreak: 0, alerted: false, downSince: null };
      }
    }

    if (downAlerts.length > 0) {
      await sendDiscord(
        webhookUrl,
        "🔴 ALERTĂ: Serviciu căzut (Monitor extern)",
        downAlerts.join("\n"),
        15158332
      );
    }

    if (recoveries.length > 0) {
      await sendDiscord(
        webhookUrl,
        "🟢 REVENIRE: Servicii din nou online",
        recoveries.join("\n"),
        3066993
      );
    }

    // Optional daily digest once per day at DAILY_SUMMARY_HOUR_UTC when everything is healthy
    const allOk = Object.values(results).every((r) => r.ok);
    if (
      env.STATE_KV &&
      summaryHour >= 0 &&
      nowDate.getUTCHours() === summaryHour &&
      state.lastSummaryDate !== todayKey &&
      allOk
    ) {
      const lines = Object.entries(results).map(([k, v]) => `• **${k}**: \`${v.detail}\``);
      await sendDiscord(
        webhookUrl,
        "💙 Status zilnic: Toate serviciile funcționează normal",
        lines.join("\n"),
        3447003
      );
      state.lastSummaryDate = todayKey;
    }

    if (env.STATE_KV) {
      state.checks = nextChecks;
      await env.STATE_KV.put("monitor_state", JSON.stringify(state));
    }
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/test") {
      if (env.TEST_TOKEN && url.searchParams.get("token") !== env.TEST_TOKEN) {
        return new Response("Forbidden", { status: 403 });
      }
      const results = await runChecks(env);
      const lines = Object.entries(results).map(
        ([k, v]) => `${v.ok ? "✅" : "❌"} **${k}**: \`${v.detail}\``
      );
      if (env.DISCORD_WEBHOOK_URL && url.searchParams.get("notify") === "1") {
        await sendDiscord(
          env.DISCORD_WEBHOOK_URL,
          "🧪 Test Monitor Extern (Cloudflare)",
          lines.join("\n"),
          3447003
        );
      }
      return new Response(JSON.stringify({ ok: Object.values(results).every((r) => r.ok), results }, null, 2), {
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }
    return new Response("Qualiadept External Discord Monitor is deployed. Cron runs every 5 minutes.", {
      status: 200,
    });
  },
};
