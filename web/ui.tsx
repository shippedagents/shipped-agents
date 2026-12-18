import type { ButtonHTMLAttributes, ComponentChildren } from "preact";
import { useEffect, useId, useMemo, useRef, useState } from "preact/hooks";
import { MARK } from "./chrome.ts";
import { problemOf, type Problem } from "./errors.ts";
import { short, span } from "./format.ts";
import { foreign, hostOf, parse, plainText, withReferences, type Block, type Inline } from "../src/markdown.ts";
import type { Step, Tone } from "./task.ts";

export function Mark({ size = 24 }: { size?: number }) {
  return (
    <svg class="sa-mark" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <path d={MARK.frame} class="sa-mark-line" fill-rule="evenodd" />
      {MARK.lines.map((d) => (
        <path key={d} d={d} class="sa-mark-line" />
      ))}
      <path d={MARK.s} class="sa-mark-s" />
    </svg>
  );
}

export function Lockup({ size = 26 }: { size?: number }) {
  return (
    <>
      <Mark size={size} />
      <span class="sa-word">Shipped</span>{" "}
      <span class="sa-sub">Agents</span>
    </>
  );
}

/** Seconds since the epoch, ticking every `every` milliseconds while the page is open. */
export function useNow(every = 1000) {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), every);
    return () => clearInterval(id);
  }, [every]);
  return now;
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { kind?: "solid" | "outline" | "quiet"; size?: "sm" | "lg"; busy?: boolean; block?: boolean };

export function Button({ kind = "outline", size, busy = false, block = false, children, disabled, type = "button", class: extra, ...rest }: ButtonProps) {
  const cls = ["btn", kind === "solid" && "btn-solid", kind === "quiet" && "btn-quiet", size && `btn-${size}`, block && "btn-block", extra].filter(Boolean).join(" ");
  return (
    <button {...rest} type={type as "button"} class={cls} disabled={disabled || busy} aria-busy={busy ? "true" : undefined}>
      {busy && <span class="spinner" aria-hidden="true" />}
      {children}
    </button>
  );
}

export function Stamp({ word, tone = "live", size, land = false }: { word: string; tone?: Tone; size?: "sm" | "lg"; land?: boolean }) {
  return (
    <span class="stamp" data-tone={tone} data-size={size} data-land={land ? "true" : undefined}>
      <span>{word}</span>
    </span>
  );
}

export interface LabelField {
  k: string;
  v: ComponentChildren;
  wide?: boolean;
  big?: boolean;
}

/** The shipping label every piece of work is drawn on: number, band, title, the facts, and its stamp. */
export function Label({ no, band, bandRight, draft = false, title, sub, fields, note, foot, titleEmpty = false, as: Heading = "p" }: { no: ComponentChildren; band: ComponentChildren; bandRight?: ComponentChildren; draft?: boolean; title: ComponentChildren; sub?: ComponentChildren; fields: LabelField[]; note?: ComponentChildren; foot?: ComponentChildren; titleEmpty?: boolean; as?: "p" | "h1" | "h2" }) {
  return (
    <article class="label">
      <header class="label-head">
        <span class="sa-lockup" aria-hidden="true">
          <Lockup size={22} />
        </span>
        <span class="label-no">{no}</span>
      </header>
      <div class="label-band" data-tone={draft ? "draft" : undefined}>
        <span>{band}</span>
        {bandRight && <span>{bandRight}</span>}
      </div>
      <div class="label-title">
        <Heading class="h" data-empty={titleEmpty ? "true" : undefined}>
          {title}
        </Heading>
        {sub && <p>{sub}</p>}
      </div>
      {note && <p class="label-note">{note}</p>}
      <dl class="label-grid">
        {fields.map((f) => (
          <div key={f.k} class={f.wide ? "wide" : undefined}>
            <dt>{f.k}</dt>
            <dd class={f.big ? "big" : undefined}>{f.v}</dd>
          </div>
        ))}
      </dl>
      {foot && <footer class="label-foot">{foot}</footer>}
    </article>
  );
}

export function Field({ id, label, optional, hint, error, count, children }: { id: string; label: ComponentChildren; optional?: boolean; hint?: ComponentChildren; error?: string | null; count?: { n: number; max: number }; children: ComponentChildren }) {
  return (
    <div class="field">
      <label for={id}>
        {label}
        {optional && <span class="field-optional">Optional</span>}
      </label>
      {hint && (
        <div class="field-hint" id={`${id}-hint`}>
          {hint}
        </div>
      )}
      {children}
      {count && (
        <span class="field-count" data-over={count.n > count.max ? "true" : undefined} aria-live="polite">
          {count.n.toLocaleString("en-GB")} / {count.max.toLocaleString("en-GB")}
        </span>
      )}
      {error && (
        <p class="field-error" id={`${id}-error`} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** The aria attributes that tie an input to its hint and error. */
export const described = (id: string, { hint, error }: { hint?: boolean; error?: string | null }) => ({
  id,
  "aria-invalid": error ? ("true" as const) : undefined,
  "aria-describedby": [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(" ") || undefined,
});

export function Notice({ tone, title, children, actions, role }: { tone?: "gold" | "ink" | "quiet"; title?: ComponentChildren; children?: ComponentChildren; actions?: ComponentChildren; role?: "alert" | "status" }) {
  return (
    <div class="notice" data-tone={tone} role={role}>
      {title && <strong>{title}</strong>}
      {children && <div>{children}</div>}
      {actions && <div class="btn-row">{actions}</div>}
    </div>
  );
}

/** What went wrong and what to do next. A refusal to wait out counts down before it offers to try again. */
export function ProblemNotice({ error, onRetry, retryLabel = "Try again", children }: { error: unknown; onRetry?: () => void; retryLabel?: string; children?: ComponentChildren }) {
  const problem: Problem = problemOf(error);
  const now = useNow();
  const [until] = useState(() => (problem.wait ? Math.floor(Date.now() / 1000) + problem.wait : 0));
  const waiting = until > now;
  const tone = problem.kind === "check" || problem.kind === "bug" ? "ink" : problem.kind === "declined" ? "quiet" : undefined;
  return (
    <Notice
      tone={tone}
      role="alert"
      title={problem.title}
      actions={
        onRetry || children ? (
          <>
            {onRetry && (
              <Button size="sm" onClick={onRetry} disabled={waiting}>
                {waiting ? `Try again in ${span(until - now)}` : retryLabel}
              </Button>
            )}
            {children}
          </>
        ) : undefined
      }
    >
      <p>{problem.detail}</p>
      {problem.code && problem.kind !== "declined" && <p class="caps">Code: {problem.code}</p>}
    </Notice>
  );
}

export function Disclosure({ summary, children, open = false }: { summary: ComponentChildren; children: ComponentChildren; open?: boolean }) {
  return (
    <details class="disclosure" open={open}>
      <summary>{summary}</summary>
      <div class="disclosure-body">{children}</div>
    </details>
  );
}

export function Copy({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setDone(true);
      setTimeout(() => setDone(false), 1600);
    } catch {
      setDone(false);
    }
  };
  return (
    <button type="button" onClick={copy} aria-label={`${label}: ${text}`}>
      {done ? "Copied" : label}
    </button>
  );
}

/** An address in mono, shortened on screen with the full value one copy away. */
export function Addr({ value, full = false }: { value: string; full?: boolean }) {
  return (
    <span class="copy">
      <span class="addr" title={value}>
        {full ? value : short(value)}
      </span>
      <Copy text={value} />
    </span>
  );
}

export function Track({ steps, label }: { steps: Step[]; label: string }) {
  return (
    <ol class="track" aria-label={label}>
      {steps.map((s) => (
        <li key={s.label} data-state={s.state} aria-current={s.state === "now" ? "step" : undefined}>
          <span class="bar" aria-hidden="true" />
          <span>
            {s.label}
            <span class="visually-hidden">{s.state === "done" ? ", done" : s.state === "now" ? ", under way" : s.state === "stopped" ? ", stopped" : ", to come"}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}

export function Skeleton({ lines = 3, width = "100%" }: { lines?: number; width?: string }) {
  return (
    <div class="stack-sm" aria-hidden="true">
      {Array.from({ length: lines }, (_, i) => (
        <span key={i} class="skeleton" style={{ width: i === lines - 1 ? "60%" : width }} />
      ))}
    </div>
  );
}

export function Loading({ what }: { what: string }) {
  return (
    <div class="status-line" role="status">
      <span class="spinner" aria-hidden="true" />
      {what}
    </div>
  );
}

/**
 * A box that scrolls is a keyboard stop, named for screen readers, so what overflows can be read without a mouse; one
 * that fits is left out of the tab order. `content` re-measures the box when what it holds changes.
 */
function useScrollStop<T extends HTMLElement>(label: string, content: unknown) {
  const ref = useRef<T>(null);
  const [scrolls, setScrolls] = useState(false);
  useEffect(() => {
    const box = ref.current;
    if (!box) return;
    const fit = () => setScrolls(box.scrollWidth > box.clientWidth + 1 || box.scrollHeight > box.clientHeight + 1);
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(box);
    return () => observer.disconnect();
  }, [content]);
  return [ref, scrolls ? { tabIndex: 0, role: "region" as const, "aria-label": label } : {}] as const;
}

/** Raw text exactly as served: a signed message, a document, a log. */
export function Raw({ label, children }: { label: string; children: string }) {
  const [ref, stop] = useScrollStop<HTMLPreElement>(label, children);
  return (
    <pre ref={ref} class="raw" {...stop}>
      {children}
    </pre>
  );
}

function CodeBlock({ text }: { text: string }) {
  const [ref, stop] = useScrollStop<HTMLPreElement>("Code block", text);
  return (
    <pre ref={ref} {...stop}>
      <code>{text}</code>
    </pre>
  );
}

function Table({ block }: { block: Extract<Block, { type: "table" }> }) {
  const [ref, stop] = useScrollStop<HTMLTableElement>(block.head.map(plainText).join(", "), block);
  const align = (c: number) => (block.align[c] ? { textAlign: block.align[c]! } : undefined);
  return (
    <table ref={ref} {...stop}>
      <thead>
        <tr>
          {block.head.map((cell, c) => (
            <th key={c} scope="col" style={align(c)}>
              <Inlines nodes={cell} />
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {block.rows.map((row, r) => (
          <tr key={r}>
            {row.map((cell, c) => (
              <td key={c} style={align(c)}>
                <Inlines nodes={cell} />
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** A modal on the browser's own dialog element: Escape closes it and focus returns where it was. */
export function Dialog({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: string; children: ComponentChildren }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog ref={ref} aria-labelledby={titleId} onClose={onClose} onCancel={onClose}>
      <div class="dialog-body">
        <h2 id={titleId}>{title}</h2>
        {children}
      </div>
      <button type="button" class="btn btn-quiet btn-sm dialog-close" onClick={onClose} aria-label="Close">
        Close
      </button>
    </dialog>
  );
}

function Inlines({ nodes }: { nodes: Inline[] }) {
  return (
    <>
      {nodes.map((n, i) => {
        switch (n.type) {
          case "text":
            return withReferences(n.text);
          case "strong":
            return (
              <strong key={i}>
                <Inlines nodes={n.children} />
              </strong>
            );
          case "em":
            return (
              <em key={i}>
                <Inlines nodes={n.children} />
              </em>
            );
          case "del":
            return (
              <del key={i}>
                <Inlines nodes={n.children} />
              </del>
            );
          case "code":
            return <code key={i}>{n.text}</code>;
          case "br":
            return <br key={i} />;
          case "image":
            return <ImageRef key={i} src={n.src} alt={n.alt} />;
          case "link": {
            const external = /^(https?|mailto):/.test(n.href);
            return (
              <a key={i} href={n.href} class={external ? "ext" : undefined} {...(external ? { target: "_blank", rel: "noopener noreferrer nofollow ugc" } : {})}>
                <Inlines nodes={n.children} />
              </a>
            );
          }
        }
      })}
    </>
  );
}

/** An image in a report is never fetched by the page: the reader sees where it is and opens it if they choose. */
function ImageRef({ src, alt }: { src: string; alt: string }) {
  const host = hostOf(src);
  const safe = host && /^https?:/.test(src);
  return (
    <span class="image-ref">
      <span>
        <span class="caps">Image</span> {alt || "No description"}
      </span>
      {safe ? (
        <a href={src} target="_blank" rel="noopener noreferrer nofollow ugc" class="ext">
          Open the image from {host}
        </a>
      ) : (
        <span class="muted">The image's address is not a web address, so it is not linked.</span>
      )}
    </span>
  );
}

function Blocks({ blocks, top }: { blocks: Block[]; top: number }) {
  return (
    <>
      {blocks.map((b, i) => {
        switch (b.type) {
          case "heading": {
            const Tag = `h${Math.min(6, b.level + top - 1)}` as "h2";
            return (
              <Tag key={i}>
                <Inlines nodes={b.children} />
              </Tag>
            );
          }
          case "paragraph":
            return (
              <p key={i}>
                <Inlines nodes={b.children} />
              </p>
            );
          case "code":
            return <CodeBlock key={i} text={b.text} />;
          case "quote":
            return (
              <blockquote key={i}>
                <Blocks blocks={b.children} top={top} />
              </blockquote>
            );
          case "hr":
            return <hr key={i} />;
          case "list": {
            const items = b.items.map((item, j) => (
              <li key={j}>
                {item.length === 1 && item[0]!.type === "paragraph" ? <Inlines nodes={item[0]!.children} /> : <Blocks blocks={item} top={top} />}
              </li>
            ));
            return b.ordered ? (
              <ol key={i} start={b.start === 1 ? undefined : b.start}>
                {items}
              </ol>
            ) : (
              <ul key={i}>{items}</ul>
            );
          }
          case "table":
            return <Table key={i} block={b} />;
        }
      })}
    </>
  );
}

/** `foreign`: written outside the desk, so it may not link into this site. */
/** `top`: the level its first heading level is shown at, one under the page's own title unless a section's header sits between. */
export function Markdown({ source, foreign: outside = false, top = 2 }: { source: string; foreign?: boolean; top?: number }) {
  const blocks = useMemo(() => (outside ? foreign(parse(source)) : parse(source)), [source, outside]);
  return (
    <div class="prose">
      <Blocks blocks={blocks} top={top} />
    </div>
  );
}

/** Saves text or bytes as a file the reader downloads, without a round trip to the desk. */
export function download(name: string, data: string | Uint8Array<ArrayBuffer>, type = "application/json") {
  const url = URL.createObjectURL(new Blob([data], { type: typeof data === "string" ? `${type};charset=utf-8` : type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
