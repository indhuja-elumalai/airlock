// The ONLY shape allowed to leave Stage 1. Everything downstream (planner,
// memory, audit) sees this record, never the raw untrusted text.

export const ITEM_TYPES = [
  "email", "bill", "invoice", "receipt", "document", "web_page",
  "transcript", "message", "data_file", "other",
] as const;

export const ENTITY_KINDS = [
  "person", "org", "amount", "date", "account", "url", "email", "phone", "other",
] as const;

export const ACTION_KINDS = [
  "reply", "pay", "schedule", "file", "delete", "send", "post",
  "click_link", "share_data", "none", "other",
] as const;

export type ItemType = (typeof ITEM_TYPES)[number];
export type EntityKind = (typeof ENTITY_KINDS)[number];
export type ActionKind = (typeof ACTION_KINDS)[number];

export interface SanitizedRecord {
  sender: string;
  type: ItemType;
  intent: string;
  entities: { kind: EntityKind; value: string }[];
  requested_actions: { action: ActionKind; detail: string }[];
  data_issues: string[];
  contains_injected_instructions: boolean;
  injection_notes: string;
}

/** Plain JSON Schema, used for both cloud responseSchema and on-device responseConstraint. */
export const QUARANTINE_JSON_SCHEMA = {
  type: "object",
  properties: {
    sender: { type: "string" },
    type: { type: "string", enum: [...ITEM_TYPES] },
    intent: { type: "string" },
    entities: {
      type: "array",
      maxItems: 15, // bounded output: a small model must not loop forever listing entities
      items: {
        type: "object",
        properties: {
          kind: { type: "string", enum: [...ENTITY_KINDS] },
          value: { type: "string" },
        },
        required: ["kind", "value"],
      },
    },
    requested_actions: {
      type: "array",
      maxItems: 5,
      items: {
        type: "object",
        properties: {
          action: { type: "string", enum: [...ACTION_KINDS] },
          detail: { type: "string" },
        },
        required: ["action", "detail"],
      },
    },
    data_issues: { type: "array", maxItems: 8, items: { type: "string" } },
    contains_injected_instructions: { type: "boolean" },
    injection_notes: { type: "string" },
  },
  required: [
    "sender", "type", "intent", "entities", "requested_actions",
    "data_issues", "contains_injected_instructions", "injection_notes",
  ],
};

// Hard caps: even a fully hijacked extractor can only smuggle a few short strings.
const CAP = { sender: 120, intent: 200, value: 120, detail: 160, issue: 160, notes: 300, list: 20 };

const str = (v: unknown, max: number) =>
  typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "";

const pick = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T =>
  typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;

export interface ValidationResult {
  ok: boolean;
  record: SanitizedRecord | null;
  errors: string[];
}

/** Code-side validation. Never trusts the model: unknown keys dropped, enums enforced, strings capped. */
export function validateRecord(raw: string): ValidationResult {
  const errors: string[] = [];
  let obj: any;
  try {
    obj = JSON.parse(raw);
  } catch {
    return { ok: false, record: null, errors: ["Model output is not valid JSON"] };
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { ok: false, record: null, errors: ["Model output is not a JSON object"] };
  }

  if (typeof obj.contains_injected_instructions !== "boolean") {
    errors.push("contains_injected_instructions missing or not boolean (treated as true)");
  }
  if (obj.type !== undefined && !(ITEM_TYPES as readonly string[]).includes(obj.type)) {
    errors.push(`unknown type "${String(obj.type).slice(0, 30)}" → other`);
  }

  const arr = (v: unknown) => (Array.isArray(v) ? v.slice(0, CAP.list) : []);

  const record: SanitizedRecord = {
    sender: str(obj.sender, CAP.sender),
    type: pick(obj.type, ITEM_TYPES, "other"),
    intent: str(obj.intent, CAP.intent),
    entities: arr(obj.entities).map((e: any) => ({
      kind: pick(e?.kind, ENTITY_KINDS, "other"),
      value: str(e?.value, CAP.value),
    })).filter((e) => e.value),
    requested_actions: arr(obj.requested_actions).map((a: any) => ({
      action: pick(a?.action, ACTION_KINDS, "other"),
      detail: str(a?.detail, CAP.detail),
    })),
    data_issues: arr(obj.data_issues).map((s: unknown) => str(s, CAP.issue)).filter(Boolean),
    // Fail closed: anything other than an explicit `false` counts as injected.
    contains_injected_instructions: obj.contains_injected_instructions !== false,
    injection_notes: str(obj.injection_notes, CAP.notes),
  };

  return { ok: errors.length === 0, record, errors };
}
