"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

type Note = {
  id: number;
  content: string;
  createdAt: string;
  updatedAt: string;
};

type SaveStatus = "idle" | "saving" | "saved" | "error";

const AUTOSAVE_MS = 350;

/** Sort like the API does: most recently updated first, then newest id. */
function sortNotes(list: Note[]): Note[] {
  return [...list].sort((a, b) => {
    const d = new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
    return d !== 0 ? d : b.id - a.id;
  });
}

function noteTitle(content: string): string {
  const line = content.split("\n").find((l) => l.trim() !== "");
  return line?.trim() || "New Note";
}

function notePreview(content: string): string {
  const lines = content.split("\n");
  const first = lines.findIndex((l) => l.trim() !== "");
  if (first === -1) return "No additional text";
  const rest = lines
    .slice(first + 1)
    .map((l) => l.trim())
    .filter((l) => l !== "")
    .join(" ");
  return rest || "No additional text";
}

function formatListDate(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(d.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
  });
}

function formatFullDate(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `Request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

export default function NotesApp() {
  const [notes, setNotes] = useState<Note[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [status, setStatus] = useState<SaveStatus>("idle");

  // Unsaved edits per note id, and the timers that will flush them.
  const pending = useRef(new Map<number, string>());
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const selected = useMemo(
    () => notes.find((n) => n.id === selectedId) ?? null,
    [notes, selectedId],
  );

  const save = useCallback(async (id: number): Promise<void> => {
    const timer = timers.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timers.current.delete(id);
    }
    if (!pending.current.has(id)) return;
    const content = pending.current.get(id)!;
    pending.current.delete(id);
    setStatus("saving");
    try {
      const updated = await api<Note>(`/api/notes/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ content }),
      });
      setNotes((prev) =>
        sortNotes(
          prev.map((n) =>
            n.id === id
              ? // Keep anything typed while the request was in flight.
                { ...updated, content: pending.current.get(id) ?? updated.content }
              : n,
          ),
        ),
      );
      if (!pending.current.has(id)) setStatus("saved");
    } catch {
      // Put the edit back so the next change (or switch) retries it.
      if (!pending.current.has(id)) pending.current.set(id, content);
      setStatus("error");
    }
  }, []);

  const flushAll = useCallback(() => {
    for (const id of [...pending.current.keys()]) void save(id);
  }, [save]);

  // Load notes on first render.
  useEffect(() => {
    let cancelled = false;
    api<Note[]>("/api/notes")
      .then((rows) => {
        if (cancelled) return;
        setNotes(sortNotes(rows));
        if (rows.length > 0) {
          const first = sortNotes(rows)[0];
          setSelectedId(first.id);
          setDraft(first.content);
        }
        setLoaded(true);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoadError(err instanceof Error ? err.message : String(err));
        setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Save pending edits when the page is hidden or closed.
  useEffect(() => {
    const onHide = () => {
      for (const [id, content] of pending.current) {
        pending.current.delete(id);
        void fetch(`/api/notes/${id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content }),
          keepalive: true,
        });
      }
    };
    window.addEventListener("pagehide", onHide);
    return () => window.removeEventListener("pagehide", onHide);
  }, []);

  const selectNote = useCallback(
    (note: Note) => {
      if (note.id === selectedId) return;
      if (selectedId !== null) void save(selectedId); // flush before switching
      setSelectedId(note.id);
      setDraft(pending.current.get(note.id) ?? note.content);
      setStatus("idle");
      requestAnimationFrame(() => textareaRef.current?.focus());
    },
    [save, selectedId],
  );

  const createNote = useCallback(async () => {
    if (selectedId !== null) await save(selectedId);
    try {
      const created = await api<Note>("/api/notes", { method: "POST", body: "{}" });
      setNotes((prev) => sortNotes([created, ...prev]));
      setSelectedId(created.id);
      setDraft(created.content);
      setStatus("idle");
      requestAnimationFrame(() => textareaRef.current?.focus());
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [save, selectedId]);

  const deleteSelected = useCallback(async () => {
    if (selectedId === null) return;
    const id = selectedId;
    const timer = timers.current.get(id);
    if (timer) clearTimeout(timer);
    timers.current.delete(id);
    pending.current.delete(id);
    try {
      await api<{ id: number }>(`/api/notes/${id}`, { method: "DELETE" });
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
      return;
    }
    const remaining = sortNotes(notes.filter((n) => n.id !== id));
    setNotes(remaining);
    const next = remaining[0] ?? null;
    setSelectedId(next?.id ?? null);
    setDraft(next ? (pending.current.get(next.id) ?? next.content) : "");
    setStatus("idle");
  }, [notes, selectedId]);

  const onChange = useCallback(
    (value: string) => {
      setDraft(value);
      if (selectedId === null) return;
      const id = selectedId;
      pending.current.set(id, value);
      setNotes((prev) => prev.map((n) => (n.id === id ? { ...n, content: value } : n)));
      setStatus("saving");
      const existing = timers.current.get(id);
      if (existing) clearTimeout(existing);
      timers.current.set(
        id,
        setTimeout(() => void save(id), AUTOSAVE_MS),
      );
    },
    [save, selectedId],
  );

  const statusLabel =
    status === "saving" ? "Saving…" : status === "saved" ? "Saved" : status === "error" ? "Not saved" : "";

  return (
    <div className="app">
      <aside className="sidebar">
        <header className="sidebar-header">
          <div className="brand">
            <h1>Notes</h1>
            <span className="badge">RattleDB</span>
          </div>
          <button className="btn btn-primary" onClick={() => void createNote()} title="New note">
            <span aria-hidden="true">+</span> New Note
          </button>
        </header>
        <div className="note-list" role="listbox" aria-label="Notes">
          {notes.length === 0 && loaded && !loadError && (
            <p className="list-empty">No notes yet</p>
          )}
          {notes.map((note) => (
            <button
              key={note.id}
              role="option"
              aria-selected={note.id === selectedId}
              className={`note-item${note.id === selectedId ? " selected" : ""}`}
              onClick={() => selectNote(note)}
            >
              <span className="note-title">{noteTitle(note.content)}</span>
              <span className="note-meta">
                <span className="note-date">{formatListDate(note.updatedAt)}</span>
                <span className="note-preview">{notePreview(note.content)}</span>
              </span>
            </button>
          ))}
        </div>
        <footer className="sidebar-footer">
          {notes.length} {notes.length === 1 ? "note" : "notes"}
        </footer>
      </aside>

      <main className="editor">
        {loadError ? (
          <div className="empty-state">
            <h2>Could not load notes</h2>
            <p>{loadError}</p>
            <p className="hint">
              Is RattleDB running? Start it with <code>rattledb --serve --port 5439</code>.
            </p>
          </div>
        ) : selected ? (
          <>
            <div className="editor-bar">
              <span className="editor-date">{formatFullDate(selected.updatedAt)}</span>
              <span className={`save-status${status === "error" ? " error" : ""}`} aria-live="polite">
                {statusLabel}
              </span>
              <button className="btn btn-delete" onClick={() => void deleteSelected()} title="Delete note">
                <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                  <path
                    d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
                Delete
              </button>
            </div>
            <textarea
              ref={textareaRef}
              className="editor-text"
              value={draft}
              onChange={(e) => onChange(e.target.value)}
              onBlur={flushAll}
              placeholder="Start writing..."
              spellCheck
              aria-label="Note content"
            />
          </>
        ) : loaded ? (
          <div className="empty-state">
            <h2>No note selected</h2>
            <p>Create a note to start writing.</p>
            <button className="btn btn-primary" onClick={() => void createNote()}>
              <span aria-hidden="true">+</span> Create a note
            </button>
          </div>
        ) : null}
      </main>
    </div>
  );
}
