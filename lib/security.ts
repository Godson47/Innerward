import { createHash } from "node:crypto";
import { MongoClient } from "mongodb";
import type { NextRequest } from "next/server";

let clientPromise: Promise<MongoClient> | null = null;
let ttlIndexPromise: Promise<string> | null = null;

function clientIp(req: NextRequest) {
  // Vercel supplies x-real-ip at the edge. Do not trust arbitrary client-supplied
  // forwarded chains when the platform header is present.
  return req.headers.get("x-real-ip")?.trim()
    || req.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
    || "unknown";
}

export function hasSameOrigin(req: NextRequest) {
  const origin = req.headers.get("origin");
  if (origin) {
    try {
      if (new URL(origin).origin !== req.nextUrl.origin) return false;
    } catch {
      return false;
    }
  }
  if (!origin && req.headers.get("sec-fetch-site") === "cross-site") return false;
  return true;
}

export function requestBodyTooLarge(req: NextRequest, maxBytes: number) {
  const length = Number(req.headers.get("content-length") || 0);
  return Number.isFinite(length) && length > maxBytes;
}

/**
 * MongoDB-backed fixed-window throttling. The unique _id makes increments atomic
 * across serverless instances, unlike an in-memory map. Returns false when the
 * limit is reached; infrastructure errors throw so callers can fail closed.
 */
export async function checkRateLimit(
  req: NextRequest,
  scope: string,
  limit: number,
  windowMs: number,
  subject?: string
) {
  if (!process.env.MONGODB_URI) throw new Error("Rate limiting is not configured.");
  if (!clientPromise) clientPromise = new MongoClient(process.env.MONGODB_URI).connect();
  const database = (await clientPromise).db(process.env.MONGODB_DB || "innerward");
  if (!ttlIndexPromise) {
    ttlIndexPromise = database.collection("securityRateLimits").createIndex(
      { expiresAt: 1 },
      { expireAfterSeconds: 0, name: "security_rate_limit_ttl" }
    );
  }
  await ttlIndexPromise;

  const now = Date.now();
  const windowStart = Math.floor(now / windowMs);
  const identity = subject || clientIp(req);
  const digest = createHash("sha256").update(`${scope}:${identity}:${windowStart}`).digest("hex");
  const bucketId = `${scope}:${digest}`;
  const expiresAt = new Date((windowStart + 1) * windowMs + 60_000);
  const collection = database.collection<{ _id: string; count?: number; expiresAt?: Date; scope?: string; createdAt?: Date }>("securityRateLimits");
  await collection.updateOne(
    { _id: bucketId },
    { $inc: { count: 1 }, $setOnInsert: { expiresAt, scope, createdAt: new Date(now) } },
    { upsert: true }
  );
  const bucket = await collection.findOne({ _id: bucketId }, { projection: { count: 1 } });
  return Number(bucket?.count || 0) <= limit;
}
