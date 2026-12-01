"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";

export async function addNote(form: FormData) {
  const text = String(form.get("text") ?? "").trim();
  if (!text) return;
  await db.note.create({ data: { text: text.slice(0, 500) } });
  revalidatePath("/");
}

export async function deleteNote(form: FormData) {
  const id = String(form.get("id") ?? "");
  if (!id) return;
  await db.note.delete({ where: { id } }).catch(() => null);
  revalidatePath("/");
}
