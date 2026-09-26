import { db } from "@/db";

export const dynamic = "force-dynamic";

export default function Page() {
  db.prepare("select 1 as ok").get();
  return (
    <main className="min-h-screen px-6 py-10">
      <section className="mx-auto max-w-3xl">
        <p className="text-sm font-medium uppercase tracking-wide text-slate-500">
          Code Arena
        </p>
        <h1 className="mt-3 text-3xl font-semibold">Replace this Next.js starter</h1>
        <p className="mt-4 text-base leading-7 text-slate-700">
          Build the requested app with App Router source files and SQLite-backed
          server behavior.
        </p>
      </section>
    </main>
  );
}
