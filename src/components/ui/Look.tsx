import React from "react";
import { Check, Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatStatusText } from "@/components/ui/StatusBadge";

/**
 * The small visual pieces shared by the office screens: number cards, rings,
 * bars, step lines and status dots. One set of colours, used the same way
 * everywhere: green is done or good, blue is moving, amber waits, red needs
 * someone, grey has not started.
 */
export type Tone = "green" | "blue" | "amber" | "red" | "violet" | "grey";

const FILL: Record<Tone, string> = {
  green: "#0D9A75", blue: "#4A80F0", amber: "#E59A1C", red: "#E0476A", violet: "#8B6FE8", grey: "#A1A7B3",
};
const TEXT: Record<Tone, string> = {
  green: "text-[#0A624C]", blue: "text-[#1F56C4]", amber: "text-[#8A5200]", red: "text-[#B01E42]", violet: "text-[#5B3CC4]", grey: "text-[#52525B]",
};
const CHIP: Record<Tone, string> = {
  green: "bg-[#E3F4EE] text-[#0A624C]", blue: "bg-[#E6EDFD] text-[#1F56C4]", amber: "bg-[#FDF0D5] text-[#8A5200]", red: "bg-[#FCE4EA] text-[#B01E42]", violet: "bg-[#EFEAFD] text-[#5B3CC4]", grey: "bg-[#F1F2F5] text-[#52525B]",
};

const pct = (v: number) => Math.min(100, Math.max(0, Number.isFinite(v) ? v : 0));

/** Tone for a status word, whatever way the status is spelled. */
export function toneOf(status?: string | null): Tone {
  const s = (status || "").toLowerCase().replace(/[\s_-]+/g, "");
  if (/^(verified|completed|complete|paid|approved|cleared|received|matched|returned|active|closed|claimpaid|finalized|claimcleared)$/.test(s)) return "green";
  if (/^(inprogress|issued|released|assigned|accepted|ordered|processing|open|sent|submitted)$/.test(s)) return "blue";
  if (/(pending|waiting|awaiting|partial|requested|low|due|paused|hold)/.test(s)) return "amber";
  if (/(reject|fail|overdue|lost|damaged|dispute|blocked|disapprove|suspend|outofstock)/.test(s)) return "red";
  return "grey";
}

/** A status as a coloured dot and plain words. */
export function Dot({ tone = "grey", children, className }: { tone?: Tone; children: React.ReactNode; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-[13px] font-medium leading-5", TEXT[tone], className)}>
      <span aria-hidden className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ background: FILL[tone] }} />
      {children}
    </span>
  );
}

/** The dot for any status the office uses, in the same words as the status badge. */
export function Status({ status, className }: { status?: string | null; className?: string }) {
  return <Dot tone={toneOf(status)} className={cn("whitespace-nowrap", className)}>{formatStatusText(status || "") || "\u2014"}</Dot>;
}

/** Nothing here yet: what is missing and, if there is one, the next step. */
export function Empty({ icon, title, children, className }: { icon?: React.ReactNode; title: string; children?: React.ReactNode; className?: string }) {
  return (
    <div className={cn("px-5 py-12 text-center [&>svg]:mx-auto [&>svg]:mb-2.5 [&>svg]:h-7 [&>svg]:w-7 [&>svg]:text-[#71717A]", className)}>
      {icon}
      <p className="text-sm font-medium text-[#18181B]">{title}</p>
      {children && <div className="mx-auto mt-1 max-w-md text-[13px] text-[#63636B]">{children}</div>}
    </div>
  );
}

/** A thin bar for one share of a whole. */
export function Meter({ value, tone = "green", label, className }: { value: number; tone?: Tone; label: string; className?: string }) {
  return (
    <span role="img" aria-label={`${label}: ${Math.round(pct(value))}%`} className={cn("block h-[7px] w-full overflow-hidden rounded-full bg-[#ECEDF1]", className)}>
      <span className="block h-full rounded-full transition-[width] duration-500" style={{ width: `${pct(value)}%`, background: FILL[tone] }} />
    </span>
  );
}

/** One bar cut into coloured parts, sized by their numbers. */
export function Split({ parts, label, className }: { parts: Array<{ value: number; tone: Tone }>; label: string; className?: string }) {
  const shown = parts.filter((p) => p.value > 0);
  return (
    <span role="img" aria-label={label} className={cn("flex h-[7px] w-full gap-0.5", className)}>
      {shown.length === 0 ? <span className="w-full rounded-full bg-[#ECEDF1]" /> : shown.map((p, i) => (
        <span key={i} className="min-w-[4px] rounded-full" style={{ flex: p.value, background: FILL[p.tone] }} />
      ))}
    </span>
  );
}

/** A ring for one share of a whole, with room for a number in the middle. */
export function Ring({ value, size = 50, stroke = 6, tone = "green", label, children, className }: {
  value: number; size?: number; stroke?: number; tone?: Tone; label: string; children?: React.ReactNode; className?: string;
}) {
  const r = (size - stroke) / 2;
  const round = 2 * Math.PI * r;
  const v = pct(value);
  return (
    <span className={cn("relative inline-grid shrink-0 place-items-center", className)} style={{ width: size, height: size }}>
      <svg role="img" aria-label={`${label}: ${Math.round(v)}%`} width={size} height={size} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="#ECEDF1" strokeWidth={stroke} />
        {v > 0 && <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={FILL[tone]} strokeWidth={stroke} strokeLinecap="round" strokeDasharray={`${(v / 100) * round} ${round}`} className="transition-all duration-500" />}
      </svg>
      {children && <span className="absolute text-center">{children}</span>}
    </span>
  );
}

/** A ring cut into coloured parts, sized by their numbers. */
export function AgeRing({ parts, size = 150, stroke = 15, label, children }: { parts: Array<{ value: number; tone: Tone }>; size?: number; stroke?: number; label: string; children?: React.ReactNode }) {
  const r = (size - stroke) / 2;
  const round = 2 * Math.PI * r;
  const total = parts.reduce((n, p) => n + Math.max(0, p.value), 0);
  let start = 0;
  return (
    <span className="relative inline-grid shrink-0 place-items-center" style={{ width: size, height: size }}>
      <svg role="img" aria-label={label} width={size} height={size} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="#ECEDF1" strokeWidth={stroke} />
        {total > 0 && parts.filter((p) => p.value > 0).map((p, i) => {
          const share = (p.value / total) * round;
          const at = start;
          start += share;
          return <circle key={i} cx={size / 2} cy={size / 2} r={r} fill="none" stroke={FILL[p.tone]} strokeWidth={stroke} strokeDasharray={`${share} ${round - share}`} strokeDashoffset={-at} />;
        })}
      </svg>
      {children && <span className="absolute text-center">{children}</span>}
    </span>
  );
}

export interface Step { label: string; state: "done" | "now" | "todo" }

/** Steps on one line: ticks for done, a filled circle for now. */
export function StepLine({ steps, className }: { steps: Step[]; className?: string }) {
  return (
    <ol className={cn("flex min-w-0 flex-col gap-2.5 sm:flex-row sm:gap-0", className)}>
      {steps.map((s, i) => (
        <li key={s.label + i} aria-current={s.state === "now" ? "step" : undefined} className="relative flex min-w-0 items-center gap-2.5 sm:block sm:flex-1 sm:px-1 sm:text-center">
          {i > 0 && <span aria-hidden className={cn("absolute hidden sm:block right-[calc(50%+16px)] top-3 h-0.5 w-[calc(100%-32px)] rounded-full", s.state === "todo" ? "bg-[#E4E6EB]" : "bg-[#0D9A75]")} />}
          <span className={cn(
            "grid h-[26px] w-[26px] shrink-0 place-items-center sm:mx-auto rounded-full border text-[13px] font-semibold tabular-nums",
            s.state === "done" ? "border-[#0D9A75] bg-[#E3F4EE] text-[#0A624C]"
            : s.state === "now" ? "border-[#0D7A5F] bg-[#0D7A5F] text-white ring-4 ring-[#0D7A5F]/15"
            : "border-[#D4D7DE] bg-white text-[#52525B]"
          )}>
            {s.state === "done" ? <Check className="h-3.5 w-3.5" aria-label="Done" /> : i + 1}
          </span>
          <span className={cn("block min-w-0 break-words sm:mt-1.5 text-[13px] leading-4", s.state === "todo" ? "text-[#63636B]" : "font-medium text-[#18181B]")}>{s.label}</span>
        </li>
      ))}
    </ol>
  );
}

/** A tiny line of recent months. Needs at least two numbers. */
export function Spark({ values, label, width = 64, height = 26 }: { values: number[]; label: string; width?: number; height?: number }) {
  if (values.length < 2) return null;
  const top = Math.max(...values, 1);
  const low = Math.min(...values, 0);
  const at = values.map((v, i) => `${((i / (values.length - 1)) * (width - 2) + 1).toFixed(1)},${(height - 2 - ((v - low) / (top - low)) * (height - 4)).toFixed(1)}`);
  return (
    <svg role="img" aria-label={label} width={width} height={height} className="shrink-0">
      <polygon points={`1,${height - 1} ${at.join(" ")} ${width - 1},${height - 1}`} fill="#0D9A75" opacity=".12" />
      <polyline points={at.join(" ")} fill="none" stroke="#0D7A5F" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

/** Money and jobs per month, side by side. Each has its own scale, so the exact figures show on hover and focus. */
export function TrendChart({ data }: { data: Array<{ name: string; revenue: number; jobs: number }> }) {
  const money = Math.max(1, ...data.map((d) => d.revenue || 0));
  const jobs = Math.max(1, ...data.map((d) => d.jobs || 0));
  if (data.length === 0) return <p className="py-10 text-center text-sm text-[#63636B]">No figures for these months yet.</p>;
  return (
    <div className="mt-4 grid gap-2" style={{ gridTemplateColumns: `repeat(${data.length}, minmax(0, 1fr))` }}>
      {data.map((d, i) => (
        <div key={d.name + i} tabIndex={0} aria-label={`${d.name}: PKR ${(d.revenue || 0).toLocaleString()}, ${d.jobs || 0} jobs`} className="group relative rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]">
          <span className={cn("pointer-events-none absolute top-0 z-10 hidden whitespace-nowrap rounded-lg bg-[#18181B] px-2.5 py-1.5 text-xs text-white group-hover:block group-focus-visible:block", i === 0 ? "left-0" : i === data.length - 1 ? "right-0" : "left-1/2 -translate-x-1/2")}>
            PKR {(d.revenue || 0).toLocaleString()}, {d.jobs || 0} jobs
          </span>
          <span aria-hidden className="flex h-52 items-end justify-center gap-1 border-b border-[#E9EAEE]" style={{ backgroundImage: "repeating-linear-gradient(to top, transparent 0 51px, #F0F1F4 51px 52px)" }}>
            <span className="w-5 rounded-t-[5px] bg-[#0D9A75]" style={{ height: d.revenue > 0 ? `${Math.max(2, (d.revenue / money) * 86)}%` : 0 }} />
            <span className="w-5 rounded-t-[5px] bg-[#4A80F0]" style={{ height: d.jobs > 0 ? `${Math.max(2, (d.jobs / jobs) * 86)}%` : 0 }} />
          </span>
          <span className="mt-1.5 block text-center text-[13px] text-[#52525B]">{d.name}</span>
        </div>
      ))}
    </div>
  );
}

/** A long number with its middle cut out. The full number shows on hover and is what screen readers say. */
export function Ref({ children, className }: { children?: string | null; className?: string }) {
  const full = children || "\u2014";
  return (
    <span title={full} className={cn("whitespace-nowrap font-medium text-[#18181B]", className)}>
      {full.length > 20 ? <><span className="sr-only">{full}</span><span aria-hidden>{full.slice(0, 9)}{"\u2026"}{full.slice(-4)}</span></> : full}
    </span>
  );
}

/** Two lines in a table cell: the main words and a quieter note. */
export function Two({ main, sub, title }: { main: React.ReactNode; sub?: React.ReactNode; title?: string }) {
  return (
    <span className="block min-w-0" title={title}>
      <span className="block font-medium text-[#18181B]">{main}</span>
      {sub && <span className="block text-[13px] text-[#63636B]">{sub}</span>}
    </span>
  );
}

/** A few numbers on one quiet line. */
export function StatLine({ items }: { items: Array<{ key: string; label: string; value: React.ReactNode; hint?: string; alert?: boolean; onClick?: () => void }> }) {
  return (
    <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[14px] border border-[#E9EAEE] bg-[#F0F1F4] md:auto-cols-fr md:grid-flow-col md:grid-cols-none">
      {items.map((it) => (
        <button key={it.key} type="button" title={it.hint} onClick={it.onClick} className="flex min-h-12 items-center justify-between gap-3 bg-white px-4 py-3 text-left transition hover:bg-[#FAFBFB] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#0D7A5F]">
          <span className="text-[13px] text-[#52525B]">{it.label}</span>
          <span className={cn("text-lg font-semibold tabular-nums", it.alert ? "text-[#B01E42]" : "text-[#18181B]")}>{it.value}</span>
        </button>
      ))}
    </div>
  );
}

/** A search box with its icon. */
export function SearchBox({ value, onChange, placeholder, className }: { value: string; onChange: (v: string) => void; placeholder: string; className?: string }) {
  return (
    <span className={cn("relative block min-w-0", className)}>
      <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#71717A]" />
      <input type="search" value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} aria-label={placeholder} className={cn(look.input, "!h-9 !pl-9")} />
    </span>
  );
}

/** A soft square for an icon. */
export function IconChip({ tone = "grey", children, className }: { tone?: Tone; children: React.ReactNode; className?: string }) {
  return <span aria-hidden className={cn("grid h-9 w-9 shrink-0 place-items-center rounded-[10px] [&>svg]:h-[18px] [&>svg]:w-[18px]", CHIP[tone], className)}>{children}</span>;
}

/** A person or company by their initials. */
export function Initials({ name, size = 32, className }: { name?: string | null; size?: number; className?: string }) {
  const words = (name || "?").trim().split(/\s+/);
  const text = (words.length > 1 ? words[0][0] + words[1][0] : words[0].slice(0, 2)).toUpperCase();
  return (
    <span aria-hidden className={cn("grid shrink-0 place-items-center rounded-full bg-[#E1EFEA] font-semibold text-[#0A624C]", className)} style={{ width: size, height: size, fontSize: size * 0.36 }}>{text}</span>
  );
}

/** One number with its label, a short note and, where it helps, a small picture. */
export function Kpi({ label, value, unit, note, visual, tone, onClick, title }: {
  label: string; value: React.ReactNode; unit?: string; note?: React.ReactNode; visual?: React.ReactNode; tone?: Tone; onClick?: () => void; title?: string;
}) {
  const body = (
    <>
      <span className="block text-[13px] text-[#52525B]">{label}</span>
      <span className="mt-1.5 flex min-h-[34px] items-center justify-between gap-3">
        <span className="min-w-0 whitespace-nowrap">
          <span className={cn("text-[22px] font-semibold leading-8 tracking-tight tabular-nums", tone ? TEXT[tone] : "text-[#18181B]")}>{value}</span>
          {unit && <span className="ml-1.5 text-sm text-[#52525B]">{unit}</span>}
        </span>
        {visual}
      </span>
      {note && <span className="mt-1.5 block text-[13px] leading-[18px] text-[#63636B]">{note}</span>}
    </>
  );
  const cls = "block min-w-0 rounded-[14px] border border-[#E9EAEE] bg-white px-4 py-3.5 text-left";
  return onClick
    ? <button type="button" title={title} onClick={onClick} className={cn(cls, "transition hover:border-[#0D7A5F]/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]")}>{body}</button>
    : <div title={title} className={cls}>{body}</div>;
}

/** The same white panel, table and button shapes on every screen. */
export const look = {
  panel: "min-w-0 rounded-[14px] border border-[#E9EAEE] bg-white",
  title: "text-[15px] font-semibold text-[#18181B]",
  sub: "text-[13px] text-[#63636B]",
  th: "whitespace-nowrap bg-[#FBFBFC] px-3 py-2.5 text-left text-[13px] font-medium text-[#52525B] first:pl-5 last:pr-5",
  td: "px-3 py-2.5 align-middle text-sm text-[#27272A] first:pl-5 last:pr-5",
  row: "border-t border-[#F0F1F4] transition hover:bg-[#FAFBFB]",
  link: "font-medium text-[#0B6B53] hover:underline",
  btn: "inline-flex h-9 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[10px] border border-[#DFE1E6] bg-white px-3 text-[13px] font-medium text-[#27272A] transition hover:bg-[#F6F7F8] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F] disabled:opacity-50",
  primary: "inline-flex h-9 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[10px] bg-[#0D7A5F] px-3.5 text-[13px] font-semibold text-white transition hover:bg-[#0A624C] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F] focus-visible:ring-offset-2 disabled:opacity-50",
  icon: "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-[#DFE1E6] bg-white text-[#52525B] transition hover:bg-[#F6F7F8] hover:text-[#18181B] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F] disabled:opacity-50",
  input: "h-10 w-full min-w-0 rounded-[10px] border border-[#DFE1E6] bg-white px-3 text-sm text-[#18181B] placeholder:text-[#71717A] focus:outline-none focus:ring-2 focus:ring-[#0D7A5F]",
};
/** One option in a row of switches such as All / Physical / Low. */
export const segGroup = "inline-flex max-w-full overflow-x-auto rounded-[11px] bg-[#ECEDF1] p-[3px]";
export const seg = (on: boolean) =>
  cn("inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 text-[13px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]", on ? "bg-white text-[#18181B] shadow-xs" : "text-[#52525B] hover:text-[#18181B]");
/** Page tabs with a green line under the open one. */
export const tabRow = "flex gap-5 overflow-x-auto overflow-y-hidden border-b border-[#E9EAEE] max-sm:[&::-webkit-scrollbar]:hidden";
export const tab = (on: boolean) =>
  cn("-mb-px inline-flex h-10 shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 text-[13.5px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#0D7A5F]", on ? "border-[#0D7A5F] text-[#0B6B53]" : "border-transparent text-[#52525B] hover:text-[#18181B]");
export function Count({ children, tone = "grey" }: { children: React.ReactNode; tone?: Tone }) {
  return <span className={cn("rounded-full px-2 py-px text-xs font-semibold tabular-nums", CHIP[tone])}>{children}</span>;
}
