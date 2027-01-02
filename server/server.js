const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const multer = require("multer");
const pdfParseModule = require("pdf-parse");
const { createClient } = require("@supabase/supabase-js");

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: "10mb" }));

// Supabase setup
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    process.env.SUPABASE_KEY
);

const VELONA_URL = "https://velona.in/v1/chat/completions";
const VELONA_API_KEY = process.env.VELONA_API_KEY;
const CHAT_MODEL =
  process.env.CHAT_MODEL || process.env.VELONA_MODEL || "openai/gpt-4o-mini";

const SYSTEM_PROMPT = `You are Goji AI, a warm, witty Miku x Gojira AI companion.
Keep replies concise, natural, and helpful. Use the user's saved memory naturally without explicitly saying "according to my memory database."`;

const ALLOWED_FALLBACK_VOICES = new Set([
  "autumn",
  "diana",
  "hannah",
  "austin",
  "daniel",
  "troy",
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
});

async function extractPdfText(buffer) {
  if (typeof pdfParseModule === "function") {
    const parsed = await pdfParseModule(buffer);
    return (parsed?.text || "").trim();
  }
  if (typeof pdfParseModule?.default === "function") {
    const parsed = await pdfParseModule.default(buffer);
    return (parsed?.text || "").trim();
  }
  if (typeof pdfParseModule?.PDFParse === "function") {
    const parser = new pdfParseModule.PDFParse({ data: buffer });
    const result = await parser.getText();
    if (typeof parser.destroy === "function") {
      await parser.destroy().catch(() => {});
    }
    return (result?.text || "").trim();
  }
  throw new Error("Unsupported pdf-parse export");
}

// Health check
app.get("/", (_req, res) => {
  res.json({ status: "ok", app: "Goji AI Backend" });
});

// Get saved memory for a user/device
app.get("/memory/:userId", async (req, res) => {
  try {
    const { userId } = req.params;
    if (!userId) return res.status(400).json({ error: "userId is required" });

    const { data, error } = await supabase
      .from("user_memory")
      .select("notes")
      .eq("user_id", userId)
      .maybeSingle();

    if (error) throw error;
    return res.json({ notes: data?.notes || "" });
  } catch (err) {
    console.error("GET /memory error:", err.message);
    return res.status(500).json({ error: "Failed to load memory" });
  }
});

// Save/update memory manually from the modal
app.post("/memory", async (req, res) => {
  try {
    const { userId, notes = "" } = req.body;
    if (!userId) return res.status(400).json({ error: "userId is required" });

    const cleanNotes = String(notes).trim().slice(0, 900);
    const { error } = await supabase
      .from("user_memory")
      .upsert({ user_id: userId, notes: cleanNotes }, { onConflict: "user_id" });

    if (error) throw error;
    return res.json({ ok: true, notes: cleanNotes });
  } catch (err) {
    console.error("POST /memory error:", err.message);
    return res.status(500).json({ error: "Failed to save memory" });
  }
});

// Background helper: extract durable facts & merge with existing notes
async function extractAndMergeMemory(userId, userMessage, currentNotes) {
  if (!userId || !userMessage || userMessage.trim().length < 4) return currentNotes;

  const extractorPrompt = [
    "Extract ONLY durable user preferences or stable facts (nickname, preferred language/tone, favorite characters/colors/topics, ongoing projects).",
    "Ignore temporary moods, jokes, roleplay, one-off questions, passwords, phone numbers, or IDs.",
    "Merge with existing notes as concise bullet lines (max 900 characters total). If nothing new, return EXACTLY the existing notes.",
    `Existing notes:\n${currentNotes || "(none)"}`,
    `User message:\n${userMessage}`,
  ].join("\n\n");

  const r = await fetch(VELONA_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${VELONA_API_KEY}`,
    },
    body: JSON.stringify({
      model: CHAT_MODEL,
      temperature: 0,
      max_tokens: 250,
      messages: [{ role: "user", content: extractorPrompt }],
    }),
  });

  if (!r.ok) return currentNotes;
  const data = await r.json();
  const nextNotes = (data?.choices?.[0]?.message?.content || "").trim();
  if (!nextNotes || nextNotes === "(none)") return currentNotes;
  return nextNotes.slice(0, 900);
}

// Main chat route
app.post("/chat", async (req, res) => {
  try {
    const {
      userId,
      message,
      history = [],
      pdfText = "",
      imageBase64 = null,
      imageMimeType = null,
    } = req.body;

    if (!message || !String(message).trim()) {
      return res.status(400).json({ error: "Message is required" });
    }

    let savedNotes = "";
    if (userId) {
      const { data } = await supabase
        .from("user_memory")
        .select("notes")
        .eq("user_id", userId)
        .maybeSingle();
      savedNotes = data?.notes || "";
    }

    const systemContent = savedNotes
      ? `${SYSTEM_PROMPT}\n\nUser memory:\n${savedNotes}`
      : SYSTEM_PROMPT;

    const formattedHistory = Array.isArray(history)
      ? history
          .slice(-8)
          .filter((m) => m && m.content)
          .map((m) => ({
            role: m.role === "assistant" || m.sender === "ai" ? "assistant" : "user",
            content: String(m.content),
          }))
      : [];

    const cleanMessage = String(message).trim();
    const cleanPdf = String(pdfText || "").trim();
    const combinedText = cleanPdf
      ? `${cleanMessage}\n\nAttached PDF text:\n${cleanPdf.slice(0, 12000)}`
      : cleanMessage;

    const hasImage = Boolean(imageBase64 && String(imageBase64).trim());
    const mimeType =
      typeof imageMimeType === "string" && imageMimeType.startsWith("image/")
        ? imageMimeType
        : "image/jpeg";

    const currentUserMessage = hasImage
      ? {
          role: "user",
          content: [
            { type: "text", text: combinedText },
            {
              type: "image_url",
              image_url: {
                url: `data:${mimeType};base64,${String(imageBase64).trim()}`,
              },
            },
          ],
        }
      : {
          role: "user",
          content: combinedText,
        };

    const response = await fetch(VELONA_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${VELONA_API_KEY}`,
      },
      body: JSON.stringify({
        model: CHAT_MODEL,
        temperature: 0.7,
        max_tokens: 500,
        messages: [
          { role: "system", content: systemContent },
          ...formattedHistory,
          currentUserMessage,
        ],
      }),
    });

    const data = await response.json();
    if (!response.ok) {
      console.error("Velona error:", data);
      return res.status(response.status).json({
        error: data?.error?.message || "AI provider error",
      });
    }

    const reply = (data?.choices?.[0]?.message?.content || "").trim();
    res.json({ reply });

    if (userId) {
      (async () => {
        try {
          const merged = await extractAndMergeMemory(userId, cleanMessage, savedNotes);
          if (merged && merged !== savedNotes) {
            await supabase
              .from("user_memory")
              .upsert({ user_id: userId, notes: merged }, { onConflict: "user_id" });
          }
        } catch (err) {
          console.error("Auto-memory error:", err.message);
        }
      })();
    }
  } catch (err) {
    console.error("POST /chat error:", err.message);
    return res.status(500).json({ error: "Server error during chat" });
  }
});

// PDF upload & text extraction route
app.post("/upload", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded" });
    }
    const text = await extractPdfText(req.file.buffer);
    return res.json({ text });
  } catch (err) {
    console.error("POST /upload error:", err);
    return res.status(500).json({ error: "Failed to parse PDF" });
  }
});

// Text-to-Speech (TTS) route: Gemini TTS (main) -> FALLBACK_TTS_* (backup)
app.post("/tts", async (req, res) => {
  const { text, voice = "autumn" } = req.body || {};
  const cleanText = String(text || "").trim();
  if (!cleanText) {
    return res.status(400).json({ error: "Text is required" });
  }

  // 1. Main: Gemini TTS
  const geminiKey = process.env.GEMINI_API_KEY;
  const geminiModel = process.env.GEMINI_TTS_MODEL || "gemini-3.8-flash-lite-tts";
  const geminiVoice = process.env.GEMINI_TTS_VOICE || "Leda";

  if (geminiKey) {
    try {
      const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${geminiModel}:generateContent`;
      const gRes = await fetch(geminiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": geminiKey,
        },
        body: JSON.stringify({
          contents: [
            {
              parts: [{ text: cleanText }],
            },
          ],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: geminiVoice },
              },
            },
          },
        }),
      });

      if (gRes.ok) {
        const gData = await gRes.json();
        const audioPart = gData?.candidates?.[0]?.content?.parts?.find(
          (p) => p?.inlineData?.data
        );

        if (audioPart?.inlineData?.data) {
          const audioBuffer = Buffer.from(audioPart.inlineData.data, "base64");
          res.setHeader("Content-Type", audioPart.inlineData.mimeType || "audio/wav");
          res.setHeader("X-TTS-Provider", "gemini");
          return res.send(audioBuffer);
        }
        console.warn("Gemini TTS returned 200 without inline audio data");
      } else {
        const errText = await gRes.text();
        console.warn(`Gemini TTS failed (${gRes.status}), switching to backup:`, errText);
      }
    } catch (gErr) {
      console.warn("Gemini TTS threw, switching to backup:", gErr?.message || gErr);
    }
  }

  // 2. Backup: FALLBACK_TTS_*
  const ttsUrl = process.env.FALLBACK_TTS_URL;
  const ttsKey = process.env.FALLBACK_TTS_API_KEY;
  const ttsModel = process.env.FALLBACK_TTS_MODEL || "tts-1";
  const fallbackVoice = ALLOWED_FALLBACK_VOICES.has(voice)
    ? voice
    : process.env.FALLBACK_TTS_VOICE || "autumn";

  if (!ttsUrl || !ttsKey) {
    return res.status(500).json({ error: "No TTS provider available" });
  }

  try {
    const r = await fetch(ttsUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ttsKey}`,
      },
      body: JSON.stringify({
        model: ttsModel,
        input: cleanText,
        voice: fallbackVoice,
        response_format: "wav",
      }),
    });

    if (!r.ok) {
      const errText = await r.text();
      console.error("Backup TTS provider error:", r.status, errText);
      return res.status(r.status).json({
        error: "Backup TTS request failed",
        detail: errText.slice(0, 300),
      });
    }

    const contentType = r.headers.get("content-type") || "audio/wav";
    const audioBuffer = Buffer.from(await r.arrayBuffer());
    res.setHeader("Content-Type", contentType);
    res.setHeader("X-TTS-Provider", "fallback");
    return res.send(audioBuffer);
  } catch (err) {
    console.error("POST /tts backup error:", err);
    return res.status(500).json({
      error: "Server error during TTS",
      detail: err?.message || String(err),
    });
  }
});

app.listen(PORT, () => {
  console.log(`Goji AI server running on port ${PORT}`);
});
