"use client";

/**
 * ProjectDailyProgressTab — daily site progress posts (Projects flow).
 *
 * Team + supervisor post the day's work per BOQ line with photos, team
 * present and problems faced; completion % is set by the supervisor.
 * Work Inspection Request (WIR) is raised from a progress post and decided
 * by PM / client side.
 *
 * Data: GET /api/projects/flow?projectId=…  ({ dailyProgress: [...] })
 * Actions (POST /api/projects/flow): daily_progress_post,
 * daily_progress_update, daily_progress_delete, wir_request, wir_decide.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ClipboardList,
  Plus,
  Check,
  X,
  Camera,
  AlertTriangle,
  RefreshCw,
  ShieldCheck,
  Users,
  Send,
  Pencil,
  Trash2,
} from "lucide-react";
import { cn, formatDate } from "@/lib/utils";
import SearchPick from "@/components/ui/SearchPick";
import SideDrawer from "@/components/ui/SideDrawer";
import { siteWorkStarted, SITE_WORK_NOT_STARTED } from "@/lib/projects/stageRules";
import { pktDateString } from "@/lib/pktTime";
import RowMenu from "@/components/ui/RowMenu";
import DateField from "@/components/ui/DateField";
import { useRole } from "@/contexts/RoleContext";
import { safeHref, isValidFileUrl, readUploadAsDataUrl, PHOTO_ACCEPT } from "@/components/projects/projectUiUtils";
import { askConfirm, askText } from "@/lib/dialog";

export interface DailyProgressPost {
  id: string;
  date?: string | null;
  boqItemId?: string | null;
  workDone: string;
  completionPercent?: number | null;
  teamPresent?: unknown; // Json: string[] | { name }[] | { names, count }
  problems?: string | null;
  photos?: unknown; // Json: string[] (urls / data urls)
  boqQuantities?: unknown; // Json: [{ boqItemId, description, unit, qtyDone }]
  wirStatus?: string | null; // none | requested | approved | rejected
  wirNotes?: string | null;
  postedBy?: string | null;
  createdAt?: string;
}

export interface ProgressBoqOption {
  id: string;
  itemCode?: string | null;
  description?: string | null;
  completedQty?: number | null;
  plannedQty?: number | null;
  unit?: string | null;
}

interface ProjectDailyProgressTabProps {
  projectId: string;
  boqItems?: ProgressBoqOption[];
  /** Optional permission overrides; falls back to the signed-in role. */
  permissions?: Partial<Record<string, boolean>>;
  /** True when the signed-in user is this project's supervisor (sets completion %). */
  isSupervisor?: boolean;
  /** True when the signed-in user is this project's PM/AM. */
  isProjectManager?: boolean;
  /** Project stage; billed, closed and warranty projects take no more progress. */
  stage?: string | null;
  supervisorName?: string | null;
  onRefresh: () => void;
  showToast: (msg: string, type: "success" | "error" | "info") => void;
}

const inputCls =
  "h-9 px-3 text-sm bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const selectCls =
  "h-9 px-2 text-sm bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const textareaCls =
  "px-3 py-2 text-sm bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const btnPrimary =
  "h-9 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-sm font-semibold inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50";
const btnGhost =
  "h-9 px-3 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-sm font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition disabled:opacity-50";

// Photo uploads (incl. HEIC + compression) go through projectUiUtils.
const MAX_PHOTOS = 6;

const WIR_META: Record<string, { label: string; cls: string }> = {
  none: { label: "No WIR", cls: "bg-[#F4F4F5] text-[#71717A]" },
  requested: { label: "Inspection asked", cls: "bg-amber-100 text-amber-800" },
  approved: { label: "Inspection approved", cls: "bg-emerald-100 text-emerald-800" },
  rejected: { label: "Inspection rejected", cls: "bg-rose-100 text-rose-800" },
};

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function teamNames(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((v: any) =>
        typeof v === "string" ? v : v?.name || v?.employeeName || v?.title || ""
      )
      .map((s: string) => String(s).trim())
      .filter(Boolean);
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, any>;
    if (Array.isArray(obj.names)) return teamNames(obj.names);
    if (Array.isArray(obj.members)) return teamNames(obj.members);
    if (typeof obj.count === "number") return [`${obj.count} present`];
  }
  if (typeof value === "string" && value.trim()) {
    return value.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

function photoUrls(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((v: any) => (typeof v === "string" ? v : v?.url || v?.src || ""))
      .filter((s: string) => typeof s === "string" && s.length > 0);
  }
  if (typeof value === "string" && value.trim()) return [value.trim()];
  return [];
}

export default function ProjectDailyProgressTab({
  projectId,
  boqItems = [],
  permissions,
  isSupervisor,
  isProjectManager,
  stage,
  supervisorName,
  onRefresh,
  showToast,
}: ProjectDailyProgressTabProps) {
  const { hasPermission, activeUser } = useRole();
  const can = useCallback(
    (key: string) =>
      permissions && key in permissions ? Boolean(permissions[key]) : hasPermission(key),
    [permissions, hasPermission]
  );
  const canManage = can("projects.manage");
  const canTasks = can("projects.tasks");
  const canDocsApprove = can("projects.documents_approve");
  // App-only entry: supervisor/team post daily progress + work updates
  // in Field Companion; ERP web keeps PM/AM review + WIR decision.
  // The server refuses progress once the project is billed, so the form goes too.
  const frozen = ["billed", "closed", "warranty"].includes(String(stage || "").toLowerCase());
  const notStarted = !siteWorkStarted(stage);
  const canPost = (canTasks || canManage) && !frozen && !notStarted;
  const canSetCompletion = canManage;
  const canDecideWir = canManage || isProjectManager === true || canDocsApprove;
  // WIR request: PM/AM or supervisor (unknown supervisor state shows it).
  const canRequestWir = canManage || isProjectManager === true; // supervisor raises WIR in app
  // Correction path (QA D8): poster / supervisor / PM / manage edit or
  // delete a post; WIR-approved posts are locked server-side.
  const canCorrectPost = (post: DailyProgressPost) =>
    post.wirStatus !== "approved" &&
    (canManage || isProjectManager === true || isSupervisor === true ||
      (!!post.postedBy && post.postedBy === activeUser?.name));
  const canCorrectFigures = canManage || isProjectManager === true || isSupervisor === true;

  const [posts, setPosts] = useState<DailyProgressPost[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Post form
  const [date, setDate] = useState(() => pktDateString());
  const [boqItemId, setBoqItemId] = useState("");
  const [workDone, setWorkDone] = useState("");
  const [completion, setCompletion] = useState("");
  const [team, setTeam] = useState("");
  const [problems, setProblems] = useState("");
  const [photos, setPhotos] = useState<string[]>([]);
  const [requestWir, setRequestWir] = useState(false);
  const photoInputRef = useRef<HTMLInputElement>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editWorkDone, setEditWorkDone] = useState("");
  const [editProblems, setEditProblems] = useState("");
  const [editCompletion, setEditCompletion] = useState("");
  const [editQuantities, setEditQuantities] = useState<Record<string, string>>({});
  const [search, setSearch] = useState("");
  const [adding, setAdding] = useState(false);
  const [allBars, setAllBars] = useState(false);
  const [site, setSite] = useState<{ present: number; total: number } | null>(null);
  const [visibleCount, setVisibleCount] = useState(20);

  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      setLoading(true);
      setLoadError(null);
      const res = await fetch(`/api/projects/flow?projectId=${encodeURIComponent(projectId)}`);
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || err.message || "Could not load daily progress.");
      }
      const data = await res.json().catch(() => ({}));
      const root = data?.data || data?.flow || data || {};
      if (seq !== loadSeq.current) return;
      const list = root.dailyProgress || root.progressPosts || root.progress || [];
      setPosts(Array.isArray(list) ? list : []);
      setSite(root.siteAttendance ? { present: num(root.siteAttendance.present), total: num(root.siteAttendance.total) } : null);
    } catch (e: any) {
      if (seq !== loadSeq.current) return;
      setLoadError(e.message || "Could not load daily progress.");
      setPosts([]);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    load();
  }, [load]);

  const sorted = useMemo(
    () =>
      [...posts].sort((a, b) =>
        String(b.date || b.createdAt || "").localeCompare(String(a.date || a.createdAt || ""))
      ),
    [posts]
  );

  // Latest completion % per BOQ line: only posts that actually set a %
  // count (a photo-only post must not erase it), future-dated posts ignored.
  const latestByBoq = useMemo(() => {
    const today = pktDateString();
    const map = new Map<string, DailyProgressPost>();
    for (const p of sorted) {
      if (!p.boqItemId || p.completionPercent === null || p.completionPercent === undefined) continue;
      if (String(p.date || "").slice(0, 10) > today) continue;
      if (!map.has(p.boqItemId)) map.set(p.boqItemId, p);
    }
    return [...map.entries()];
  }, [sorted]);
  const boqLabel = (id?: string | null) => {
    if (!id) return null;
    const item = boqItems.find((b) => b.id === id);
    return item ? `${item.itemCode || "BOQ"} — ${item.description || ""}`.trim() : null;
  };
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return sorted;
    return sorted.filter((p) =>
      [p.workDone, p.problems, p.postedBy, boqLabel(p.boqItemId), p.wirStatus]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q))
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sorted, search, boqItems]);

  const dayOf = (p: DailyProgressPost) => String(p.date || p.createdAt || "").slice(0, 10);
  const todayPosted = sorted.some((p) => dayOf(p) === pktDateString());

  async function postFlow(
    action: string,
    extra: Record<string, any>,
    successMsg: string
  ): Promise<boolean> {
    if (busy) return false;
    try {
      setBusy(true);
      const res = await fetch("/api/projects/flow", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, projectId, ...extra }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const missing = Array.isArray(data?.missing) ? `: ${data.missing.join(", ")}` : "";
        throw new Error(`${data?.error || data?.message || "Action failed"}${missing}`);
      }
      showToast(successMsg, "success");
      window.dispatchEvent(new Event("projects-waiting-changed"));
      await load();
      onRefresh();
      return true;
    } catch (e: any) {
      showToast(e.message || "Action failed", "error");
      return false;
    } finally {
      setBusy(false);
    }
  }

  function readPhotos(files: FileList | null) {
    if (!files || files.length === 0) return;
    const room = MAX_PHOTOS - photos.length;
    if (room <= 0) {
      showToast(`Maximum ${MAX_PHOTOS} photos per post.`, "error");
      return;
    }
    Array.from(files)
      .slice(0, room)
      .forEach(async (file) => {
        try {
          const dataUrl = await readUploadAsDataUrl(file, { allowPdf: false });
          setPhotos((prev) => (prev.length >= MAX_PHOTOS ? prev : [...prev, dataUrl]));
        } catch (e: any) {
          showToast(e.message || "Could not read a selected photo.", "error");
        }
      });
  }

  const handlePost = async () => {
    if (!date) {
      showToast("Pick the progress date (DD/MM/YYYY).", "error");
      return;
    }
    const today = pktDateString();
    if (date > today) {
      showToast("Progress date cannot be in the future.", "error");
      return;
    }
    const ageDays = Math.round((Date.parse(today) - Date.parse(date)) / 86400000);
    if (ageDays > 7 && !(await askConfirm(`This post is backdated ${ageDays} days. Post it anyway?`, { confirmLabel: "Post anyway" }))) return;
    if (boqItemId && posts.some((p) => p.boqItemId === boqItemId && String(p.date || "").slice(0, 10) === date) &&
        !(await askConfirm("A post already exists for this BOQ line on this date. Add another?", { confirmLabel: "Add another" }))) return;
    if (!workDone.trim()) {
      showToast("Describe the work done today.", "error");
      return;
    }
    const completionPercent =
      completion === "" ? undefined : Math.min(100, Math.max(0, Number(completion) || 0));
    if (completion !== "" && (Number.isNaN(Number(completion)) || Number(completion) < 0 || Number(completion) > 100)) {
      showToast("Completion must be between 0 and 100%.", "error");
      return;
    }
    if (canSetCompletion && completionPercent !== undefined && boqItemId) {
      const prev = latestByBoq.find(([id]) => id === boqItemId)?.[1];
      if (prev && prev.completionPercent != null && completionPercent < Number(prev.completionPercent) &&
          !(await askConfirm(`Completion drops from ${prev.completionPercent}% to ${completionPercent}% for this BOQ line. Post anyway?`, { confirmLabel: "Post anyway" }))) return;
    }
    // Team present is derived server-side from site attendance (slice07);
    // no free-text names are sent from the web.
    const ok = await postFlow(
      "daily_progress_post",
      {
        date,
        boqItemId: boqItemId || undefined,
        workDone: workDone.trim(),
        completionPercent: canSetCompletion ? completionPercent : undefined,
        teamPresent: undefined,
        problems: problems.trim() || undefined,
        photos: photos.length > 0 ? photos : undefined,
        requestWir: (canRequestWir && requestWir) || undefined,
      },
      "Daily progress posted."
    );
    if (ok) {
      setAdding(false);
      setWorkDone("");
      setCompletion("");
      setTeam("");
      setProblems("");
      setPhotos([]);
      setBoqItemId("");
      setRequestWir(false);
      if (photoInputRef.current) photoInputRef.current.value = "";
    }
  };

  if (loading && posts.length === 0) {
    return (
      <div className="bg-white rounded-xl border border-[#E4E4E7] p-6 shadow-xs">
        <p className="text-xs text-[#71717A]">Loading daily progress…</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {loadError && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 flex flex-wrap items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
          <p className="text-xs text-rose-800 flex-1 min-w-0 break-words">{loadError}</p>
          <button type="button" onClick={load} className={btnGhost}>
            <RefreshCw className="w-3.5 h-3.5" /> Retry
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-[#52525B]">
          {notStarted ? SITE_WORK_NOT_STARTED
            : site && site.total > 0 ? <><span className="font-semibold text-[#18181B]">{site.present} of {site.total}</span> people are on site today{todayPosted ? "." : ". No report yet today."}</>
            : todayPosted ? "Today's report is in." : "No report yet today."}
        </p>
        {canPost && (
          <button type="button" className={cn(btnPrimary, "h-10 px-4")} onClick={() => setAdding(true)}><Plus className="w-4 h-4" /> Add today&apos;s progress</button>
        )}
      </div>

      {latestByBoq.length > 0 && (
        <section className="bg-white rounded-xl border border-[#E4E4E7] p-5">
          <h3 className="text-sm font-bold text-[#18181B] mb-4">Work completed</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-4">
            {(allBars ? latestByBoq : latestByBoq.slice(0, 4)).map(([boqId, post]) => {
              const pct = Math.min(100, Math.max(0, num(post.completionPercent)));
              return (
                <div key={boqId}>
                  <div className="flex items-baseline justify-between gap-3 text-sm">
                    <span className="text-[#18181B] truncate min-w-0" title={boqLabel(boqId) || undefined}>{boqLabel(boqId) || "BOQ item"}</span>
                    <span className="tabular-nums font-semibold text-[#18181B]">{pct}%</span>
                  </div>
                  <div className="h-2 rounded-full bg-[#E4E4E7] mt-1.5 overflow-hidden">
                    <div className="h-full rounded-full bg-[#0D7A5F]" style={{ width: `${pct}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
          {latestByBoq.length > 4 && (
            <button type="button" className="mt-4 text-sm font-semibold text-[#0D7A5F] hover:underline" onClick={() => setAllBars(!allBars)}>
              {allBars ? "Show fewer" : `Show all ${latestByBoq.length}`}
            </button>
          )}
        </section>
      )}

      <section className="bg-white rounded-xl border border-[#E4E4E7]">
        <header className="px-5 py-3.5 border-b border-[#F4F4F5] flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-sm font-bold text-[#18181B]">Daily reports</h3>
          {sorted.length > 5 && (
            <input type="search" value={search} onChange={(e) => { setSearch(e.target.value); setVisibleCount(20); }} placeholder="Search reports" className={cn(inputCls, "w-56 max-w-full")} aria-label="Search daily reports" />
          )}
        </header>
        {filtered.length === 0 ? (
          <p className="px-5 py-10 text-center text-sm text-[#71717A]">
            {search.trim() ? "Nothing matches your search." : canPost ? "No reports yet." : "No reports yet. The supervisor sends them from the mobile app."}
          </p>
        ) : (
          <ol className="px-5 py-5">
            {filtered.slice(0, visibleCount).map((post, index, list) => {
              const wir = post.wirStatus || "none";
              const wirMeta = WIR_META[wir] || WIR_META.none;
              const hasPct = post.completionPercent !== null && post.completionPercent !== undefined;
              const names = teamNames(post.teamPresent);
              const urls = photoUrls(post.photos).map((u) => safeHref(u)).filter(Boolean) as string[];
              const payload = { progressId: post.id, dailyProgressId: post.id };
              const day = dayOf(post);
              const firstOfDay = index === 0 || dayOf(list[index - 1]) !== day;
              return (
                <li key={post.id} className="relative pl-6 pb-6 last:pb-0 border-l border-[#E4E4E7] ml-1.5">
                  {firstOfDay && (
                    <>
                      <span className="absolute -left-[6.5px] top-1 h-3 w-3 rounded-full bg-[#0D7A5F] ring-4 ring-white" aria-hidden />
                      <h4 className="text-sm font-bold text-[#18181B] mb-2">{day === pktDateString() ? "Today" : day ? formatDate(day) : "No date"}</h4>
                    </>
                  )}
                  <div className="space-y-2.5">
                    <div className="flex items-start gap-3">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm text-[#18181B] whitespace-pre-wrap break-words max-w-prose">{post.workDone}</p>
                        <p className="text-sm text-[#71717A] break-words mt-0.5">
                          {[boqLabel(post.boqItemId), hasPct ? `${num(post.completionPercent)}% complete` : "", post.postedBy ? `Sent by ${post.postedBy}` : ""].filter(Boolean).join(". ")}
                        </p>
                      </div>
                      {wir !== "none" && <span className={cn("shrink-0 text-xs font-semibold px-2.5 py-1 rounded-full", wirMeta.cls)}>{wirMeta.label}</span>}
                      {!frozen && wir === "requested" && canDecideWir && (
                        <button type="button" disabled={busy} className={cn(btnPrimary, "h-10 px-4 shrink-0")}
                          onClick={async () => {
                            if (!(await askConfirm(`Approve this inspection?\n${post.workDone}`, { confirmLabel: "Approve" }))) return;
                            postFlow("wir_decide", { ...payload, decision: "approve", approve: true }, "Inspection approved.");
                          }}>
                          Approve
                        </button>
                      )}
                      {!frozen && (
                    <RowMenu
                      label="More actions for this report"
                      
                      items={[
                        (wir === "none" || wir === "rejected") && canRequestWir && { label: "Ask for inspection", disabled: busy, onClick: () => {
                            postFlow("wir_request", payload, "Inspection asked for.");
                          } },
                        canCorrectPost(post) && editingId !== post.id && { label: "Edit", disabled: busy, onClick: () => {
                            setEditingId(post.id);
                            setEditWorkDone(post.workDone || "");
                            setEditProblems(post.problems || "");
                            setEditCompletion(post.completionPercent == null ? "" : String(post.completionPercent));
                            setEditQuantities(Object.fromEntries(
                              (Array.isArray(post.boqQuantities) ? (post.boqQuantities as any[]) : [])
                                .map((q: any) => [q.boqItemId, String(num(q?.qtyDone))])
                            ));
                          } },
                        wir === "requested" && canDecideWir && {
                          label: "Reject inspection",
                          hint: "The site must fix it and ask again",
                          danger: true,
                          disabled: busy,
                          onClick: async () => {
                            const reason = await askText("Why is this inspection being rejected?\nThe site will see this.", { confirmLabel: "Reject", danger: true, required: true });
                            if (!reason?.trim()) return;
                            postFlow("wir_decide", { ...payload, decision: "reject", approve: false, wirNotes: reason.trim() }, "Inspection rejected.");
                          },
                        },
                        canCorrectPost(post) && editingId !== post.id && { label: "Delete", danger: true, disabled: busy, onClick: async () => {
                            if (!(await askConfirm("Delete this report? Its BOQ quantities are taken back out.", { confirmLabel: "Delete", danger: true }))) return;
                            postFlow("daily_progress_delete", { progressId: post.id }, "Daily progress deleted.");
                          } },
                      ]}
                    />
                      )}
                    </div>
                    {Array.isArray(post.boqQuantities) && post.boqQuantities.length > 0 && (
                      <ul className="text-sm text-[#52525B] list-disc pl-5">
                        {(post.boqQuantities as any[]).map((q: any, i: number) => (
                          <li key={i} className="break-words">{q?.description || boqLabel(q?.boqItemId) || "BOQ item"}: {num(q?.qtyDone)} {q?.unit || ""} done</li>
                        ))}
                      </ul>
                    )}
                    {post.problems && (
                      <p className="text-sm text-amber-900 bg-amber-50 rounded-lg px-3 py-2 break-words"><span className="font-semibold">Problem:</span> {post.problems}</p>
                    )}
                    {wir === "rejected" && post.wirNotes && (
                      <p className="text-sm text-rose-800 bg-rose-50 rounded-lg px-3 py-2 break-words"><span className="font-semibold">Inspection rejected:</span> {post.wirNotes}</p>
                    )}
                    {urls.length > 0 && (
                      <div className="flex flex-wrap gap-2">
                        {urls.map((src, i) => (
                          <a key={i} href={src} target="_blank" rel="noreferrer" className="rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]">
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={src} alt={`Site photo ${i + 1}`} loading="lazy" className="w-28 h-28 object-cover rounded-lg border border-[#E4E4E7]" />
                          </a>
                        ))}
                      </div>
                    )}
                    {names.length > 0 && <p className="text-sm text-[#71717A] break-words">On site: {names.join(", ")}</p>}
                  {editingId === post.id && (
                    <div className="rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] p-4 space-y-2">
                      <textarea
                        value={editWorkDone}
                        onChange={(e) => setEditWorkDone(e.target.value)}
                        rows={3}
                        className={textareaCls}
                        aria-label="Corrected work done"
                      />
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <input
                          value={editProblems}
                          onChange={(e) => setEditProblems(e.target.value)}
                          placeholder="Problems faced (optional)"
                          className={inputCls}
                        />
                        {canCorrectFigures && (
                          <input
                            type="number" min="0" max="100"
                            value={editCompletion}
                            onChange={(e) => setEditCompletion(e.target.value)}
                            placeholder="Completion % (blank = none)"
                            className={inputCls}
                            aria-label="Corrected completion percent"
                          />
                        )}
                      </div>
                      {Array.isArray(post.boqQuantities) && post.boqQuantities.length > 0 && canCorrectFigures && (
                        <div className="space-y-1">
                          {(post.boqQuantities as any[]).map((q: any) => (
                            <label key={q.boqItemId} className="flex items-center gap-2 text-xs text-[#3F3F46]">
                              <span className="min-w-0 flex-1 break-words">{q?.description || boqLabel(q?.boqItemId) || "BOQ line"} qty done ({q?.unit || ""})</span>
                              <input
                                type="number" min="0" step="any"
                                value={editQuantities[q.boqItemId] ?? String(num(q?.qtyDone))}
                                onChange={(e) => setEditQuantities((prev) => ({ ...prev, [q.boqItemId]: e.target.value }))}
                                className={cn(inputCls, "w-28 shrink-0")}
                                aria-label="Corrected quantity done"
                              />
                            </label>
                          ))}
                          <p className="text-[11px] text-[#A1A1AA]">BOQ completed qty is adjusted by the difference — it is not double-counted.</p>
                        </div>
                      )}
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button" disabled={busy || !editWorkDone.trim()} className={btnPrimary}
                          onClick={async () => {
                            const ok = await postFlow("daily_progress_update", {
                              progressId: post.id,
                              workDone: editWorkDone.trim(),
                              problems: editProblems.trim(),
                              ...(canCorrectFigures
                                ? { completionPercent: editCompletion === "" ? null : Number(editCompletion) }
                                : {}),
                              ...(canCorrectFigures && Array.isArray(post.boqQuantities) && post.boqQuantities.length > 0
                                ? { boqQuantities: (post.boqQuantities as any[]).map((q: any) => ({
                                    boqItemId: q.boqItemId,
                                    qtyDone: Number(editQuantities[q.boqItemId] ?? num(q?.qtyDone)),
                                  })) }
                                : {}),
                            }, "Daily progress corrected.");
                            if (ok) setEditingId(null);
                          }}
                        >
                          <Check className="w-3.5 h-3.5" /> Save correction
                        </button>
                        <button type="button" disabled={busy} className={btnGhost} onClick={() => setEditingId(null)}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                  </div>
                </li>
              );
            })}
          </ol>
        )}
        {filtered.length > visibleCount && (
          <button type="button" className="px-5 pb-5 text-sm font-semibold text-[#0D7A5F] hover:underline" onClick={() => setVisibleCount((c) => c + 20)}>
            Show {Math.min(20, filtered.length - visibleCount)} older reports
          </button>
        )}
      </section>

      <SideDrawer isOpen={adding && canPost} onClose={() => setAdding(false)} title="Add today's progress" width="max-w-md"
        footer={
          <div className="flex justify-end gap-2">
            <button type="button" className={cn(btnGhost, "h-10 px-4")} onClick={() => setAdding(false)}>Cancel</button>
            <button type="button" className={cn(btnPrimary, "h-10 px-4")} onClick={handlePost} disabled={busy || Boolean(loadError)}>{busy ? "Saving" : "Save progress"}</button>
          </div>
        }>
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-3">
                <DateField
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                  className={inputCls}
                  aria-label="Progress date"
                />
                <SearchPick
                  label="BOQ item"
                  value={boqItemId}
                  onChange={setBoqItemId}
                  emptyLabel="General work"
                  placeholder="General work"
                  options={boqItems.map((b) => ({ value: b.id, label: b.description || b.itemCode || "BOQ item", hint: b.itemCode || undefined }))}
                />
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    min="0"
                    max="100"
                    value={completion}
                    onChange={(e) => setCompletion(e.target.value)}
                    placeholder="Completion %"
                    disabled={!canSetCompletion}
                    title={
                      canSetCompletion
                        ? "Completion % for this BOQ line"
                        : "Only the supervisor sets completion %"
                    }
                    className={cn(inputCls, "min-w-0 flex-1")}
                  />
                  <span className="text-xs font-bold text-[#71717A] shrink-0">%</span>
                </div>
              </div>
              {!canSetCompletion && (
                <p className="text-sm text-[#71717A]">
                  The supervisor sets the completion %.
                </p>
              )}
              <textarea
                value={workDone}
                onChange={(e) => setWorkDone(e.target.value)}
                placeholder="What was done today?"
                rows={3}
                className={textareaCls}
              />
              <div>
                <input
                  value={problems}
                  onChange={(e) => setProblems(e.target.value)}
                  placeholder="Problems faced (optional)"
                  className={inputCls}
                />
              </div>

              {/* Photos */}
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <label className={cn(btnGhost, "cursor-pointer")}>
                    <Camera className="w-3.5 h-3.5" /> Add photos ({photos.length}/{MAX_PHOTOS})
                    <input
                      ref={photoInputRef}
                      type="file"
                      accept={PHOTO_ACCEPT}
                      multiple
                      className="hidden"
                      onChange={(e) => {
                        readPhotos(e.target.files);
                        e.target.value = "";
                      }}
                    />
                  </label>
                </div>
                {photos.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {photos.map((src, i) => (
                      <span key={i} className="relative inline-block">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={src}
                          alt={`Progress photo ${i + 1}`}
                          className="w-16 h-16 object-cover rounded-lg border border-[#E4E4E7]"
                        />
                        <button
                          type="button"
                          aria-label="Remove photo"
                          onClick={() => setPhotos((prev) => prev.filter((_, j) => j !== i))}
                          className="absolute -top-1.5 -right-1.5 bg-white border border-[#E4E4E7] rounded-full p-0.5 text-[#71717A] hover:text-rose-600 shadow-xs"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {canRequestWir ? (
              <label className="flex items-center gap-2 text-xs font-semibold text-[#52525B] cursor-pointer">
                <input
                  type="checkbox"
                  checked={requestWir}
                  onChange={(e) => setRequestWir(e.target.checked)}
                  className="w-3.5 h-3.5 accent-[#0D7A5F]"
                />
                Needs inspection before it is covered
              </label>
              ) : (
                <p className="text-sm text-[#71717A]">The supervisor or Project Manager asks for inspections.</p>
              )}
            </div>
      </SideDrawer>
    </div>
  );
}
