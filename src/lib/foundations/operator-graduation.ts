import "server-only";

import type postgres from "postgres";
import { markCalendarAudiencesPendingForMember } from "@/lib/platform/calendar-audience-invalidation";

/** Attest actual off-platform completion and refresh call eligibility in the same transaction. */
export async function attestLiveFoundationsGraduation(
  tx: postgres.TransactionSql,
  input: { memberId: string; experienceId: string; actorAuthUserId: string; reason: string },
): Promise<boolean> {
  const [result] = await tx<Array<{ changed: boolean }>>`
    select private.ruined_attest_foundations_graduation(
      ${input.memberId}::uuid, ${input.experienceId}::uuid, ${input.actorAuthUserId}::uuid, ${input.reason}
    ) as changed
  `;
  if (result.changed) {
    await markCalendarAudiencesPendingForMember(tx, input);
  }
  return result.changed;
}
