import express from "express";

const app = express();
app.use(express.json({ limit: "2mb" }));

const PIXAI_BASE = "https://api.pixai.art/v2";
const PORT = process.env.PORT || 3000;
const DEFAULT_MODEL_VERSION_ID =
  process.env.PIXAI_MODEL_VERSION_ID || "2084181602237314823"; // Tsubaki.3
const POLL_INTERVAL_MS = 2000; // PixAI requires >= 1500 ms between polls
const MAX_WAIT_MS = 120_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const resolvedVersionCache = new Map();

async function resolveVersionId(id, headers) {
  if (resolvedVersionCache.has(id)) return resolvedVersionCache.get(id);

  // Check if `id` is a parent model ID that has versions
  const resp = await fetch(`${PIXAI_BASE}/generation-model/${id}/versions`, { headers });
  if (resp.ok) {
    const data = await resp.json();
    const list = Array.isArray(data) ? data : data.items || data.versions || data.data || [];
    const latestId = list[0]?.id;
    if (latestId) {
      resolvedVersionCache.set(id, String(latestId));
      return String(latestId);
    }
  }

  // Otherwise assume it is already a version ID
  resolvedVersionCache.set(id, id);
  return id;
}

function resolveApiKey(req) {
  const header = req.headers.authorization || "";
  if (header.startsWith("Bearer ") && header.slice(7).trim()) {
    return header.slice(7).trim();
  }
  return process.env.PIXAI_API_KEY || "";
}

function sizeToAspectRatio(size) {
  if (typeof size !== "string" || !size.includes("x")) return "1:1";
  const [w, h] = size.split("x").map(Number);
  if (!w || !h) return "1:1";
  const ratio = w / h;
  if (ratio > 1.2) return "3:2";
  if (ratio < 0.8) return "2:3";
  return "1:1";
}

async function handleImageGeneration(req, res) {
  try {
    const apiKey = resolveApiKey(req);
    if (!apiKey) {
      return res.status(401).json({
        error: { message: "Missing PixAI API key (Bearer header or PIXAI_API_KEY env)." },
      });
    }

    const { prompt, negative_prompt, model, size, response_format } = req.body || {};
    if (!prompt) {
      return res.status(400).json({ error: { message: "prompt is required." } });
    }

    // Use a numeric modelVersionId if ChatticaAI sends one; otherwise fall back to default.
    const modelVersionId =
      typeof model === "string" && /^\d+$/.test(model.trim())
        ? model.trim()
        : DEFAULT_MODEL_VERSION_ID;

    const payload = {
      modelVersionId,
      prompt,
      aspectRatio: sizeToAspectRatio(size),
    };
    
    if (negative_prompt) {
      payload.negativePrompt = negative_prompt;
    }

    const headers = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    };

    const createResp = await fetch(`${PIXAI_BASE}/image/create`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });

    if (!createResp.ok) {
      const errText = await createResp.text();
      return res.status(createResp.status).json({
        error: { message: `PixAI create failed: ${errText}` },
      });
    }

    let task = await createResp.json();
    const taskId = task.id;
    const deadline = Date.now() + MAX_WAIT_MS;

    while (task.status === "waiting" || task.status === "running") {
      if (Date.now() > deadline) {
        return res.status(504).json({
          error: { message: `Timed out waiting for PixAI task ${taskId}.` },
        });
      }

      await sleep(POLL_INTERVAL_MS);
      const pollResp = await fetch(`${PIXAI_BASE}/task/${taskId}`, { headers });

      // PixAI can briefly return 404 right after task creation.
      if (pollResp.status === 404) continue;

      if (!pollResp.ok) {
        const errText = await pollResp.text();
        return res.status(pollResp.status).json({
          error: { message: `PixAI poll failed: ${errText}` },
        });
      }

      task = await pollResp.json();
    }

    if (task.status !== "completed") {
      return res.status(502).json({
        error: {
          message: `PixAI task ${taskId} ended with status "${task.status}".`,
          details: task.taskStatusMsgI18n || null,
        },
      });
    }

    const urls = (task.outputs?.mediaUrls || []).filter(Boolean);
    if (urls.length === 0) {
      return res.status(502).json({
        error: { message: `PixAI task ${taskId} completed with no mediaUrls.` },
      });
    }

    const data = [];
    for (const url of urls) {
      if (response_format === "b64_json") {
        const imgResp = await fetch(url);
        const buf = Buffer.from(await imgResp.arrayBuffer());
        data.push({ b64_json: buf.toString("base64") });
      } else {
        data.push({ url });
      }
    }

    return res.json({
      created: Math.floor(Date.now() / 1000),
      data,
    });
  } catch (err) {
    return res.status(500).json({ error: { message: err.message } });
  }
}

// Mount both with and without /v1 in case ChatticaAI appends either one.
app.post(["/v1/images/generations", "/images/generations"], handleImageGeneration);

app.get(["/v1/models", "/models"], (_req, res) => {
  res.json({
    object: "list",
    data: [{ id: DEFAULT_MODEL_VERSION_ID, object: "model", owned_by: "pixai" }],
  });
});

app.listen(PORT, () => {
  console.log(`PixAI proxy listening on http://localhost:${PORT}/v1`);
});
