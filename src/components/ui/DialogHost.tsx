"use client";

import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { onDialogRequest, splitMessage, type DialogRequest } from "@/lib/dialog";
import { cn } from "@/lib/utils";

/** Draws askConfirm / askText / askChoice dialogs. Mounted once in AppShell. */
export default function DialogHost() {
  const [queue, setQueue] = useState<DialogRequest[]>([]);
  const request = queue[0];
  useEffect(() => onDialogRequest((next) => setQueue((q) => [...q, next])), []);
  if (!request) return null;
  return <Dialog key={queue.length + request.message} request={request} onDone={() => setQueue((q) => q.slice(1))} />;
}

function Dialog({ request, onDone }: { request: DialogRequest; onDone: () => void }) {
  const { kind, options } = request;
  const { title, body } = splitMessage(request.message);
  const [text, setText] = useState(kind === "text" ? request.options.defaultValue ?? "" : "");
  const [choice, setChoice] = useState(kind === "choice" ? request.options.choices[0]?.value ?? "" : "");
  const panel = useRef<HTMLFormElement>(null);
  const ids = useId();

  const noteRequired = kind === "choice" ? Boolean(request.options.noteRequired?.(choice)) : false;
  const required = kind === "text" ? Boolean(request.options.required) : noteRequired;
  const blocked = required && !text.trim();

  const cancel = useCallback(() => {
    if (request.kind === "confirm") request.resolve(false);
    else request.resolve(null);
    onDone();
  }, [request, onDone]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (blocked) return;
    if (request.kind === "confirm") request.resolve(true);
    else if (request.kind === "text") request.resolve(text);
    else request.resolve({ choice, note: text.trim() });
    onDone();
  };

  // Focus moves in, stays in, and goes back to the button that opened the dialog.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    panel.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    return () => opener?.focus?.();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopImmediatePropagation();
        cancel();
      } else if (e.key === "Tab" && panel.current) {
        const items = Array.from(panel.current.querySelectorAll<HTMLElement>("button:not(:disabled), input, textarea"));
        const edge = e.shiftKey ? items[0] : items[items.length - 1];
        if (document.activeElement === edge) {
          e.preventDefault();
          (e.shiftKey ? items[items.length - 1] : items[0])?.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [cancel]);

  const field =
    "w-full rounded-lg border border-[#D4D4D8] bg-white px-3 text-sm text-[#18181B] placeholder:text-[#71717A] focus:border-[#0D7A5F] focus:outline-none focus:ring-2 focus:ring-[#0D7A5F]/20";

  return (
    <div className="fixed inset-0 z-[120] flex items-end justify-center bg-black/50 sm:items-center sm:p-4" onClick={cancel}>
      <form
        ref={panel}
        onSubmit={submit}
        onClick={(e) => e.stopPropagation()}
        role={kind === "confirm" ? "alertdialog" : "dialog"}
        aria-modal="true"
        aria-labelledby={`${ids}-title`}
        aria-describedby={body ? `${ids}-body` : undefined}
        className="max-h-[90vh] w-full overflow-y-auto rounded-t-2xl bg-white p-5 shadow-2xl sm:max-w-md sm:rounded-2xl"
      >
        <h2 id={`${ids}-title`} className="break-words text-base font-semibold text-[#18181B]">{title}</h2>
        {body && <p id={`${ids}-body`} className="mt-1.5 whitespace-pre-line break-words text-sm leading-relaxed text-[#52525B]">{body}</p>}

        {kind === "choice" && (
          <div role="radiogroup" aria-labelledby={`${ids}-title`} className="mt-4 grid grid-cols-3 gap-2">
            {request.options.choices.map((c, i) => (
              <label
                key={c.value}
                className={cn(
                  "flex h-11 cursor-pointer items-center justify-center rounded-lg border text-sm font-medium focus-within:ring-2 focus-within:ring-[#0D7A5F]/30",
                  choice === c.value ? "border-[#0D7A5F] bg-emerald-50 text-[#0A624C]" : "border-[#D4D4D8] text-[#52525B] hover:bg-[#F4F4F5]"
                )}
              >
                <input
                  type="radio"
                  name={`${ids}-choice`}
                  className="sr-only"
                  checked={choice === c.value}
                  onChange={() => setChoice(c.value)}
                  {...(i === 0 ? { "data-autofocus": true } : {})}
                />
                {c.label}
              </label>
            ))}
          </div>
        )}

        {kind !== "confirm" && (
          <div className="mt-4">
            {kind === "choice" && (
              <label htmlFor={`${ids}-text`} className="mb-1 block text-sm font-medium text-[#18181B]">
                {request.options.noteLabel} <span className="font-normal text-[#71717A]">{noteRequired ? "(needed)" : "(optional)"}</span>
              </label>
            )}
            {kind === "text" && request.options.singleLine ? (
              <input id={`${ids}-text`} data-autofocus aria-labelledby={`${ids}-title`} aria-required={required} value={text} onChange={(e) => setText(e.target.value)} className={cn(field, "h-11")} />
            ) : (
              <textarea
                id={`${ids}-text`}
                rows={3}
                aria-required={required}
                value={text}
                onChange={(e) => setText(e.target.value)}
                className={cn(field, "py-2")}
                {...(kind === "text" ? { "data-autofocus": true, "aria-labelledby": `${ids}-title` } : {})}
              />
            )}
          </div>
        )}

        <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button
            type="button"
            onClick={cancel}
            {...(kind === "confirm" && options.danger ? { "data-autofocus": true } : {})}
            className="h-11 rounded-lg border border-[#D4D4D8] bg-white px-4 text-sm font-medium text-[#18181B] hover:bg-[#F4F4F5] sm:h-10"
          >
            Go back
          </button>
          <button
            type="submit"
            disabled={blocked}
            {...(kind === "confirm" && !options.danger ? { "data-autofocus": true } : {})}
            className={cn(
              "h-11 rounded-lg px-4 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50 sm:h-10",
              options.danger ? "bg-rose-600 hover:bg-rose-700" : "bg-[#0D7A5F] hover:bg-[#0A624C]"
            )}
          >
            {options.confirmLabel ?? "Continue"}
          </button>
        </div>
      </form>
    </div>
  );
}
