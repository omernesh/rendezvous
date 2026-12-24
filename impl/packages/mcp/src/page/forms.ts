// An approval as the page holds it, and what the owner typed into it.
import type { ApprovalAsk } from '../server.js';

export interface PendingApproval extends ApprovalAsk {
  id: string;
  /** Who asked, for the page: the token's name and id. */
  askedBy?: string;
  created: number;
  /** The form was rebuilt (the item changed since it was asked). */
  changed?: boolean;
  /** An answer is running: a second submit is refused, not run twice. */
  busy?: boolean;
}

export class FormInputError extends Error {}

/**
 * The page's fields, typed by the form's own schema (the elicitation subset
 * the gates use: boolean, string with enum or length, integer). A field type
 * the page cannot show approves nothing.
 */
export function typeContent(properties: Record<string, Record<string, unknown>>, posted: URLSearchParams): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, p] of Object.entries(properties)) {
    if (name === 'approve') continue;
    const raw = posted.get(`f_${name}`);
    const title = String(p.title ?? name);
    if (p.type === 'boolean') {
      out[name] = raw === '1';
    } else if (p.type === 'string') {
      const v = raw ?? '';
      if (/[\p{Cc}\p{Cf}]/u.test(v)) throw new FormInputError(`${title}: no control characters`);
      if (Array.isArray(p.enum)) {
        if (!(p.enum as unknown[]).includes(v)) throw new FormInputError(`${title}: pick one of the choices`);
      } else {
        if (typeof p.maxLength === 'number' && v.length > p.maxLength) throw new FormInputError(`${title}: at most ${p.maxLength} characters`);
        if (typeof p.minLength === 'number' && v.length < p.minLength) throw new FormInputError(`${title}: at least ${p.minLength} characters`);
      }
      out[name] = v;
    } else if (p.type === 'integer' || p.type === 'number') {
      const v = (raw ?? '').trim();
      if (v === '') {
        out[name] = null; // cleared: no value (a limit field left blank sets no limit)
        continue;
      }
      if (!/^-?\d{1,9}$/.test(v)) throw new FormInputError(`${title}: a whole number`);
      const n = Number(v);
      if ((typeof p.minimum === 'number' && n < p.minimum) || (typeof p.maximum === 'number' && n > p.maximum)) {
        throw new FormInputError(`${title}: from ${p.minimum ?? '…'} to ${p.maximum ?? '…'}`);
      }
      out[name] = n;
    } else {
      throw new FormInputError('this approval has a field the page cannot show; decide it in your own terminal');
    }
  }
  return out;
}
