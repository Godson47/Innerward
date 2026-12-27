import { NextRequest, NextResponse } from "next/server";
import { MongoClient } from "mongodb";
import { jwtVerify } from "jose";
import { checkRateLimit, hasSameOrigin, requestBodyTooLarge } from "../../../lib/security";

export const maxDuration = 60;
const COOKIE = "innerward_session";
let client: Promise<MongoClient> | null = null;

async function database() {
  if (!process.env.MONGODB_URI) throw new Error("MongoDB is not configured.");
  if (!client) client = new MongoClient(process.env.MONGODB_URI).connect();
  return (await client).db(process.env.MONGODB_DB || "innerward");
}
async function userId(req: NextRequest) {
  try {
    const token = req.cookies.get(COOKIE)?.value;
    if (!token || !process.env.AUTH_SECRET || process.env.AUTH_SECRET.length < 32) return null;
    const verified = await jwtVerify(token, new TextEncoder().encode(process.env.AUTH_SECRET));
    return String(verified.payload.sub || "") || null;
  } catch { return null; }
}
function provider() {
  const gemini = Boolean(process.env.GEMINI_API_KEY);
  const gateway = Boolean(process.env.AI_GATEWAY_API_KEY) && !gemini;
  const key = gemini ? process.env.GEMINI_API_KEY : gateway ? process.env.AI_GATEWAY_API_KEY : process.env.OPENAI_API_KEY;
  const url = gateway ? "https://ai-gateway.vercel.sh/v1/chat/completions" : gemini ? "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions" : "https://api.openai.com/v1/chat/completions";
  const model = gateway ? (process.env.AI_GATEWAY_MODEL || "openai/gpt-4o-mini") : gemini ? (process.env.GEMINI_MODEL || "gemini-2.5-flash").trim() : (process.env.OPENAI_MODEL || "gpt-4o-mini");
  return { key, url, model };
}
export async function GET(req: NextRequest) {
  const id = await userId(req);
  if (!id) return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  try {
    const vision = await (await database()).collection("visions").findOne({ userId: id });
    return NextResponse.json({ vision: vision ? { ...vision, _id: vision._id.toString() } : null }, { headers: { "Cache-Control": "no-store, max-age=0" } });
  } catch { return NextResponse.json({ error: "Unable to load your vision." }, { status: 500 }); }
}
export async function POST(req: NextRequest) {
  if (!hasSameOrigin(req)) return NextResponse.json({ error: "Cross-origin request blocked." }, { status: 403 });
  if (requestBodyTooLarge(req, 65536)) return NextResponse.json({ error: "Request is too large." }, { status: 413 });
  const id = await userId(req);
  if (!id) return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  try {
    const body = await req.json();
    const allowed = await checkRateLimit(req, body.action === "complete" ? "vision-task" : "vision-generate", body.action === "complete" ? 60 : 5, body.action === "complete" ? 60000 : 3600000, id);
    if (!allowed) return NextResponse.json({ error: "Too many requests. Please wait before trying again." }, { status: 429 });
    const collection = (await database()).collection("visions");
    if (body.action === "complete") {
      const index = Number(body.index);
      if (!Number.isInteger(index) || index < 0 || index > 13) return NextResponse.json({ error: "Invalid task." }, { status: 400 });
      const existing = await collection.findOne({ userId: id });
      if (!existing || !Array.isArray(existing.dailyTasks) || !existing.dailyTasks[index]) return NextResponse.json({ error: "Task not found." }, { status: 404 });
      const tasks = existing.dailyTasks;
      tasks[index].done = Boolean(body.done);
      tasks[index].completedAt = body.done ? new Date() : null;
      await collection.updateOne({ userId: id }, { $set: { dailyTasks: tasks, updatedAt: new Date() } });
      return NextResponse.json({ ok: true, dailyTasks: tasks }, { headers: { "Cache-Control": "no-store, max-age=0" } });
    }
    const v = body.vision || {};
    const answers = {
      future: String(v.future || "").trim().slice(0, 3000),
      why: String(v.why || "").trim().slice(0, 3000),
      current: String(v.current || "").trim().slice(0, 3000),
      obstacles: String(v.obstacles || "").trim().slice(0, 3000),
      time: String(v.time || "").trim().slice(0, 200),
      focus: Array.isArray(v.focus) ? v.focus.map((x: unknown) => String(x).slice(0, 60)).slice(0, 6) : []
    };
    if (!answers.future || !answers.why || !answers.current || !answers.time) {
      return NextResponse.json({ error: "Please answer the required questions first." }, { status: 400 });
    }
    const { key, url, model } = provider();
    if (!key) return NextResponse.json({ error: "Gemini is not configured. Add GEMINI_API_KEY in Vercel, then redeploy." }, { status: 503 });
    const prompt = `Design a highly personalized five-year roadmap and first 7-day action plan. CRITICAL: the user’s chosen future is the organizing principle for every milestone, task and recommendation. Identify the exact target profession/career/role or life outcome from future, focus and current answers (examples: medical doctor, professional footballer, software engineer, entrepreneur, researcher, artist or exploratory goal). Tailor advice to that domain, current stage, resources, obstacles, available time and location if stated. Never produce generic self-help filler such as wake up early, stand up, drink water, believe in yourself, read a book, or write a journal unless explicitly relevant to the chosen path. For a doctor: include appropriate training/qualification steps, clinical learning, supervised experience, exams/licensing requirements relevant to their stated location and patient-safety boundaries; never advise unsupervised diagnosis or treatment. For football: include position-specific technical practice, ball mastery, fitness/recovery, match analysis, team/coach feedback, competitive match exposure and realistic pathways/trials appropriate to age/stage. For other careers, choose real domain-specific practice, portfolio/work samples, credentials, mentors, auditions/trials, networking or market validation as appropriate. Do not assume qualifications, money, equipment or access; use current/obstacles/time answers to make actions feasible. Every task must be concrete, observable, achievable within the user’s time, explicitly connected to their chosen path and a roadmap milestone, and explain what output/evidence counts as done. Avoid repeating tasks. If the target is too vague, make the first tasks specific exploration/clarification steps based on stated interests rather than generic habits. Never promise outcomes. Return ONLY valid JSON with keys: summary (string), milestones (array of exactly 5 objects: year (number 1-5), title (string), description (string), actions (array of 2-3 strings)), dailyTasks (array of exactly 14 objects: day (number 1-7, two tasks per day), title (string), description (string), minutes (number 5-120), why (string), done (boolean false)). User answers: ${JSON.stringify(answers)}`;
    const isGemini = Boolean(process.env.GEMINI_API_KEY);
    let usedModel = model;
    const callGemini = (modelName: string) => fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(key!)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "You are Innerward's future-self planning guide: warm, practical, grounded and never shaming. You are an AI simulation, not a real prediction. Return valid JSON only. " + prompt }] }],
        generationConfig: { responseMimeType: "application/json", temperature: 0.4, maxOutputTokens: 6000 }
      }),
      signal: AbortSignal.timeout(52000)
    });
    let response: Response;
    if (isGemini) {
      response = await callGemini(model);
      // Recover automatically when a stale Vercel GEMINI_MODEL value points to a retired/unknown model,
      // or when Google's selected model endpoint is temporarily unavailable.
      if (response.status === 404 || response.status >= 500) {
        const fallbackModels = ["gemini-3.8-flash", "gemini-3.5-flash-lite"].filter((candidate) => candidate !== model);
        for (const fallbackModel of fallbackModels) {
          const retry = await callGemini(fallbackModel);
          response = retry;
          usedModel = fallbackModel;
          if (retry.ok || (retry.status !== 404 && retry.status < 500)) break;
        }
      }
    } else {
      response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
        body: JSON.stringify({
          model, temperature: 0.4,
          messages: [
            { role: "system", content: "You are Innerward's future-self planning guide: warm, practical, grounded and never shaming. You are an AI simulation, not a real prediction. Return valid JSON only." },
            { role: "user", content: prompt }
          ],
          response_format: { type: "json_object" }
        }),
        signal: AbortSignal.timeout(52000)
      });
    }
    const output = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error("Innerward vision provider error", response.status, JSON.stringify(output).slice(0, 1200));
      const providerMessage = String(output?.error?.message || output?.message || "");
      const message = response.status === 401 || response.status === 403
        ? "Gemini rejected the API key. Check that GEMINI_API_KEY is valid and has no extra spaces in Vercel."
        : response.status === 404
        ? "The configured Gemini model was not found. The automatic fallback also failed; remove GEMINI_MODEL in Vercel or set it to gemini-2.5-flash."
        : response.status === 429
        ? "Gemini's quota or rate limit was reached. Check usage and billing/quotas in Google AI Studio, then try again."
        : response.status >= 500
        ? "Google’s AI service is temporarily unavailable, even after trying a fallback model. Please try again shortly."
        : "Gemini could not create the roadmap. " + providerMessage.slice(0, 220);
      return NextResponse.json({ error: message }, { status: 502 });
    }
    const raw = isGemini
      ? String(output?.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text || "").join("") || "")
      : String(output?.choices?.[0]?.message?.content || "");
    const clean = raw.replace(/^\\s*```(?:json)?/i, "").replace(/```\\s*$/, "").trim();
    let plan: any;
    try { plan = JSON.parse(clean); }
    catch {
      console.error("Innerward roadmap returned invalid JSON", clean.slice(0, 500));
      return NextResponse.json({ error: "Gemini responded, but the roadmap format was invalid. Please try again." }, { status: 502 });
    }
    if (!Array.isArray(plan.milestones) || !Array.isArray(plan.dailyTasks)) {
      return NextResponse.json({ error: "Gemini returned an incomplete roadmap. Please try again." }, { status: 502 });
    }
    const doc = {
      userId: id, answers,
      summary: String(plan.summary || "A path built around the life you want.").slice(0, 2000),
      milestones: plan.milestones.slice(0, 5).map((m: Record<string, unknown>, i: number) => ({
        year: Math.max(1, Math.min(5, Number(m.year) || i + 1)),
        title: String(m.title || "A meaningful milestone").slice(0, 180),
        description: String(m.description || "").slice(0, 1200),
        actions: Array.isArray(m.actions) ? m.actions.map((x: unknown) => String(x).slice(0, 300)).slice(0, 3) : []
      })),
      dailyTasks: plan.dailyTasks.slice(0, 14).map((t: Record<string, unknown>, i: number) => ({
        day: Math.max(1, Math.min(7, Number(t.day) || Math.floor(i / 2) + 1)),
        title: String(t.title || "Take one small step").slice(0, 180),
        description: String(t.description || "").slice(0, 1000),
        minutes: Math.max(5, Math.min(240, Number(t.minutes) || 20)),
        why: String(t.why || "").slice(0, 500),
        done: false
      })),
      updatedAt: new Date()
    };
    const saved = await collection.findOneAndUpdate(
      { userId: id },
      { $set: doc, $setOnInsert: { createdAt: new Date() } },
      { upsert: true, returnDocument: "after" }
    );
    return NextResponse.json({ vision: saved ? { ...saved, _id: saved._id.toString() } : doc }, { headers: { "Cache-Control": "no-store, max-age=0" } });
  } catch (e) {
    console.error("Innerward vision generation failed", e);
    const timeout = e instanceof Error && e.name === "TimeoutError";
    return NextResponse.json({ error: timeout ? "Creating your roadmap took too long. Please try again." : "We couldn't create your roadmap. Please try again." }, { status: 500 });
  }
}
