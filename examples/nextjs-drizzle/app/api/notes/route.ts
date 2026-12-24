import { NextResponse, type NextRequest } from "next/server";
import { desc } from "drizzle-orm";
import { db, ensureSchema, notes } from "@/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// GET /api/notes -> all notes, most recently updated first
export async function GET() {
  await ensureSchema();
  const rows = await db
    .select()
    .from(notes)
    .orderBy(desc(notes.updatedAt), desc(notes.id));
  return NextResponse.json(rows);
}

// POST /api/notes { "content"?: "..." } -> created note (content defaults to "")
export async function POST(req: NextRequest) {
  const raw = await req.text();
  let body: { content?: unknown } = {};
  if (raw.trim() !== "") {
    try {
      body = JSON.parse(raw) as { content?: unknown };
    } catch {
      return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
    }
  }
  if (body === null || typeof body !== "object") body = {};
  if (body.content !== undefined && typeof body.content !== "string") {
    return NextResponse.json({ error: "content must be a string" }, { status: 400 });
  }
  await ensureSchema();
  const now = new Date();
  const [created] = await db
    .insert(notes)
    .values({ content: (body.content as string | undefined) ?? "", createdAt: now, updatedAt: now })
    .returning();
  return NextResponse.json(created, { status: 201 });
}
