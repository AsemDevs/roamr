import * as clack from "@clack/prompts";
import { RoamrError } from "./context.js";

export interface Choice<T extends string | null> {
  value: T;
  label: string;
  hint?: string;
}

/** The questions roamr asks; tests drive it with scripted answers. */
export interface Prompter {
  multiselect(message: string, choices: Choice<string>[], initial: string[]): Promise<string[]>;
  select(message: string, choices: Choice<string | null>[], initial: string | null): Promise<string | null>;
  confirm(message: string, initial: boolean): Promise<boolean>;
  text(message: string, validate: (value: string) => string | undefined): Promise<string>;
  note(message: string, title: string): void;
}

function answered<T>(value: T | symbol): T {
  if (typeof value === "symbol") {
    clack.cancel("Cancelled.");
    throw new RoamrError("cancelled", 130);
  }
  return value;
}

export const clackPrompter: Prompter = {
  async multiselect(message, choices, initial) {
    return answered<string[]>(
      await clack.multiselect<string>({
        message,
        options: choices.map((c) => ({ value: c.value, label: c.label, hint: c.hint })),
        initialValues: initial,
        required: false,
      }),
    );
  },
  async select(message, choices, initial) {
    return answered<string | null>(
      await clack.select<string | null>({
        message,
        options: choices.map((c) => ({ value: c.value, label: c.label, hint: c.hint })),
        initialValue: initial,
      }),
    );
  },
  async confirm(message, initial) {
    return answered<boolean>(await clack.confirm({ message, initialValue: initial }));
  },
  async text(message, validate) {
    return answered<string>(await clack.text({ message, validate: (v) => validate(v ?? "") }));
  },
  note(message, title) {
    clack.note(message, title);
  },
};
