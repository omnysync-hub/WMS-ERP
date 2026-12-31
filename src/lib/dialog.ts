/**
 * In-app replacements for window.confirm / window.prompt.
 *
 *   if (!(await askConfirm("Delete this item? It cannot be undone.", { confirmLabel: "Delete", danger: true }))) return;
 *   const reason = await askText("Reason for rejecting", { required: true });   // null = cancelled
 *
 * The first question (or first line) of the message is shown as the heading, the rest as body text.
 * <DialogHost /> in AppShell draws the dialog; requests queue if one is already open.
 */
export interface DialogOptions {
  confirmLabel?: string;
  danger?: boolean;
}

export interface TextOptions extends DialogOptions {
  defaultValue?: string;
  /** The confirm button stays off until something is typed. */
  required?: boolean;
  /** One-line answers (a name, a number) instead of a text box. */
  singleLine?: boolean;
}

export interface ChoiceOptions extends DialogOptions {
  choices: Array<{ value: string; label: string }>;
  noteLabel: string;
  noteRequired?: (choice: string) => boolean;
}

export type DialogRequest =
  | { kind: "confirm"; message: string; options: DialogOptions; resolve: (ok: boolean) => void }
  | { kind: "text"; message: string; options: TextOptions; resolve: (value: string | null) => void }
  | { kind: "choice"; message: string; options: ChoiceOptions; resolve: (value: { choice: string; note: string } | null) => void };

let listener: ((request: DialogRequest) => void) | null = null;

export function onDialogRequest(next: (request: DialogRequest) => void) {
  listener = next;
  return () => {
    if (listener === next) listener = null;
  };
}

export function askConfirm(message: string, options: DialogOptions = {}): Promise<boolean> {
  return new Promise((resolve) => (listener ? listener({ kind: "confirm", message, options, resolve }) : resolve(false)));
}

export function askText(message: string, options: TextOptions = {}): Promise<string | null> {
  return new Promise((resolve) => (listener ? listener({ kind: "text", message, options, resolve }) : resolve(null)));
}

export function askChoice(message: string, options: ChoiceOptions): Promise<{ choice: string; note: string } | null> {
  return new Promise((resolve) => (listener ? listener({ kind: "choice", message, options, resolve }) : resolve(null)));
}

/**
 * Heading = the question; body = the facts around it. "Budget is approved. Continue?" gives heading
 * "Continue?" with the fact below. A message that starts with its own line keeps that line as heading.
 */
export function splitMessage(message: string): { title: string; body: string } {
  const text = message.trim();
  const line = text.indexOf("\n");
  const question = text.search(/\?(\s|$)/);
  if (question >= 0 && (line < 0 || question < line)) {
    const upToQuestion = text.slice(0, question + 1);
    const lastSentence = upToQuestion.match(/^([\s\S]*[.)])\s+([A-Z][^.]*\?)$/);
    const after = text.slice(question + 1).trim();
    if (lastSentence) return { title: lastSentence[2], body: [lastSentence[1], after].filter(Boolean).join(" ") };
    return { title: upToQuestion, body: after };
  }
  const cut = line >= 0 ? line : text.length;
  return { title: text.slice(0, cut).trim().replace(/:$/, ""), body: text.slice(cut).trim() };
}
