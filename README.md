# Innerward
Responsive personal-growth companion built with Next.js 14, TypeScript and MongoDB Atlas. Features email/password registration, bcrypt password hashes, signed HTTP-only sessions, private journal/goal/reflection/time-capsule records, responsive dashboard and optional server-side AI Talk.

## Setup
Use Node.js 20+. Run npm install, copy .env.example to .env.local, set MONGODB_URI, MONGODB_DB=innerward and AUTH_SECRET (random string, at least 32 chars). Optionally set OPENAI_API_KEY and OPENAI_MODEL to enable Talk. Run npm run dev; verify with npm run typecheck and npm run build.

## Vercel
Set the same environment variables in Vercel Project Settings → Environment Variables. Ensure MongoDB Atlas network access permits Vercel connections. Never commit secrets. Before inviting public users, add rate limiting, email verification/password recovery, account deletion and legal review. Talk is disabled until a valid model API key is configured; it returns an explicit message rather than fake responses.