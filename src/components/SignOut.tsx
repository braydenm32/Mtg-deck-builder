"use client";

/**
 * Settings › Sign out on this device: lock this device again; the password opens it. A plain form,
 * so it works without JavaScript. With it, this device's copies of your decks and collection go
 * too, and so do edits still waiting to be sent (they couldn't be sent signed out anyway): the
 * service worker drops the saved pages and deck data (public/sw.js), this clears the outboxes.
 */
export function SignOut() {
  function forget() {
    try {
      const keys = Array.from({ length: window.localStorage.length }, (_, i) => window.localStorage.key(i) ?? "");
      for (const k of keys) if (k.startsWith("tutor-") && k.includes("outbox")) window.localStorage.removeItem(k);
    } catch {
      // No storage: nothing kept.
    }
  }
  return (
    <form action="/api/auth/signout" method="post" onSubmit={forget} className="overflow-hidden rounded-2xl border border-line bg-panel">
      <button type="submit" className="flex min-h-14 w-full items-center justify-between gap-4 p-4 text-left hover:bg-(--panel-2)">
        <span className="min-w-0">
          <span className="block font-medium">Sign out on this device</span>
          <span className="block text-[13px] text-muted">The app asks for your password next time it opens here.</span>
        </span>
      </button>
    </form>
  );
}
