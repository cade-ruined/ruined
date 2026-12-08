import { getApplicationDatabase } from "@/lib/database/server";
import { attestLiveFoundationsGraduation } from "@/lib/foundations/operator-graduation";
import { opsJson, requireOpsMutationRequest } from "@/lib/platform/ops-api";
import { OpsRepositoryError, requireOpsAdmin } from "@/lib/platform/ops-repository";

export const runtime="nodejs";
export const dynamic="force-dynamic";
export async function POST(request:Request,{params}:{params:Promise<{experienceId:string}>}) {
  const access=await requireOpsMutationRequest(request);
  if(access.response) return access.response;
  const {experienceId}=await params;
  const input=await request.json().catch(()=>null);
  const uuid=/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
  if(!uuid.test(experienceId) || !uuid.test(input?.registrationId ?? "") || typeof input?.reason!=="string" || input.reason.trim().length<10 || input.reason.length>2000)
    return opsJson({error:"Select a registration and describe the work or makeup you verified."},400);
  try {
    const changed=await getApplicationDatabase().begin(async tx=>{
      await requireOpsAdmin(tx,access.viewer.authUserId);
      const [roster]=await tx<Array<{member_id:string}>>`select member_id from experience_registrations where id=${input.registrationId}::uuid
        and experience_id=${experienceId}::uuid and status='registered' and member_id is not null`;
      if(!roster) return null;
      const [record]=await tx`select member_id from private.foundations_graduations where member_id=${roster.member_id}::uuid and experience_id=${experienceId}::uuid`;
      if(record) return false;
      const updated=await attestLiveFoundationsGraduation(tx,{memberId:roster.member_id,experienceId,reason:input.reason,actorAuthUserId:access.viewer.authUserId});
      await tx`select private.ruined_reconcile_graduation(${roster.member_id}::uuid,${experienceId}::uuid)`;
      return updated;
    });
    return changed===null ? opsJson({error:"This member needs a confirmed registration."},409) : opsJson({confirmed:true,changed});
  }catch(error) {
    if(error instanceof OpsRepositoryError) return opsJson({error:"Administrator access is required."},403);
    if((error as {code?:string}).code==="23514") return opsJson({error:"Confirm the member has active access and that their approved Foundations 04 call has ended."},409);
    return opsJson({error:"Graduation could not be recorded. Try again."},503);
  }
}
