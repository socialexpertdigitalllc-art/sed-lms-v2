import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { onBehalfOf } from "@/lib/auth/onBehalfOf";
import { getUserPermissions } from "@/lib/permissions/resolver";
import { createContractSchema } from "@/lib/contracts/schema";
import { buildContractSnapshot, applyPriceOverrides, validateSnapshotFields } from "@/lib/contracts/merge";
import { isContractTemplateKey } from "@/lib/contracts/templates";
import { buildReplacements, formatLeadField, type ContractPlaceholderRow } from "@/lib/contracts/placeholders";
import { getAppSettings } from "@/lib/settings/appSettings";
import { copyDoc, exportPdf, docUrl } from "@/lib/google/drive";
import { replaceAllText, getDocument, batchUpdateDoc } from "@/lib/google/docs";
import { parsePaymentPlan, isPaidInFull, type PaymentPlan } from "@/lib/contracts/payments";
import { docToBlocks, buildEditRequests, placePaymentTerms } from "@/lib/contracts/docEdit";
import { checkPdfUpload, filePart } from "@/lib/contracts/upload";
import type { Lead } from "@/lib/leads/types";
import { isLeadHidden } from "@/lib/hitlist/visibility";

export const runtime = "nodejs";

export async function POST(req: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const perms = await getUserPermissions(user.id);
  if (!perms.has("contracts.send")) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  // JSON for a template contract; multipart (`data` JSON + `file`) when the
  // agent sends their own PDF, so the draft and its file arrive together.
  let body: unknown;
  let upload: { bytes: Uint8Array; name: string } | null = null;
  if ((req.headers.get("content-type") ?? "").includes("multipart/form-data")) {
    const form = await req.formData().catch(() => null);
    if (!form) return NextResponse.json({ error: "Could not read the upload" }, { status: 400 });
    try {
      body = JSON.parse(String(form.get("data") ?? "{}"));
    } catch {
      return NextResponse.json({ error: "Invalid input" }, { status: 422 });
    }
    upload = await filePart(form);
  } else {
    body = await req.json().catch(() => null);
  }
  const parsed = createContractSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid input", issues: parsed.error.flatten() }, { status: 422 });
  }
  const input = parsed.data;
  const isUpload = input.source === "upload";
  let uploadName: string | null = null;
  if (isUpload) {
    if (!upload) return NextResponse.json({ error: "Choose the PDF to send" }, { status: 422 });
    const check = checkPdfUpload(upload.bytes, upload.name);
    if (!check.ok) return NextResponse.json({ error: check.message }, { status: 422 });
    uploadName = check.name;
  } else if (!isContractTemplateKey(input.template_key)) {
    return NextResponse.json({ error: "Unknown contract template" }, { status: 422 });
  }

  const admin = createAdminClient();

  const { data: leadRaw } = await admin.from("leads").select("*").eq("id", input.lead_id).is("deleted_at", null).maybeSingle();
  if (!leadRaw) return NextResponse.json({ error: "Lead not found" }, { status: 404 });
  if (await isLeadHidden(admin, perms, input.lead_id)) return NextResponse.json({ error: "Lead not found" }, { status: 404 });
  const lead = leadRaw as Lead;

  const forUser = onBehalfOf(user.id); // who this is credited to
  const { data: profile } = await admin.from("profiles").select("display_name").eq("id", forUser).maybeSingle();
  const agentName = profile?.display_name ?? "";
  const contractDate = new Date().toISOString().slice(0, 10);
  // Agents may discount, so the request can override the lead's prices. Everything
  // downstream (stored columns, placeholder merge, validation) uses this snapshot.
  const snapshot = applyPriceOverrides(buildContractSnapshot(lead, { agentName, contractDate }), {
    one_time_price: input.one_time_price,
    yearly_price: input.yearly_price,
  });

  const check = validateSnapshotFields(snapshot);
  if (!check.ok) {
    return NextResponse.json({ error: "Missing required fields", missing: check.missing }, { status: 422 });
  }

  // The payment schedule must add up to the (possibly discounted) fee. An
  // uploaded PDF carries its own terms, so no schedule is recorded for it.
  let paymentPlan: PaymentPlan | null = null;
  if (!isUpload) {
    const plan = parsePaymentPlan(input.payment_plan, snapshot.one_time_price);
    if (!plan.ok) return NextResponse.json({ error: plan.message }, { status: 422 });
    paymentPlan = isPaidInFull(plan.value) ? null : plan.value;
  }

  const { data: mailbox } = await admin.from("company_mailboxes").select("id, status").eq("id", input.mailbox_id).maybeSingle();
  if (!mailbox) return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
  if (mailbox.status !== "verified") return NextResponse.json({ error: "Selected mailbox is not verified" }, { status: 409 });

  // Resolve the Google template (if chosen).
  let googleDocId: string | null = null;
  let templateTokens: string[] = [];
  if (input.google_template_id && !isUpload) {
    const { data: tpl } = await admin
      .from("contract_templates")
      .select("id, google_doc_id, placeholders")
      .eq("id", input.google_template_id)
      .maybeSingle();
    if (!tpl) return NextResponse.json({ error: "Selected template not found" }, { status: 404 });
    googleDocId = tpl.google_doc_id;
    templateTokens = (tpl.placeholders as string[] | null) ?? [];
  }

  // Insert the draft first so we own an id for the stored PDF path.
  const { data: contract, error } = await admin
    .from("contracts")
    .insert({
      lead_id: input.lead_id,
      created_by: forUser,
      mailbox_id: input.mailbox_id,
      template_key: isUpload ? "upload" : input.template_key,
      google_template_id: isUpload ? null : (input.google_template_id ?? null),
      business_name: snapshot.business_name,
      business_phone: snapshot.business_phone,
      business_email: snapshot.business_email,
      one_time_price: snapshot.one_time_price,
      yearly_price: snapshot.yearly_price,
      agent_name: snapshot.agent_name,
      contract_date: snapshot.contract_date,
      message_body: input.message_body,
      recipient_email: snapshot.business_email,
      payment_plan: paymentPlan,
      status: "draft",
    })
    .select("*")
    .single();
  if (error || !contract) return NextResponse.json({ error: error?.message ?? "Create failed" }, { status: 400 });

  // Upload path: the agent's file is the contract.
  if (isUpload && upload) {
    const pdfPath = `${contract.id}.pdf`;
    const { error: upErr } = await admin.storage
      .from("contracts")
      .upload(pdfPath, upload.bytes, { contentType: "application/pdf", upsert: true });
    if (upErr) {
      await admin.from("contracts").delete().eq("id", contract.id);
      return NextResponse.json({ error: `Could not store the PDF: ${upErr.message}` }, { status: 502 });
    }
    await admin.from("contracts").update({ pdf_path: pdfPath, pdf_uploaded_name: uploadName }).eq("id", contract.id);
    contract.pdf_path = pdfPath;
    contract.pdf_uploaded_name = uploadName;
  }

  // What the composer should tell the agent about the payment terms.
  let notice: string | null = null;

  // Google path: copy → replaceAllText → export PDF → store. On any failure,
  // delete the just-created draft so we don't leave a broken record.
  if (googleDocId) {
    try {
      // Custom placeholders: operator-defined tokens bound to whitelisted lead
      // columns. Resolved from the already-loaded lead and snapshotted onto the
      // contract so it stays explainable if the definitions change later.
      const { data: customDefs } = await admin
        .from("contract_placeholders")
        .select("id, token, lead_field, label");
      const customFields: Record<string, string> = {};
      for (const def of (customDefs ?? []) as ContractPlaceholderRow[]) {
        customFields[def.token] = formatLeadField(lead, def.lead_field);
      }

      const settings = await getAppSettings();
      const timeZone = settings.work_timezone;
      const replacements = [
        ...buildReplacements(snapshot, { timeZone, paymentPlan }),
        ...Object.entries(customFields).map(([token, value]) => ({ token, value })),
      ];

      const name = `Contract — ${snapshot.business_name || "Client"} — ${contractDate}`;
      // Keep generated copies out of the templates folder (else they show up in
      // the admin "Available in Drive" list). Unset = previous behaviour.
      const newDocId = await copyDoc(googleDocId, name, settings.generated_contracts_folder_id ?? undefined);
      await replaceAllText(newDocId, replacements);

      // A schedule, but the template has nowhere marked for it: add the terms
      // after the line quoting the price, or ask the agent to place them.
      const hasSlot = templateTokens.some((t) => t === "{{payment_terms}}" || t === "{{payment_schedule}}");
      if (paymentPlan && !hasSlot) {
        const doc = await getDocument(newDocId);
        const edit = placePaymentTerms(docToBlocks(doc.body), paymentPlan, snapshot.one_time_price);
        if (edit) {
          await batchUpdateDoc(newDocId, buildEditRequests(docToBlocks(doc.body), [edit]), doc.revisionId);
          notice = "The payment schedule was added after the line with the price — check it in the preview.";
        } else {
          notice = "This template has no {{payment_terms}} placeholder and no line with the price, so the payment schedule isn't in the contract yet — add it with Edit contract.";
        }
      }

      const pdf = await exportPdf(newDocId);
      const pdfPath = `${contract.id}.pdf`;
      await admin.storage.from("contracts").upload(pdfPath, pdf, { contentType: "application/pdf", upsert: true });
      await admin
        .from("contracts")
        .update({
          pdf_path: pdfPath,
          generated_doc_id: newDocId,
          generated_doc_url: docUrl(newDocId),
          custom_fields: customFields,
        })
        .eq("id", contract.id);
      contract.pdf_path = pdfPath;
      contract.generated_doc_id = newDocId;
      contract.generated_doc_url = docUrl(newDocId);
    } catch (e) {
      await admin.from("contracts").delete().eq("id", contract.id);
      return NextResponse.json({ error: `Google template generation failed: ${(e as Error).message}` }, { status: 502 });
    }
  }

  await admin.from("activity_log").insert({
    user_id: user.id, action: "contract.created", entity_type: "contract", entity_id: contract.id,
    new_value: {
      lead_id: input.lead_id,
      google: !!googleDocId,
      source: input.source,
      payments: paymentPlan?.payments.length ?? 1,
    },
  });

  return NextResponse.json({ contract, notice }, { status: 201 });
}
