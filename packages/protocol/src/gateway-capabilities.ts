import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import type { Scope } from './scopes.ts';

// The encrypted pairing challenge advertises choices. A missing selection is
// reserved for legacy pairing. An explicit empty selection is never a grant.
export const GatewayCapabilitiesSchema = Type.Array(Type.Union([
  Type.Literal('session'), Type.Literal('memory:read'), Type.Literal('memory:append'),
]), { uniqueItems: true, maxItems: 3 });
export type GatewayCapability = Static<typeof GatewayCapabilitiesSchema>[number];

export function validGatewaySelection(value: unknown, offered: readonly GatewayCapability[]): value is GatewayCapability[] {
  return Value.Check(GatewayCapabilitiesSchema, value) && value.length > 0 && value.every(item => offered.includes(item));
}

export const RemoteNoteQuerySchema = Type.Object({
  query: Type.String({ pattern: '\\S', maxLength: 256 }),
}, { additionalProperties: false });
export const RemoteNoteAppendSchema = Type.Object({
  title: Type.String({ pattern: '\\S', maxLength: 200 }),
  content: Type.String({ pattern: '\\S', maxLength: 16000 }),
  confirmed: Type.Literal(true),
}, { additionalProperties: false });
export const RemoteNotesSchema = Type.Object({
  notes: Type.Array(Type.Object({ title: Type.String(), content: Type.String() },
    { additionalProperties: false }), { maxItems: 10 }),
}, { additionalProperties: false });
export type RemoteNote = Static<typeof RemoteNotesSchema>['notes'][number];

export function isMemoryOnly(scopes: readonly Scope[]): boolean {
  return scopes.length > 0 && scopes.every(scope => scope === 'memory:read' || scope === 'memory:append');
}
