/*
 * The recap as a picture to share (a phone-shaped PNG): the period, its headline numbers, the pick of
 * the cards that came in and the milestones reached. Drawn by next/og, which can't read CSS, so the
 * palette is written out: the tokens in globals.css for Commandery and Kitchen Table. Every box with
 * more than one child says display: flex, as that drawing engine asks.
 */

export const RECAP_SIZE = { width: 1080, height: 1350 };

const INK = {
  commandery: { background: "#0f0c1b", panel: "#18142a", line: "#2a2440", foreground: "#f4f1fb", muted: "#a49cba", accent: "#f0abfc", grad: "linear-gradient(90deg, #7c3aed, #db2777)" },
  kitchen: { background: "#f8f0ef", panel: "#fffaf8", line: "#ead8d9", foreground: "#33202c", muted: "#7a5f6c", accent: "#8c2f68", grad: "linear-gradient(90deg, #9b3a74, #b84874)" },
} as const;

export type RecapPictureProps = {
  theme: keyof typeof INK;
  /** "December 2026" */
  label: string;
  stats: { label: string; value: string }[];
  /** Card pictures as data URLs. */
  arts: string[];
  /** Titles of the milestones reached. */
  firsts: string[];
};

export function RecapPicture({ theme, label, stats, arts, firsts }: RecapPictureProps) {
  const ink = INK[theme];
  return (
    <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", background: ink.background, color: ink.foreground, padding: 72, gap: 36 }}>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <div style={{ fontSize: 28, color: ink.muted, letterSpacing: 3, textTransform: "uppercase" }}>MTG Deck Tutor</div>
        <div style={{ fontSize: 92, lineHeight: 1.05, fontWeight: 700 }}>{label}</div>
        <div style={{ fontSize: 40, color: ink.accent }}>in cards</div>
        <div style={{ display: "flex", height: 8, width: 200, borderRadius: 4, background: ink.grad, marginTop: 12 }} />
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 24 }}>
        {stats.map((s) => (
          <div key={s.label} style={{ display: "flex", flexDirection: "column", width: 456, padding: "24px 28px", borderRadius: 24, background: ink.panel, border: `2px solid ${ink.line}` }}>
            <div style={{ fontSize: s.value.length > 9 ? 52 : 68, fontWeight: 700, lineHeight: 1.1 }}>{s.value}</div>
            <div style={{ fontSize: 28, color: ink.muted }}>{s.label}</div>
          </div>
        ))}
      </div>
      {arts.length > 0 && (
        <div style={{ display: "flex", gap: 24 }}>
          {arts.map((src, i) => (
            // eslint-disable-next-line @next/next/no-img-element -- drawn into the picture, not onto a page
            <img key={i} src={src} alt="" width={296} height={413} style={{ borderRadius: 14, border: `2px solid ${ink.line}` }} />
          ))}
        </div>
      )}
      {firsts.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ fontSize: 26, color: ink.muted }}>Milestones</div>
          <div style={{ fontSize: 34, lineHeight: 1.3 }}>{firsts.join(" · ")}</div>
        </div>
      )}
    </div>
  );
}
