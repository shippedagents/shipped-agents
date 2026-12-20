import { sha256, stringToBytes, type Hash } from "viem";
import { hashJson } from "@shippedcalls/sdk";

export const grokRequest = (text: string) => ({ action: "grok.qa", text, externalCharges: true });

/**
 * The content hash each signed action on a seat or a catalog listing covers. The messages that carry it are the desk's
 * own, from src/signing.ts.
 */
export const contentHash = {
  message: (text: string): Hash => sha256(stringToBytes(text)),
  grok: (text: string): Hash => hashJson(grokRequest(text)),
  bundle: (bundle: unknown): Hash => hashJson(bundle),
  selectSkill: (product: string): Hash => hashJson({ action: "skill.select", product }),
  removeSkill: (name: string): Hash => hashJson({ action: "skill.remove", name }),
  putSecret: (skill: string, name: string, value: string): Hash => hashJson({ action: "secret.put", skill, name, value }),
  deleteSecret: (skill: string, name: string): Hash => hashJson({ action: "secret.delete", skill, name }),
  listSecrets: (): Hash => hashJson({ action: "secret.list" }),
  deleteNote: (name: string): Hash => hashJson({ action: "note.delete", name }),
  submitProduct: (product: unknown, bundle: unknown): Hash => hashJson({ action: "catalog.submit", product, bundle }),
  withdrawProduct: (id: string): Hash => hashJson({ action: "catalog.withdraw", product: id }),
};
