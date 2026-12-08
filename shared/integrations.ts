// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
export const IntegrationRequest = z.discriminatedUnion("action", [
 z.object({ action: z.literal("status") }).strict(),
 z.object({ action: z.literal("begin"), token: z.string().regex(/^\d{5,20}:[A-Za-z0-9_-]{20,100}$/), version: z.number().int().nonnegative() }).strict(),
 ...(["poll", "test", "commit", "cancel"] as const).map(action => z.object({ action: z.literal(action), candidateId: z.string().uuid() }).strict()),
 z.object({ action: z.literal("disconnect"), version: z.number().int().nonnegative() }).strict(),
]);
export type IntegrationCommand = z.infer<typeof IntegrationRequest>;
export interface IntegrationStatus {
 version: number; connected: boolean; botUsername?: string; activatedAt?: string;
 candidate?: { id: string; botUsername?: string; state: "validating" | "waiting" | "paired" | "tested"; expiresAt: number };
 pairingUrl?: string; credentialError?: string;
}
export type IntegrationReply = { ok: true; status: IntegrationStatus } | { ok: false; error: string };
export interface IntegrationManager { manage(session: string, command: unknown): Promise<IntegrationReply> }
