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
 * Actions (POST /api/projects/flow): daily_progress_post, wir_request,
 * wir_decide.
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
} from "lucide-react";
import { cn, formatDate } from "@/lib/utils";
import { pktDateString } from "@/lib/pktTime";
import DateField from "@/components/ui/DateField";
import { useRole } from "@/contexts/RoleContext";

export interface DailyProgressPost {
  id: string;
  date?: string | null;
  boqItemId?: string | null;
  workDone: string;
  completionPercent?: number | null;
  teamPresent?: unknown; // Json: string[] | { name }[] | { names, count }
  problems?: string | null;
  photos?: unknown; // Json: string[] (urls / data urls)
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
  supervisorName?: string | null;
  onRefresh: () => void;
  showToast: (msg: string, type: "success" | "error" | "info") => void;
}

const inputCls =
  "h-8 px-2.5 text-xs bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const selectCls =
  "h-8 px-2 text-xs bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const textareaCls =
  "px-2.5 py-2 text-xs bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full";
const btnPrimary =
  "h-8 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50";
const btnGhost =
  "h-8 px-2.5 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition disabled:opacity-50";

const PHOTO_DATA_URL_MAX_LENGTH = 2_700_000;
const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"];
const MAX_PHOTOS = 6;

const WIR_META: Record<string, { label: string; cls: string }> = {
  none: { label: "No WIR", cls: "bg-[#F4F4F5] text-[#71717A]" },
  requested: { label: "WIR Requested", cls: "bg-amber-100 text-amber-800" },
  approved: { label: "WIR Approved", cls: "bg-emerald-100 text-emerald-800" },
  rejected: { label: "WIR Rejected", cls: "bg-rose-100 text-rose-800" },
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
  supervisorName,
  onRefresh,
  showToast,
}: ProjectDailyProgressTabProps) {
  const { hasPermission } = useRole();
  const can = useCallback(
    (key: string) =>
      permissions && key in permissions ? Boolean(permissions[key]) : hasPermission(key),
    [permissions, hasPermission]
  );
  const canManage = can("projects.manage");
  const canTasks = can("projects.tasks");
  const canDocsApprove = can("projects.documents_approve");
  const canPost = canTasks || canManage || isSupervisor === true;
  const canSetCompletion = isSupervisor !== false || canManage;
  const canDecideWir = canManage || isProjectManager === true || canDocsApprove;
  // WIR request: PM/AM or supervisor (unknown supervisor state shows it).
  const canRequestWir = canManage || isProjectManager === true || isSupervisor !== false;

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
  const [photoUrl, setPhotoUrl] = useState("");
  const [requestWir, setRequestWir] = useState(false);
  const photoInputRef = useRef<HTMLInputElement>(null);

  // Per-post WIR note inputs
  const [wirNotes, setWirNotes] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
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
      const list = root.dailyProgress || root.progressPosts || root.progress || [];
      setPosts(Array.isArray(list) ? list : []);
    } catch (e: any) {
      setLoadError(e.message || "Could not load daily progress.");
      setPosts([]);
    } finally {
      setLoading(false);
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

  // Latest completion % per BOQ line (newest post wins).
  const latestByBoq = useMemo(() => {
    const map = new Map<string, DailyProgressPost>();
    for (const p of sorted) {
      if (p.boqItemId && !map.has(p.boqItemId)) map.set(p.boqItemId, p);
    }
    return [...map.entries()];
  }, [sorted]);

  const pendingWir = sorted.filter((p) => p.wirStatus === "requested").length;

  async function postFlow(
    action: string,
    extra: Record<string, any>,
    successMsg: string
  ): Promise<boolean> {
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
      .forEach((file) => {
        if (!PHOTO_TYPES.includes(file.type)) {
          showToast("Progress photos must be JPEG, PNG or WebP images.", "error");
          return;
        }
        const reader = new FileReader();
        reader.onload = () => {
          const dataUrl = typeof reader.result === "string" ? reader.result : "";
          if (!dataUrl) return;
          if (dataUrl.length > PHOTO_DATA_URL_MAX_LENGTH) {
            showToast("A photo is too large (over ~2 MB) and was skipped.", "error");
            return;
          }
          setPhotos((prev) => (prev.length >= MAX_PHOTOS ? prev : [...prev, dataUrl]));
        };
        reader.onerror = () => showToast("Could not read a selected photo.", "error");
        reader.readAsDataURL(file);
      });
  }

  const handlePost = async () => {
    if (!date) {
      showToast("Pick the progress date (DD/MM/YYYY).", "error");
      return;
    }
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
    const teamPresent = team
      .split(/[,\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const ok = await postFlow(
      "daily_progress_post",
      {
        date,
        boqItemId: boqItemId || undefined,
        workDone: workDone.trim(),
        completionPercent: canSetCompletion ? completionPercent : undefined,
        teamPresent: teamPresent.length > 0 ? teamPresent : undefined,
        problems: problems.trim() || undefined,
        photos: photos.length > 0 ? photos : undefined,
        requestWir: requestWir || undefined,
      },
      "Daily progress posted."
    );
    if (ok) {
      setWorkDone("");
      setCompletion("");
      setTeam("");
      setProblems("");
      setPhotos([]);
      setPhotoUrl("");
      setBoqItemId("");
      setRequestWir(false);
      if (photoInputRef.current) photoInputRef.current.value = "";
    }
  };

  const boqLabel = (id?: string | null) => {
    if (!id) return null;
    const item = boqItems.find((b) => b.id === id);
    return item ? `${item.itemCode || "BOQ"} — ${item.description || ""}`.trim() : null;
  };

  if (loading) {
    return (
      <div className="bg-white rounded-xl border border-[#E4E4E7] p-6 shadow-xs">
        <p className="text-xs text-[#71717A]">Loading daily progress…</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Summary */}
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
        <div className="bg-white rounded-xl border border-[#E4E4E7] p-3 shadow-xs">
          <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
            Progress Posts
          </span>
          <span className="font-mono font-bold text-sm text-[#18181B] mt-1 block">{posts.length}</span>
        </div>
        <div className="bg-white rounded-xl border border-[#E4E4E7] p-3 shadow-xs">
          <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
            BOQ Lines Reported
          </span>
          <span className="font-mono font-bold text-sm text-[#18181B] mt-1 block">
            {latestByBoq.length}
            {boqItems.length > 0 ? ` / ${boqItems.length}` : ""}
          </span>
        </div>
        <div className="bg-white rounded-xl border border-[#E4E4E7] p-3 shadow-xs">
          <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
            WIR Awaiting Decision
          </span>
          <span
            className={cn(
              "font-mono font-bold text-sm mt-1 block",
              pendingWir > 0 ? "text-amber-700" : "text-[#18181B]"
            )}
          >
            {pendingWir}
          </span>
        </div>
      </div>

      {loadError && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 flex flex-wrap items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
          <p className="text-xs text-rose-800 flex-1 min-w-0 break-words">{loadError}</p>
          <button type="button" onClick={load} className={btnGhost}>
            <RefreshCw className="w-3.5 h-3.5" /> Retry
          </button>
        </div>
      )}

      {/* Latest completion per BOQ line */}
      {latestByBoq.length > 0 && (
        <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
          <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7]">
            <h3 className="text-xs font-bold text-[#18181B]">Latest Completion by BOQ Line</h3>
          </div>
          <div className="p-4 grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3">
            {latestByBoq.map(([boqId, post]) => {
              const pct = Math.min(100, Math.max(0, num(post.completionPercent)));
              return (
                <div key={boqId}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-[#18181B] truncate min-w-0 flex-1">
                      {boqLabel(boqId) || "BOQ line"}
                    </span>
                    <span className="font-mono text-[11px] font-bold text-[#0D7A5F] shrink-0">
                      {pct}%
                    </span>
                  </div>
                  <div className="h-1.5 rounded-full bg-[#F4F4F5] mt-1 overflow-hidden">
                    <div className="h-full rounded-full bg-[#0D7A5F]" style={{ width: `${pct}%` }} />
                  </div>
                  <p className="text-[10px] text-[#A1A1AA] mt-0.5 break-words">
                    {post.date ? formatDate(post.date) : ""}
                    {post.postedBy ? ` · ${post.postedBy}` : ""}
                  </p>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* New post */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7]">
          <h3 className="text-xs font-bold text-[#18181B] flex items-center gap-2">
            <ClipboardList className="w-4 h-4 text-[#0D7A5F]" />
            Daily Progress{supervisorName ? ` — Supervisor: ${supervisorName}` : ""}
          </h3>
          <p className="text-[11px] text-[#71717A] mt-0.5">
            Post the day&apos;s work against its BOQ line with photos, team present and any
            problems. Completion % is set by the supervisor. Raise a WIR (Work Inspection
            Request) from a post when the work is ready for inspection.
          </p>
        </div>
        <div className="p-4">
          {canPost || isSupervisor === undefined ? (
            <div className="space-y-2">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <DateField
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                  className={inputCls}
                  aria-label="Progress date"
                />
                <select
                  value={boqItemId}
                  onChange={(e) => setBoqItemId(e.target.value)}
                  className={selectCls}
                  aria-label="BOQ line"
                >
                  <option value="">General / no BOQ line</option>
                  {boqItems.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.itemCode || "BOQ"} — {b.description || ""}
                    </option>
                  ))}
                </select>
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
                <p className="text-[11px] text-[#A1A1AA] italic">
                  Completion % is set by the supervisor — your post will be recorded without it.
                </p>
              )}
              <textarea
                value={workDone}
                onChange={(e) => setWorkDone(e.target.value)}
                placeholder="Work done today…"
                rows={3}
                className={textareaCls}
              />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <input
                  value={team}
                  onChange={(e) => setTeam(e.target.value)}
                  placeholder="Team present (names, comma separated)"
                  className={inputCls}
                />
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
                      accept="image/jpeg,image/png,image/webp"
                      multiple
                      className="hidden"
                      onChange={(e) => {
                        readPhotos(e.target.files);
                        e.target.value = "";
                      }}
                    />
                  </label>
                  <input
                    value={photoUrl}
                    onChange={(e) => setPhotoUrl(e.target.value)}
                    placeholder="…or paste a photo URL"
                    className={cn(inputCls, "min-w-0 sm:max-w-[260px]")}
                  />
                  <button
                    type="button"
                    className={btnGhost}
                    disabled={!photoUrl.trim() || photos.length >= MAX_PHOTOS}
                    onClick={() => {
                      setPhotos((prev) => [...prev, photoUrl.trim()]);
                      setPhotoUrl("");
                    }}
                  >
                    <Plus className="w-3.5 h-3.5" /> Add URL
                  </button>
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

              <label className="flex items-center gap-2 text-xs font-semibold text-[#52525B] cursor-pointer">
                <input
                  type="checkbox"
                  checked={requestWir}
                  onChange={(e) => setRequestWir(e.target.checked)}
                  className="w-3.5 h-3.5 accent-[#0D7A5F]"
                />
                Also raise a WIR (Work Inspection Request) with this post
              </label>
              <button type="button" onClick={handlePost} disabled={busy} className={btnPrimary}>
                <Send className="w-3.5 h-3.5" /> Post Daily Progress
              </button>
            </div>
          ) : (
            <p className="text-[11px] text-[#A1A1AA] italic">
              You need the project tasks permission (or be the supervisor) to post daily progress.
            </p>
          )}
        </div>
      </div>

      {/* Timeline */}
      <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
        <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7] flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-xs font-bold text-[#18181B]">Progress Timeline & WIR</h3>
          <button type="button" onClick={load} disabled={loading} className={btnGhost}>
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
        </div>
        <div className="p-4 space-y-3">
          {sorted.length === 0 ? (
            <p className="text-xs text-[#71717A] italic">
              No daily progress posted yet. Post the first update above.
            </p>
          ) : (
            sorted.map((post) => {
              const wir = post.wirStatus || "none";
              const wirMeta = WIR_META[wir] || WIR_META.none;
              const pct = Math.min(100, Math.max(0, num(post.completionPercent)));
              const names = teamNames(post.teamPresent);
              const urls = photoUrls(post.photos);
              const payload = { progressId: post.id, dailyProgressId: post.id };
              return (
                <div key={post.id} className="border border-[#E4E4E7] rounded-lg overflow-hidden">
                  <div className="px-3 py-2.5 flex flex-wrap items-center gap-2">
                    <span className="text-xs font-bold text-[#18181B]">
                      {post.date ? formatDate(post.date) : post.createdAt ? formatDate(post.createdAt) : "Progress"}
                    </span>
                    {boqLabel(post.boqItemId) && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-[#F4F4F5] text-[#52525B] max-w-full break-words">
                        {boqLabel(post.boqItemId)}
                      </span>
                    )}
                    <span className={cn("text-[10px] font-bold px-2 py-0.5 rounded-full", wirMeta.cls)}>
                      {wirMeta.label}
                    </span>
                    <span className="ml-auto font-mono text-[11px] font-bold text-[#0D7A5F]">
                      {pct}% complete
                    </span>
                  </div>
                  <div className="px-3">
                    <div className="h-1.5 rounded-full bg-[#F4F4F5] overflow-hidden">
                      <div className="h-full rounded-full bg-[#0D7A5F]" style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                  <div className="px-3 py-2.5 space-y-2">
                    <p className="text-xs text-[#18181B] whitespace-pre-wrap break-words">{post.workDone}</p>
                    {names.length > 0 && (
                      <p className="text-[11px] text-[#52525B] flex flex-wrap items-center gap-1.5">
                        <Users className="w-3.5 h-3.5 text-[#A1A1AA]" />
                        {names.map((n, i) => (
                          <span key={i} className="px-1.5 py-0.5 rounded bg-[#F4F4F5] font-semibold max-w-full break-words">
                            {n}
                          </span>
                        ))}
                      </p>
                    )}
                    {post.problems && (
                      <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5 flex gap-1.5">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" />
                        <span className="min-w-0 break-words"><span className="font-bold">Problem:</span> {post.problems}</span>
                      </p>
                    )}
                    {urls.length > 0 && (
                      <div className="flex flex-wrap gap-2">
                        {urls.map((src, i) => (
                          <a key={i} href={src} target="_blank" rel="noreferrer" className="inline-block">
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img
                              src={src}
                              alt={`Site progress ${i + 1}`}
                              className="w-20 h-20 object-cover rounded-lg border border-[#E4E4E7] hover:opacity-90"
                            />
                          </a>
                        ))}
                      </div>
                    )}
                    <p className="text-[10px] text-[#A1A1AA] break-words">
                      {post.postedBy ? `Posted by ${post.postedBy}` : ""}
                      {post.wirNotes ? ` · WIR note: ${post.wirNotes}` : ""}
                    </p>
                  </div>
                  <div className="px-3 py-2.5 border-t border-[#F4F4F5] bg-[#FAFAFA] flex flex-wrap items-center gap-2">
                    <input
                      value={wirNotes[post.id] || ""}
                      onChange={(e) => setWirNotes((prev) => ({ ...prev, [post.id]: e.target.value }))}
                      placeholder="WIR note (optional)"
                      className={cn(inputCls, "min-w-0 sm:max-w-[240px]")}
                    />
                    {(wir === "none" || wir === "rejected") && canRequestWir && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          postFlow(
                            "wir_request",
                            { ...payload, notes: wirNotes[post.id]?.trim() || undefined, wirNotes: wirNotes[post.id]?.trim() || undefined },
                            "Work Inspection Request (WIR) raised."
                          )
                        }
                        className={btnPrimary}
                      >
                        <ShieldCheck className="w-3.5 h-3.5" /> Request WIR
                      </button>
                    )}
                    {wir === "requested" && canDecideWir && (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            postFlow(
                              "wir_decide",
                              { ...payload, decision: "approve", approve: true, wirNotes: wirNotes[post.id]?.trim() || undefined },
                              "WIR approved."
                            )
                          }
                          className={btnPrimary}
                        >
                          <Check className="w-3.5 h-3.5" /> Approve WIR
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            postFlow(
                              "wir_decide",
                              { ...payload, decision: "reject", approve: false, wirNotes: wirNotes[post.id]?.trim() || undefined },
                              "WIR rejected — rectify and request again."
                            )
                          }
                          className={cn(btnGhost, "text-rose-700 border-rose-200 hover:bg-rose-50")}
                        >
                          <X className="w-3.5 h-3.5" /> Reject WIR
                        </button>
                      </>
                    )}
                    {wir === "requested" && !canDecideWir && (
                      <span className="text-[11px] text-amber-700 font-semibold">
                        Waiting for PM / client inspection decision.
                      </span>
                    )}
                    {wir === "approved" && (
                      <span className="text-[11px] text-emerald-700 font-semibold inline-flex items-center gap-1">
                        <Check className="w-3.5 h-3.5" /> Inspection approved
                      </span>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
