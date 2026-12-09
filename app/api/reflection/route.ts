import { NextRequest, NextResponse } from "next/server";
import { MongoClient, ObjectId } from "mongodb";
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
    const v = await jwtVerify(token, new TextEncoder().encode(process.env.AUTH_SECRET));
    return typeof v.payload.sub === "string" ? v.payload.sub : null;
  } catch { return null; }
}
export async function POST(req: NextRequest) {
  if (!hasSameOrigin(req)) return NextResponse.json({ error: "Cross-origin request blocked." }, { status: 403 });
  if (requestBodyTooLarge(req, 16384)) return NextResponse.json({ error: "Request is too large." }, { status: 413 });
  const userId = await uid(req);
  if (!userId) return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  try {
    if (!await checkRateLimit(req, "reflection", 10, 3600000, userId)) return NextResponse.json({ error: "Too many requests. Please try again later." }, { status: 429 });
    const body = await req.json();
    if (!ObjectId.isValid(String(body.entryId || ""))) return NextResponse.json({ error: "Invalid journal entry." }, { status: 400 });
    const database = await db();
    const entry = await database.collection("entries").findOne({ _id: new ObjectId(body.entryId), userId });
    if (!entry) return NextResponse.json({ error: "Journal entry not found." }, { status: 404 });
    let reflection = "I remember that this mattered enough for you to write it down. You don't have to solve everything at once. What is one thing this moment is showing you about what you need, value, or want to change?";
    const key = process.env.GEMINI_API_KEY;
    if (key) {
      const model = (process.env.GEMINI_MODEL || "gemini-2.5-flash").trim();
      const prompt = `Write a brief, specific reflection (60-100 words) from the user's imagined future self responding to this journal entry. Be warm, honest and practical, not falsely certain or overly positive. Mention a concrete detail from the entry. End with at most one gentle question. This is AI roleplay, not a real prediction. Journal title: ${String(entry.title || "").slice(0, 200)}. Mood: ${String(entry.mood || "").slice(0, 80)}. Entry: ${String(entry.content || "").slice(0, 2500)}`;
      try {
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { temperature: 0.7, maxOutputTokens: 350 } }),
          signal: AbortSignal.timeout(24000)
        });
        const out = await r.json().catch(() => ({}));
        const generated = String(out?.candidates?.[0]?.content?.parts?.map((p: any) => p.text || "").join("") || "").trim();
        if (r.ok && generated) reflection = generated.slice(0, 1200);
        else console.error("Innerward journal reflection provider error", r.status, JSON.stringify(out).slice(0, 700));
      } catch (e) { console.error("Innerward journal reflection unavailable", e); }
    }
    await database.collection("entries").updateOne({ _id: entry._id, userId }, { $set: { futureReflection: reflection, reflectedAt: new Date() } });
    return NextResponse.json({ futureReflection: reflection }, { headers: { "Cache-Control": "no-store, max-age=0" } });
  } catch (e) {
    console.error("Innerward journal reflection failed", e);
    return NextResponse.json({ error: "Couldn't create a reflection for this entry." }, { status: 500 });
  }
}
