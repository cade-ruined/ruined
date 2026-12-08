import type { CadenceEmailPayload } from "@/lib/communications/member-email-cadence-types";

type Common={name:string;email:string;from:string};
type Call={kind:"circle"|"membership";date:Date;url:string};
type Content=Common & ({kind:"graduation";circle?:string} | {kind:"placement"|"transfer";circle:string;leaders:string[];calls:Call[]});
const escape=(text:string)=>text.replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]!);
const calendar="https://members.theruinedproject.com/my/experiences";
const circle="https://members.theruinedproject.com/my/circle";
const schedule=new Intl.DateTimeFormat("en-US",{timeZone:"America/Denver",weekday:"long",month:"long",day:"numeric",year:"numeric",hour:"numeric",minute:"2-digit",timeZoneName:"short"});

export function renderGraduationEmail(input:Content):CadenceEmailPayload {
  const subject=input.kind==="graduation" ? "You’ve completed Foundations" : input.kind==="transfer" ? `Your new Circle is ${input.circle}` : `Welcome to ${input.circle}`;
  const paragraphs=[`Hi ${input.name.trim().split(/\s+/)[0] || "there"},`];
  const links:{label:string;url:string}[]=[];
  if(input.kind==="graduation") {
    paragraphs.push("Congratulations on completing Foundations. Thank you for the work you brought to these four calls.");
    paragraphs.push(input.circle ? `Your Circle is ${input.circle}. You can find your Circle and its people in My Ruined.` :
      "Libby and the team will place you in your Circle. Watch your inbox for its name, your Circle leader, and the links to your next calls.");
    if(input.circle) links.push({label:"Open My Circle",url:circle});
  } else {
    paragraphs.push(`Your ${input.kind==="transfer"?"new ":""}Circle is ${input.circle}. ${input.leaders.length===1?"Your Circle leader is":"Your Circle leaders are"} ${new Intl.ListFormat("en-US").format(input.leaders)}.`,
      "You’ll meet with the full membership for weekly calls and with your Circle twice a month. Holiday weeks can shift those dates. Here are your next scheduled calls.");
    for (const call of input.calls) links.push({label:`${call.kind==="circle"?input.circle+" Circle":"Membership"} · ${schedule.format(call.date)} · Join Google Meet`,url:call.url});
    links.push({label:"View your calendar",url:calendar});
  }
  const text=[...paragraphs,...links.map(link=>link.label+"\n"+link.url),"RU/NED"].join("\n\n");
  const html=`<!DOCTYPE html><html lang="en"><body style="margin:0;background:#f2efe7;color:#221f1c;font:16px/1.65 Arial,sans-serif"><table role="presentation" width="100%"><tr><td align="center"><table role="presentation" style="max-width:580px;width:100%"><tr><td style="padding:32px 24px"><p style="font-weight:bold">RU/NED</p><h1 style="font:36px/1.1 Georgia,serif">${escape(subject)}</h1>${paragraphs.map(p=>`<p>${escape(p)}</p>`).join("")}${links.map(link=>`<p><a style="color:inherit;text-decoration:underline" href="${escape(link.url)}">${escape(link.label)}</a></p>`).join("")}</td></tr></table></td></tr></table></body></html>`;
  return {from:input.from,to:input.email,replyTo:["connect@theruinedproject.com"],subject,text,html};
}
