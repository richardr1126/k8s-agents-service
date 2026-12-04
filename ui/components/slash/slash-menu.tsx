"use client";

import { useAui, useAuiState } from "@assistant-ui/react";
import { useEffect, useId, useRef, useState, type FC, type KeyboardEvent } from "react";
import { skillIcon, useCatalog } from "@/components/command-view";
import { filterByName } from "@/lib/slash";
import { cn } from "@/lib/utils";
import type { SlashCommands } from "./use-slash-commands";

type Entry = {
  key: string;
  name: string;
  label: string;
  arg?: string;
  description: string;
  group: "Commands" | "Skills" | "Models" | "Modes";
  /** What Enter or a click does. */
  onPick: () => void;
  /** What Tab puts in the message box. */
  completion: string;
};

const NAME = /^\/([a-z0-9-]*)$/i;
const CHOICE = /^\/(model|mode)[ \t]+([^\n]*)$/i;

/**
 * The list over the message box while a slash command is typed: the commands and
 * skills, or the models or modes to pick from. The box keeps the focus.
 */
export function useSlashMenu(slash: SlashCommands) {
  const aui = useAui();
  const text = useAuiState((s) => s.composer.text);
  const id = useId();
  const [focused, setFocused] = useState(false);
  /** The text Esc closed the menu on; typing on opens it again. */
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [highlight, setHighlight] = useState({ text: "", index: 0 });

  const set = (value: string) => aui.composer().setText(value);
  const entries: Entry[] = [];
  const name = text.match(NAME);
  const choice = text.match(CHOICE);
  if (name) {
    for (const c of filterByName(slash.commands, name[1]!)) {
      const completion = `/${c.name}${c.arg ? " " : ""}`;
      const onPick = () => slash.run({ name: c.name, arg: "" });
      entries.push({ ...c, key: c.name, label: `/${c.name}`, group: "Commands", onPick, completion });
    }
    for (const c of filterByName(slash.skills, name[1]!)) {
      const completion = `/${c.name} `;
      entries.push({ ...c, key: c.name, label: `/${c.name}`, group: "Skills", onPick: () => set(completion), completion });
    }
  } else if (choice) {
    const kind = choice[1]!.toLowerCase() as "model" | "mode";
    for (const o of filterByName(kind === "model" ? slash.models : slash.modes, choice[2]!.trim())) {
      entries.push({
        key: o.value,
        name: o.name,
        label: o.name,
        description: o.description,
        group: kind === "model" ? "Models" : "Modes",
        onPick: () => slash.run({ name: kind, arg: o.name }),
        completion: `/${kind} ${o.name}`,
      });
    }
  }

  const open = focused && dismissed !== text && entries.length > 0;
  // Typing moves the highlight back to the best match.
  const index = highlight.text === text ? Math.min(highlight.index, Math.max(0, entries.length - 1)) : 0;
  const move = (next: number) => setHighlight({ text, index: (next + entries.length) % entries.length });

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!open || e.nativeEvent.isComposing || e.keyCode === 229) return;
    const entry = entries[index]!;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") move(index + (e.key === "ArrowDown" ? 1 : -1));
    else if (e.key === "Enter" && !e.shiftKey) entry.onPick();
    else if (e.key === "Tab" && !e.shiftKey) set(entry.completion);
    else if (e.key === "Escape") {
      setDismissed(text);
      // Not the run's Esc.
      e.nativeEvent.stopImmediatePropagation();
    } else return;
    e.preventDefault();
  };

  return {
    open,
    entries,
    index,
    id,
    move,
    inputProps: {
      onKeyDown,
      onFocus: () => setFocused(true),
      onBlur: () => setFocused(false),
      // An open menu takes Esc first.
      cancelOnEscape: !open,
      ...(open && {
        role: "combobox",
        "aria-expanded": true,
        "aria-controls": id,
        "aria-activedescendant": `${id}-${index}`,
      }),
    },
  };
}

export const SlashMenu: FC<{ menu: ReturnType<typeof useSlashMenu> }> = ({ menu: { open, entries, index, id, move } }) => {
  const catalog = useCatalog();
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [index, open]);
  if (!open) return null;
  return (
    <div
      ref={list}
      id={id}
      role="listbox"
      aria-label={entries[0]!.group}
      className="bg-popover text-popover-foreground absolute inset-x-0 bottom-full z-20 mb-2 max-h-72 overflow-y-auto rounded-xl border p-1 shadow-lg"
    >
      {entries.map((entry, i) => {
        const skill = entry.group === "Skills" ? catalog?.find((s) => s.name === entry.name) : undefined;
        return (
          <div key={`${entry.group}-${entry.key}`} role="presentation">
            {entry.group !== entries[i - 1]?.group && (
              <p aria-hidden className="text-muted-foreground px-2 pt-1.5 pb-1 text-xs font-medium">
                {entry.group}
              </p>
            )}
            <div
              id={`${id}-${i}`}
              role="option"
              aria-selected={i === index}
              onPointerMove={() => i !== index && move(i)}
              // Keeps the message box focused.
              onMouseDown={(e) => e.preventDefault()}
              onClick={entry.onPick}
              className={cn("flex cursor-pointer items-baseline gap-2 rounded-lg px-2 py-1.5 text-sm", i === index && "bg-accent text-accent-foreground")}
            >
              {entry.group === "Skills" && <span className="self-center">{skillIcon(skill?.ui.icon)}</span>}
              <span className="shrink-0 font-medium">{entry.label}</span>
              {entry.arg && <span className="text-muted-foreground hidden shrink-0 text-xs sm:inline">{entry.arg}</span>}
              <span className="text-muted-foreground min-w-0 truncate text-xs">{entry.description}</span>
            </div>
          </div>
        );
      })}
    </div>
  );
};
