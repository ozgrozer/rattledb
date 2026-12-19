import { NextResponse, type NextRequest } from "next/server";
import { desc, eq } from "drizzle-orm";
import { db, users } from "@/db";

export const runtime = "nodejs";

// GET /api/users -> list users, newest first
export async function GET() {
  const rows = await db.select().from(users).orderBy(desc(users.id)).limit(100);
  return NextResponse.json(rows);
}

// POST /api/users { "name": "Ada", "email": "ada@example.com" } -> created user
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as { name?: unknown; email?: unknown } | null;
  if (!body || typeof body.name !== "string" || typeof body.email !== "string") {
    return NextResponse.json({ error: "name and email are required" }, { status: 400 });
  }
  try {
    const [created] = await db
      .insert(users)
      .values({ name: body.name, email: body.email })
      .returning();
    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/UNIQUE/i.test(message) || /UNIQUE/i.test(String((err as { cause?: unknown })?.cause))) {
      return NextResponse.json({ error: "email already exists" }, { status: 409 });
    }
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

// DELETE /api/users?id=1
export async function DELETE(req: NextRequest) {
  const id = Number(req.nextUrl.searchParams.get("id"));
  if (!Number.isInteger(id)) {
    return NextResponse.json({ error: "id query parameter is required" }, { status: 400 });
  }
  const deleted = await db.delete(users).where(eq(users.id, id)).returning({ id: users.id });
  if (deleted.length === 0) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(deleted[0]);
}
