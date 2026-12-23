import { randomBytes } from "node:crypto";
import type { Filter } from "../catalog.js";
import type { Language } from "../nlu/parse.js";
import type { Fields } from "../product.js";
import type { EditField } from "./texts.js";

/** A change to an existing product that has been understood but not made yet. */
export interface Change { fields: Fields; stockChange?: number; addTo?: ("sizes" | "colors")[]; removeFrom?: ("sizes" | "colors")[]; photos?: boolean; images?: string[]; replace?: boolean }

/** A product being put together. Nothing is in the catalogue until it is published or saved. */
export interface Draft {
  token: string; fields: Fields; images: string[]; skipped: EditField[]; history: EditField[];
  asking?: EditField; returning?: boolean; guess?: { typed: string; like: string };
}

export type PickAction = "edit" | "delete" | "open" | "publish" | "hide" | "change";
export type Step =
  | { kind: "pick"; token: string; action: PickAction; change?: Change; asNew?: Fields }
  | { kind: "field"; productId: number; field: EditField }
  | { kind: "photo"; productId: number; replace: boolean }
  | { kind: "loose"; token: string; images: string[]; productId?: number }
  | { kind: "confirm"; token: string; action: "delete" | "publish" | "categoryDelete"; id: number }
  | { kind: "confirm"; token: string; action: "change"; id: number; change: Change; otherwise?: Change }
  | { kind: "search" }
  | { kind: "category"; action: "add" | "rename"; id?: number };

/** Everything remembered about one person. Stored in the database after every message. */
export interface State {
  language?: Language; lastLanguage?: Language;
  draft?: Draft; discarded?: Draft; step?: Step;
  focus?: { id: number; at: number }; undo?: number;
  list?: { token: string; filter: Filter };
}

export const newToken = () => randomBytes(4).toString("hex");
export const newDraft = (fields: Fields = {}, images: string[] = []): Draft => ({ token: newToken(), fields, images, skipped: [], history: [] });
