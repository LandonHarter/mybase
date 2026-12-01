import { Trash2 } from "lucide-react";
import { addNote, deleteNote } from "@/app/actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

async function loadNotes() {
  try {
    return { notes: await db.note.findMany({ orderBy: { createdAt: "desc" }, take: 50 }), error: null };
  } catch (err) {
    return { notes: [], error: err instanceof Error ? err.message : String(err) };
  }
}

export default async function Home() {
  const { notes, error } = await loadNotes();
  return (
    <main className="mx-auto flex min-h-dvh max-w-xl flex-col gap-8 px-6 py-16">
      <header className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight">{"{{APP_NAME}}"}</h1>
        <p className="text-sm text-muted-foreground">
          Next.js, Prisma, and shadcn/ui on mybase. Edit <code className="font-mono">app/page.tsx</code> to start.
        </p>
      </header>

      <form action={addNote} className="flex gap-2">
        <Input name="text" placeholder="Write a note" autoComplete="off" required maxLength={500} />
        <Button type="submit">Add</Button>
      </form>

      {error ? (
        <div className="rounded-md border border-destructive/40 p-4 text-sm">
          <p className="font-medium text-destructive">Can't reach the database.</p>
          <p className="mt-1 text-muted-foreground">
            Run <code className="font-mono">bun run db:push</code> to create the tables, and start the app with{" "}
            <code className="font-mono">bun run dev</code> so <code className="font-mono">DATABASE_URL</code> comes from mybase.
          </p>
        </div>
      ) : notes.length === 0 ? (
        <p className="text-sm text-muted-foreground">No notes yet.</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {notes.map((note) => (
            <li key={note.id} className="flex items-center justify-between gap-4 px-4 py-3 text-sm">
              <span className="min-w-0 break-words">{note.text}</span>
              <form action={deleteNote}>
                <input type="hidden" name="id" value={note.id} />
                <Button type="submit" variant="ghost" size="icon-sm" aria-label="Delete note">
                  <Trash2 />
                </Button>
              </form>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
