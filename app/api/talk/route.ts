import { NextRequest, NextResponse } from "next/server";
import { MongoClient } from "mongodb";
import { jwtVerify } from "jose";
import { checkRateLimit, hasSameOrigin, requestBodyTooLarge } from "../../../lib/security";

export const maxDuration = 35;
let client: Promise<MongoClient> | null = null;
async function db() {
  if (!process.env.MONGODB_URI) throw new Error("MongoDB is not configured.");
  if (!client) client = new MongoClient(process.env.MONGODB_URI).connect();
  return (await client).db(process.env.MONGODB_DB || "innerward");
}
async function uid(req: NextRequest) {
  try {
    const token = req.cookies.get("innerward_session")?.value;
    if (!token || !process.env.AUTH_SECRET || process.env.AUTH_SECRET.length < 32) return null;
    const verified = await jwtVerify(token, new TextEncoder().encode(process.env.AUTH_SECRET));
    return typeof verified.payload.sub === "string" ? verified.payload.sub : null;
  } catch { return null; }
}
function json(data: unknown, status = 200) {
  const response = NextResponse.json(data, { status });
  response.headers.set("Cache-Control", "no-store, max-age=0");
  return response;
}
export async function GET(req: NextRequest) {
  const userId = await uid(req);
  if (!userId) return json({ error: "Sign in to use Talk." }, 401);
  try {
    const record = await (await db()).collection("conversations").findOne({ userId }, { projection: { _id: 0, userId: 0 } });
    return json({ messages: Array.isArray(record?.messages) ? record.messages.slice(-40) : [] });
  } catch (error) {
    console.error("Innerward conversation load failed", error);
    return json({ error: "Couldn't load your conversation history." }, 500);
  }
}
export async function POST(req: NextRequest) {
  if (!hasSameOrigin(req)) return json({ error: "Cross-origin request blocked." }, 403);
  if (requestBodyTooLarge(req, 65536)) return json({ error: "Request is too large." }, 413);
  const userId = await uid(req);
  if (!userId) return json({ error: "Sign in to use Talk." }, 401);
  try {
    if (!await checkRateLimit(req, "talk", 30, 3600000, userId)) return json({ error: "Too many messages in a short period. Please try again later." }, 429);
    const body = await req.json();
    const incoming = Array.isArray(body.messages) ? body.messages.slice(-12).map((m: any) => ({
      role: m?.role === "assistant" ? "assistant" : "user",
      content: String(m?.content || "").slice(0, 4000)
    })).filter((m: any) => m.content.trim()) : [];
    if (!incoming.length || incoming[incoming.length - 1].role !== "user") return json({ error: "Write a message before sending." }, 400);
    const database = await db();
    const [vision, entries, goals, reflections] = await Promise.all([
      database.collection("visions").findOne({ userId }),
      database.collection("entries").find({ userId }).sort({ createdAt: -1 }).limit(4).toArray(),
      database.collection("goals").find({ userId }).sort({ createdAt: -1 }).limit(5).toArray(),
      database.collection("reflections").find({ userId }).sort({ createdAt: -1 }).limit(3).toArray()
    ]);
    const system = `You are Innerward's future-self companion. Speak as a kind, grounded imagined version of the user five years in the future, while being transparent that you are an AI roleplay and cannot know or guarantee the future. Ask one thoughtful question at a time when helpful. Avoid shame, pressure, unrealistic guarantees, or generic hustle advice. Offer practical next steps that respect the user's time and circumstances. If the user has not defined a vision, help them explore their values, interests, strengths, motivations, relationships and faith if they bring it up; never force a purpose onto them. Treat personal notes as private context and do not quote them unnecessarily. Recent context: ${JSON.stringify({
      vision: vision ? { summary: vision.summary, answers: vision.answers, milestones: vision.milestones, tasks: (vision.dailyTasks || []).slice(0, 6) } : null,
      journal: entries.map((e: any) => ({ title: e.title, content: String(e.content || "").slice(0, 700), mood: e.mood })),
      goals: goals.map((g: any) => ({ title: g.title, content: String(g.content || "").slice(0, 300), progress: g.progress })),
      reflections: reflections.map((r: any) => ({ title: r.title, content: String(r.content || "").slice(0, 500) }))
    }).slice(0, 8000)}`;
    const geminiKey = process.env.GEMINI_API_KEY;
    const gatewayKey = process.env.AI_GATEWAY_API_KEY;
    const openaiKey = process.env.OPENAI_API_KEY;
    if (!geminiKey && !gatewayKey && !openaiKey) return json({ error: "Talk is not configured. Add GEMINI_API_KEY to Vercel and redeploy." }, 503);
    let reply = "";
    if (geminiKey) {
      const model = (process.env.GEMINI_MODEL || "gemini-2.5-flash").trim();
      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiKey)}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: system + "\\n\\nConversation:\\n" + incoming.map((m: any) => (m.role === "assistant" ? "Future self" : "User") + ": " + m.content).join("\\n") + "\\nReply as the future-self companion to the user's latest message." }] }], generationConfig: { temperature: 0.7, maxOutputTokens: 900 } }),
        signal: AbortSignal.timeout(28000)
      });
      const out = await response.json().catch(() => ({}));
      if (!response.ok) {
        console.error("Innerward Talk Gemini error", response.status, JSON.stringify(out).slice(0, 1000));
        return json({ error: response.status === 429 ? "Gemini usage limit reached. Please check your Google AI Studio quota." : response.status === 401 || response.status === 403 ? "Gemini rejected the API key. Check GEMINI_API_KEY in Vercel." : response.status === 404 ? "The Gemini model was not found. Set GEMINI_MODEL to gemini-2.5-flash or remove the variable." : "Gemini could not reply right now. Please try again." }, 502);
      }
      reply = String(out?.candidates?.[0]?.content?.parts?.map((p: any) => p.text || "").join("") || "").trim();
    } else {
      const key = gatewayKey || openaiKey!;
      const url = gatewayKey ? "https://ai-gateway.vercel.sh/v1/chat/completions" : "https://api.openai.com/v1/chat/completions";
      const model = gatewayKey ? (process.env.AI_GATEWAY_MODEL || "openai/gpt-4o-mini") : (process.env.OPENAI_MODEL || "gpt-4o-mini");
      const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + key }, body: JSON.stringify({ model, messages: [{ role: "system", content: system }, ...incoming], temperature: 0.7, max_tokens: 900 }), signal: AbortSignal.timeout(28000) });
      const out = await response.json().catch(() => ({}));
      if (!response.ok) return json({ error: response.status === 429 ? "The AI service usage limit was reached." : "The AI provider could not reply. Check its API key and model in Vercel." }, 502);
      reply = String(out?.choices?.[0]?.message?.content || "").trim();
    }
    if (!reply) return json({ error: "The AI returned an empty reply. Please try again." }, 502);
    const messages = [...incoming, { role: "assistant", content: reply }].slice(-40).map((m: any) => ({ ...m, createdAt: new Date() }));
    await database.collection("conversations").updateOne({ userId }, { $set: { userId, messages, updatedAt: new Date() }, $setOnInsert: { createdAt: new Date() } }, { upsert: true });
    return json({ reply, messages });
  } catch (error) {
    console.error("Innerward Talk request failed", error);
    const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return json({ error: timeout ? "The AI took too long to respond. Your earlier messages are safe; please try again." : "Couldn't connect to the AI right now. Please try again." }, timeout ? 504 : 500);
  }
}
