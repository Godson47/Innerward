import { NextRequest, NextResponse } from "next/server";
import { MongoClient } from "mongodb";
import { jwtVerify } from "jose";
import { checkRateLimit } from "../../../lib/security";

export const maxDuration = 45;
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
    const result = await jwtVerify(token, new TextEncoder().encode(process.env.AUTH_SECRET));
    return typeof result.payload.sub === "string" ? result.payload.sub : null;
  } catch { return null; }
}
function json(data: unknown, status = 200) {
  const r = NextResponse.json(data, { status });
  r.headers.set("Cache-Control", "no-store, max-age=0");
  return r;
}
export async function GET(req: NextRequest) {
  const userId = await uid(req);
  if (!userId) return json({ error: "Sign in required." }, 401);
  try {
    if (!await checkRateLimit(req, "daily-message", 20, 3600000, userId)) return json({ error: "Too many requests. Please try again later." }, 429);
    const database = await db();
    const today = new Date().toISOString().slice(0, 10);
    const cache = database.collection("dailyMessages");
    const existing = await cache.findOne({ userId, date: today }, { projection: { _id: 0, userId: 0 } });
    if (existing) return json({ daily: existing });

    const [vision, entries, goals, reflections, olderEntries] = await Promise.all([
      database.collection("visions").findOne({ userId }),
      database.collection("entries").find({ userId }).sort({ createdAt: -1 }).limit(3).toArray(),
      database.collection("goals").find({ userId }).sort({ createdAt: -1 }).limit(5).toArray(),
      database.collection("reflections").find({ userId }).sort({ createdAt: -1 }).limit(2).toArray(),
      database.collection("entries").find({ userId, createdAt: { $lt: new Date(Date.now() - 14 * 86400000) } }).sort({ createdAt: 1 }).limit(1).toArray()
    ]);
    const task = Array.isArray(vision?.dailyTasks) ? vision.dailyTasks.find((t: any) => Number(t.day) === Math.min(7, Math.max(1, Math.floor((Date.now() - new Date(vision.createdAt || vision.updatedAt || Date.now()).getTime()) / 86400000) + 1))) : null;
    const fallback = {
      message: vision
        ? `I'm proud of you for continuing to show up. You told me you want to work toward: ${String(vision.answers?.future || vision.summary || "a life that feels more like your own").slice(0, 240)}. You don't have to solve the whole future today. ${task?.title ? "For today, keep it simple: " + String(task.title).slice(0, 200) : "Choose one small action that makes tomorrow easier."} Begin where you are, and let that be enough for this morning.`
        : "You don't need to know your whole direction yet. Pay attention to what gives you energy, what you care about, and what you keep returning to. Today, take ten quiet minutes to notice one thing you'd like more of in your life. Curiosity is a valid beginning.",
      affirmation: "I can take one honest step without having every answer.",
      missions: task ? [String(task.title), "Give yourself five quiet minutes to notice how you feel.", "At the end of the day, write down one thing you learned."] : ["Write down one thing you want more of in your life.", "Spend ten minutes exploring a skill or interest that draws you in.", "Notice one small thing that went better than expected."],
      date: today,
      generatedBy: "fallback"
    };
    let daily = fallback;
    const key = process.env.GEMINI_API_KEY;
    if (key) {
      const model = (process.env.GEMINI_MODEL || "gemini-2.5-flash").trim();
      const context = {
        vision: vision ? { summary: vision.summary, answers: vision.answers, milestones: vision.milestones, todayTask: task } : null,
        recentJournal: entries.map((e: any) => ({ title: e.title, content: String(e.content || "").slice(0, 700), mood: e.mood, date: e.createdAt })),
        goals: goals.map((g: any) => ({ title: g.title, content: String(g.content || "").slice(0, 300), progress: g.progress })),
        reflections: reflections.map((r: any) => ({ title: r.title, content: String(r.content || "").slice(0, 500) })),
        olderJournalMemory: olderEntries.map((e: any) => ({ title: e.title, content: String(e.content || "").slice(0, 700), mood: e.mood, date: e.createdAt }))
      };
      try {
        const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: `Create today’s short, compassionate and HIGHLY DOMAIN-SPECIFIC Innerward future-self morning message using the saved vision, target career/role, milestones, current stage, available time, obstacles and today’s roadmap tasks. Advice must clearly belong to the user’s chosen path, not a generic self-improvement app. Infer the specific field from vision.answers.future, focus, milestones and task context. For a doctor, suggest relevant study, clinical learning or qualification preparation appropriate to their stage and jurisdiction; never suggest unsupervised practice. For football, suggest football-specific technical/tactical drills, position-relevant practice, match review, safe conditioning/recovery, coach feedback or realistic trials as appropriate. For other goals, name real tasks and deliverables from that field. Never use generic missions such as wake up early, drink water, stand up, be confident, read a book or journal unless explicitly connected to the chosen path. Prefer the saved task for today; if no roadmap exists, create three starter actions based on the stated goal and current level, not generic habits. Every mission must state a concrete action and a clear completion result. Speak as an imagined supportive future self without claiming actual future knowledge or guaranteed outcomes. Refer to real answers without inventing facts. Recall older journal notes only when meaningfully relevant. Keep message 70-120 words, affirmation one sentence and missions exactly 3 specific achievable actions. Return JSON only: {"message":"...","affirmation":"...","missions":["...","...","..."]}. Context: ${JSON.stringify(context).slice(0, 7000)}`}] }],
            generationConfig: { responseMimeType: "application/json", temperature: 0.7, maxOutputTokens: 1200 }
          }),
          signal: AbortSignal.timeout(25000)
        });
        const data = await response.json().catch(() => ({}));
        if (response.ok) {
          const raw = data?.candidates?.[0]?.content?.parts?.map((p: any) => p.text || "").join("");
          const parsed = JSON.parse(String(raw || "{}").replace(/^\s*```(?:json)?/i, "").replace(/```\s*$/, "").trim());
          if (typeof parsed.message === "string" && typeof parsed.affirmation === "string" && Array.isArray(parsed.missions)) {
            daily = { message: parsed.message.slice(0, 1800), affirmation: parsed.affirmation.slice(0, 300), missions: parsed.missions.slice(0, 3).map((x: unknown) => String(x).slice(0, 300)), date: today, generatedBy: "gemini" };
          } else {
            console.error("Gemini returned incomplete daily message");
          }
        } else {
          console.error("Innerward daily message Gemini error", response.status, JSON.stringify(data).slice(0, 800));
        }
      } catch (error) {
        console.error("Innerward daily message generation failed", error);
      }
    }
    await cache.updateOne({ userId, date: today }, { $set: { userId, ...daily, createdAt: new Date() } }, { upsert: true });
    return json({ daily });
  } catch (error) {
    console.error("Innerward daily message failed", error);
    return json({ error: "Unable to prepare today's message. Please try again." }, 500);
  }
}
