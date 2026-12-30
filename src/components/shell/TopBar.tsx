"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { backLink, LAST_URL_KEY, topBar } from "@/lib/nav";
import { originOf, settleOrigin } from "./came-from";
import { Icon } from "./icons";
import { useShell } from "./ShellContext";

/**
 * The top bar: the page's title, Back on child pages, and the area's tabs (with More).
 *
 * The shell renders one with the menu's labels. A page that knows a better title (a deck's name)
 * renders its own with `inPage`, and CSS hides the shell's (see `.topbar-default` in globals.css).
 * `counts` puts a number on a tab, keyed by route: { "/decks/[id]/missing": 24 }.
 */
export function TopBar({
  title,
  counts,
  actions,
  inPage = false,
}: {
  title?: string;
  counts?: Record<string, number>;
  actions?: React.ReactNode;
  inPage?: boolean;
}) {
  const path = usePathname();
  const router = useRouter();
  const m = topBar(path);
  const { openSearch } = useShell();
  const [moreOpen, setMoreOpen] = useState(false);
  const activeMore = m.more.find((t) => t.active);

  // Close the More sheet when the page changes.
  useEffect(() => setMoreOpen(false), [path]);

  // Each More entry says what's inside it: its fixed line (src/lib/nav.ts), or a live one ("5 wins
  // of 12") asked for when the sheet opens. With no answer (offline), the fixed lines stay.
  const [details, setDetails] = useState<{ path: string; lines: Record<string, string> }>();
  useEffect(() => {
    if (!moreOpen) return;
    let stale = false;
    fetch(`/api/menu?path=${encodeURIComponent(path)}`)
      .then((r) => (r.ok ? r.json() : undefined))
      .then((j: { details?: Record<string, string> } | undefined) => {
        if (!stale && j?.details) setDetails({ path, lines: j.details });
      })
      .catch(() => undefined);
    return () => {
      stale = true;
    };
  }, [moreOpen, path]);
  const lines = details?.path === path ? details.lines : {};

  // Back returns to the parent as you left it, search and filters included; or, on a page you
  // reached from elsewhere (a card from a deck's list), to that page (backLink in src/lib/nav.ts).
  const [remembered, setRemembered] = useState<string | null>(null);
  const backRoute = m.back?.route;
  useEffect(() => {
    settleOrigin(path);
    try {
      setRemembered(backRoute ? sessionStorage.getItem(LAST_URL_KEY(backRoute)) : null);
    } catch {
      setRemembered(null);
    }
  }, [path, backRoute]);
  // Known only after a tap in this tab, never on the server's first drawing, so it can be read here.
  const back = backLink(path, m.back, remembered, originOf(path));

  return (
    <header className={`topbar ${inPage ? "topbar-page" : "topbar-default"}`}>
      <div className="topbar-row">
        {back && (
          <Link
            href={back.href}
            className="topbar-back"
            onClick={(e) => {
              // Going back in history puts the page back as it was left: its grouping, filters and scroll.
              if (!back.returns || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              router.back();
            }}
          >
            <Icon name="back" />
            <span>{back.label}</span>
          </Link>
        )}
        <h1 className="topbar-title">{title ?? m.title}</h1>
        <div className="topbar-actions">
          {actions}
          {m.shortcuts.map((x) => (
            <Link key={x.href} href={x.href} className="topbar-icon" aria-label={x.label} title={x.label}>
              <Icon name={x.icon} />
            </Link>
          ))}
          <button type="button" className="topbar-icon topbar-search" onClick={openSearch} aria-label="Search cards, decks and pages">
            <Icon name="search" />
          </button>
        </div>
      </div>
      {(m.tabs.length > 0 || m.more.length > 0) && (
        <nav className="topbar-tabs" aria-label={`${m.area.label} sections`}>
          {m.tabs.map((t) => (
            <Link key={t.route} href={t.href} aria-current={t.active ? "page" : undefined} className="topbar-tab">
              {t.label}
              {counts?.[t.route] ? <span className="topbar-count">{counts[t.route]}</span> : null}
            </Link>
          ))}
          {m.more.length > 0 && (
            <button
              type="button"
              className="topbar-tab"
              aria-current={activeMore ? "page" : undefined}
              aria-haspopup="dialog"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen(true)}
            >
              {activeMore ? activeMore.label : "More"}
              <Icon name="more" className="topbar-more-icon" />
            </button>
          )}
        </nav>
      )}
      {/* In a portal: the top bar's backdrop blur would otherwise trap the fixed sheet inside it. */}
      {moreOpen &&
        createPortal(
          <>
            <div className="sheet-scrim" onClick={() => setMoreOpen(false)} />
            <div
              className="sheet"
              role="dialog"
              aria-modal="true"
              aria-label={m.moreTitle}
              onKeyDown={(e) => e.key === "Escape" && setMoreOpen(false)}
            >
              <div className="sheet-title">{m.moreTitle}</div>
              {m.more.map((t) => (
                <Link
                  key={t.route}
                  href={t.href}
                  className="sheet-link"
                  aria-current={t.active ? "page" : undefined}
                  autoFocus={t === m.more[0]}
                >
                  <span className="min-w-0 flex-1 py-2">
                    <span className="block">{t.label}</span>
                    {(lines[t.route] ?? t.hint) && <span className="block truncate text-[13px] text-muted">{lines[t.route] ?? t.hint}</span>}
                  </span>
                </Link>
              ))}
              <button type="button" className="sheet-close" onClick={() => setMoreOpen(false)}>
                Close
              </button>
            </div>
          </>,
          document.body,
        )}
    </header>
  );
}
