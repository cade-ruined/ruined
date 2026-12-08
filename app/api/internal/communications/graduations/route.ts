import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { processGraduationWorkflow } from "@/lib/foundations/graduation-worker";
export const runtime="nodejs";
export const dynamic="force-dynamic";
export const maxDuration=180;
export async function GET(request:Request) {
  const expected=process.env.CRON_SECRET?.trim() ?? "",authorization=request.headers.get("authorization") ?? "";
  const supplied=authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  const encoder=new TextEncoder(),a=encoder.encode(expected),b=encoder.encode(supplied);
  if (!a.length || a.length!==b.length || !timingSafeEqual(a,b)) return NextResponse.json({error:"Unauthorized"},{status:401});
  try {
    const result=await processGraduationWorkflow();
    return NextResponse.json(result,{status:result.emailReady || !result.emailEnabled ? 200 : 503,headers:{"Cache-Control":"private, no-store"}});
  } catch {
    return NextResponse.json({error:"Graduation workflows are unavailable."},{status:503,headers:{"Cache-Control":"private, no-store"}});
  }
}
export const POST=GET;
