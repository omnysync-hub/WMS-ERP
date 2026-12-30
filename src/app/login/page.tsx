"use client";

import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { Eye, EyeOff, LockKeyhole, ArrowRight } from "lucide-react";
import { DEVELOPMENT_DEMO_PASSWORD, DEVELOPMENT_DEMO_USERS, ERP_ROLE_OPTIONS } from "@/lib/auth/erpRoles";
import { useCompanyProfile } from "@/hooks/useCompanyProfile";
import { roleHome } from "@/lib/roleHome";

export default function LoginPage() {
  const { displayName } = useCompanyProfile();
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [rememberLogin, setRememberLogin] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [slowSignIn, setSlowSignIn] = useState(false);
  const slowTimerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (slowTimerRef.current) window.clearTimeout(slowTimerRef.current);
  }, []);
  const [error, setError] = useState("");
  const demoEnabled = false;
  const roleLabels = useMemo(() => Object.fromEntries(ERP_ROLE_OPTIONS.map((role) => [role.key, role.label])), []);

  async function performLogin(usernameToUse: string, passwordToUse: string) {
    setError("");
    setSubmitting(true);
    setSlowSignIn(false);
    // Bounded wait (client-meeting 2026-12-24 login hang): a hung
    // sign-in request used to leave "Signing in…" up forever. After 8s
    // say so; after 25s abort and let the user retry. The password is
    // never re-sent automatically.
    if (slowTimerRef.current) window.clearTimeout(slowTimerRef.current);
    slowTimerRef.current = window.setTimeout(() => setSlowSignIn(true), 8000);
    const controller = new AbortController();
    const abortTimer = window.setTimeout(() => controller.abort(), 25000);
    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({ login: usernameToUse.trim(), password: passwordToUse, deviceLabel: navigator.userAgent }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Could not sign in.");
      if (rememberLogin) localStorage.setItem("workman_last_login", usernameToUse.trim());
      else localStorage.removeItem("workman_last_login");
      const next = new URLSearchParams(window.location.search).get("next");
      if (data.user?.mustChangePassword) {
        window.location.assign("/change-password");
      } else {
        // Pass4-14 P2: login had its own 4-role map; draftsman (and
        // purchasing/cashier/salesman/...) fell through to /jobs and a
        // restricted dead-end. One shared map now.
        const defaultLanding = roleHome(data.user?.role);
        window.location.assign(next && next.startsWith("/") && !next.startsWith("//") ? next : defaultLanding);
      }
    } catch (err) {
      const aborted = err instanceof DOMException && err.name === "AbortError";
      setError(
        aborted
          ? "Sign-in timed out. Check your connection and try again."
          : err instanceof Error
            ? err.message
            : "Could not sign in. Please try again."
      );
      setSubmitting(false);
      setSlowSignIn(false);
    } finally {
      window.clearTimeout(abortTimer);
      if (slowTimerRef.current) window.clearTimeout(slowTimerRef.current);
    }
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!login.trim() || !password) {
      setError("Enter your username or email and password.");
      return;
    }
    await performLogin(login, password);
  }

  async function handleDemoLogin(username: string) {
    setLogin(username);
    setPassword(DEVELOPMENT_DEMO_PASSWORD);
    await performLogin(username, DEVELOPMENT_DEMO_PASSWORD);
  }

  return (
    <main className="min-h-screen bg-[#0b1714] text-white grid lg:grid-cols-[1.08fr_0.92fr]">
      <section className="relative hidden lg:flex overflow-hidden px-14 py-12 flex-col justify-between border-r border-white/10">
        <div className="absolute inset-0 bg-[radial-gradient(circle_at_20%_20%,rgba(16,185,129,0.22),transparent_38%),radial-gradient(circle_at_75%_80%,rgba(59,130,246,0.12),transparent_42%)]" />
        <div className="absolute -right-24 top-28 h-72 w-72 rounded-full border border-emerald-300/10" />
        <div className="absolute -right-10 top-42 h-44 w-44 rounded-full border border-emerald-300/10" />

        {/* Top Minimal Status Pill */}
        <div className="relative">
          <span className="inline-flex items-center gap-2 rounded-full border border-emerald-400/25 bg-emerald-500/10 px-3.5 py-1.5 text-xs font-semibold text-emerald-300">
            <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
            Official Operations Portal
          </span>
        </div>

        {/* Center: Big Prominent Logo & ERP Software Title */}
        <div className="relative max-w-xl my-auto py-8">
          {/* Big Prominent Logo Card */}
          <div className="h-44 w-44 sm:h-52 sm:w-52 rounded-3xl bg-white p-4 flex items-center justify-center shadow-2xl shadow-emerald-950/60 border border-white/20 overflow-hidden mb-7 ring-8 ring-white/10 transition-transform duration-300 hover:scale-105">
            <img
              src="/logo.png"
              alt="Workman Services Logo"
              className="h-full w-full object-contain"
            />
          </div>

          <h1 className="text-4xl sm:text-5xl font-black leading-[1.08] tracking-[-0.03em] text-white uppercase">
            WORKMAN SERVICES
          </h1>

          <div className="mt-2.5">
            <span className="text-xl sm:text-2xl font-bold bg-gradient-to-r from-emerald-300 via-teal-200 to-emerald-400 bg-clip-text text-transparent tracking-tight">
              Enterprise Resource Planning Software
            </span>
          </div>

          <div className="mt-3.5 flex items-center gap-2.5">
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-mono font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 shadow-xs">
              <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
              v2.0.0
            </span>
            <span className="text-xs text-slate-400 font-medium">
              Enterprise Release
            </span>
          </div>

          <p className="mt-4 max-w-md text-base leading-relaxed text-slate-300">
            Centralized platform for field operations, jobs dispatch, inventory control, procurement, and financial accounting.
          </p>
        </div>

        {/* Left Section Footer */}
        <div className="relative pt-6 border-t border-white/10 flex items-center justify-between text-xs text-slate-400">
          <span>Authorized staff only</span>
        </div>
      </section>

      <section className="flex min-h-screen items-center justify-center bg-[#f7f8f7] px-5 py-10 text-[#18181b] sm:px-10">
        <div className="w-full max-w-[460px]">
          <div className="mb-8 flex items-center gap-4 lg:hidden">
            <div className="h-20 w-20 rounded-2xl bg-white p-2 flex items-center justify-center shadow-lg border border-slate-200 overflow-hidden shrink-0">
              <img src="/logo.png" alt="Workman Services" className="h-full w-full object-contain" />
            </div>
            <div>
              <p className="font-black text-xl text-slate-900 leading-tight uppercase">WORKMAN SERVICES</p>
              <p className="text-xs font-semibold text-[#0D7A5F] mt-0.5">Enterprise Resource Planning Software</p>
              <div className="mt-1 flex items-center gap-1.5">
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-mono font-bold bg-emerald-100 text-emerald-800 border border-emerald-200">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-600" />
                  v2.0.0
                </span>
              </div>
            </div>
          </div>

          <div className="rounded-3xl border border-slate-200 bg-white p-6 shadow-[0_24px_80px_rgba(15,23,42,0.10)] sm:p-8">
            <div>
              <p className="text-xs font-bold uppercase tracking-[0.16em] text-[#0D7A5F]">Welcome back</p>
              <h2 className="mt-2 text-3xl font-black tracking-tight">Sign in to your workspace</h2>
              <p className="mt-2 text-sm text-slate-500">Use the account provided by your administrator.</p>
            </div>

            <form onSubmit={handleSubmit} className="mt-7 space-y-4" noValidate>
              <div>
                <label htmlFor="login" className="mb-1.5 block text-xs font-bold text-slate-700">Username or email</label>
                <input
                  id="login"
                  autoComplete="username"
                  autoFocus
                  value={login}
                  onChange={(event) => setLogin(event.target.value)}
                  placeholder="e.g. dispatcher"
                  className="h-11 w-full rounded-xl border border-slate-300 bg-white px-3.5 text-sm outline-none transition focus:border-[#0D7A5F] focus:ring-4 focus:ring-emerald-100"
                />
              </div>
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label htmlFor="password" className="text-xs font-bold text-slate-700">Password</label>
                  <span className="text-[11px] text-slate-400">Contact an admin to reset it</span>
                </div>
                <div className="relative">
                  <LockKeyhole className="absolute left-3.5 top-3.5 h-4 w-4 text-slate-400" />
                  <input
                    id="password"
                    type={showPassword ? "text" : "password"}
                    autoComplete="current-password"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    placeholder="Enter your password"
                    className="h-11 w-full rounded-xl border border-slate-300 bg-white pl-10 pr-11 text-sm outline-none transition focus:border-[#0D7A5F] focus:ring-4 focus:ring-emerald-100"
                  />
                  <button type="button" onClick={() => setShowPassword((value) => !value)} className="absolute right-2.5 top-2.5 rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700" aria-label={showPassword ? "Hide password" : "Show password"}>
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              <label className="flex w-fit cursor-pointer items-center gap-2 text-xs text-slate-600">
                <input type="checkbox" checked={rememberLogin} onChange={(event) => setRememberLogin(event.target.checked)} className="h-4 w-4 rounded border-slate-300 accent-[#0D7A5F]" />
                Remember my username on this device
              </label>

              {error && <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-3 text-xs font-medium text-rose-700">{error}</div>}
              {submitting && slowSignIn && !error && (
                <div role="status" className="rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-3 text-xs font-medium text-amber-800">
                  Still signing in — the server or connection is slow. Please wait a few more seconds.
                </div>
              )}

              <button disabled={submitting} className="flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-[#0D7A5F] text-sm font-bold text-white shadow-lg shadow-emerald-900/10 transition hover:bg-[#0A624C] disabled:cursor-wait disabled:opacity-60">
                {submitting ? "Signing in…" : <>Sign in securely <ArrowRight className="h-4 w-4" /></>}
              </button>
            </form>

            {demoEnabled && (
              <div className="mt-7 border-t border-slate-200 pt-6">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-xs font-bold text-slate-800">Quick Test Accounts</p>
                    <p className="text-[11px] text-slate-500">Click any role to test and sign in instantly (Password: <span className="font-mono font-bold">{DEVELOPMENT_DEMO_PASSWORD}</span>)</p>
                  </div>
                </div>
                <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {DEVELOPMENT_DEMO_USERS.map((user) => (
                    <button
                      key={user.username}
                      type="button"
                      disabled={submitting}
                      onClick={() => handleDemoLogin(user.username)}
                      className="group rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-2 text-left transition hover:border-[#0D7A5F] hover:bg-emerald-50 hover:shadow-sm disabled:cursor-wait disabled:opacity-50"
                    >
                      <span className="block truncate text-[11px] font-bold text-slate-800 group-hover:text-[#0D7A5F]">{roleLabels[user.role]}</span>
                      <span className="block truncate font-mono text-[10px] text-slate-500">{user.username}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
          <p className="mt-5 text-center text-[11px] text-slate-400">
            Your session is limited to one browser at a time and expires automatically.
          </p>
        </div>
      </section>
    </main>
  );
}
