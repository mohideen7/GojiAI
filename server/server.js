const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const { createClient } = require("@supabase/supabase-js");

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: "10mb" }));

// Supabase setup
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY
);

const VELONA_URL = "https://velona.in/v1/chat/completions";
const VELONA_API_KEY = process.env.VELONA_API_KEY;
const CHAT_MODEL = process.env.CHAT_MODEL || "openai/gpt-4o-mini";

const SYSTEM_PROMPT = `You are Goji AI, a warm, witty Miku x Gojira AI companion.
Keep replies concise, natural, and helpful. Use the user's saved memory naturally without explicitly saying "according to my memory database."`;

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
    const { userId, message, history = [] } = req.body;
    if (!message || !String(message).trim()) {
      return res.status(400).json({ error: "Message is required" });
    }

    // 1. Load existing memory from Supabase
    let savedNotes = "";
    if (userId) {
      const { data } = await supabase
        .from("user_memory")
        .select("notes")
        .eq("user_id", userId)
        .maybeSingle();
      savedNotes = data?.notes || "";
    }

    // 2. Build system prompt with saved memory
    const systemContent = savedNotes
      ? `${SYSTEM_PROMPT}\n\nUser memory:\n${savedNotes}`
      : SYSTEM_PROMPT;

    // Format short recent history if provided
    const formattedHistory = Array.isArray(history)
      ? history
          .slice(-8)
          .filter((m) => m && m.content)
          .map((m) => ({
            role: m.role === "assistant" || m.sender === "ai" ? "assistant" : "user",
            content: String(m.content),
          }))
      : [];

    // 3. Call Velona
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
          { role: "user", content: String(message).trim() },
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

    // 4. Non-blocking background auto-memory extraction
    if (userId) {
      (async () => {
        try {
          const merged = await extractAndMergeMemory(userId, String(message), savedNotes);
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

app.listen(PORT, () => {
  console.log(`Goji AI server running on port ${PORT}`);
});