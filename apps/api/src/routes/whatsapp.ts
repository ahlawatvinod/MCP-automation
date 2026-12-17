import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authorize } from "../auth.ts";
import { BrandParams, Uuid, doc, parse } from "../http.ts";
import { approvalSummary, registerExecutor, requestApproval } from "../services/approvals.ts";
import { checkTestSend, executeTestSend, maskPhone, normaliseTestRecipient, TEST_SEND_ACTION, whatsappStatus, type TestSendPayload } from "../services/whatsapp.ts";

const TestMessage = z
  .object({
    to: z.string().min(5).max(20),
    template_id: Uuid.optional(),
    components: z.array(z.unknown()).max(20).optional(),
    text: z.string().min(1).max(1024).optional(),
    justification: z.string().max(1000).optional(),
  })
  .strict()
  .refine((b) => Boolean(b.template_id) !== Boolean(b.text), { message: "Give either template_id or text" });

/**
 * WhatsApp operations that are not conversations or campaigns:
 *  - test-message: asks for ONE message to a registered test recipient. Always an approval
 *    (whatsapp.test_send) that a different person decides; machine clients may request it,
 *    never decide it. Nothing is sent until the approval executes.
 *  - status: read-only summary (numbers, service windows, failures, templates, opt-outs).
 */
export default async function whatsappRoutes(app: FastifyInstance): Promise<void> {
  const { deps } = app;
  const { db } = deps;

  registerExecutor(TEST_SEND_ACTION, (payload, { tx, approval, deps: d }) => executeTestSend(tx, d, approval, payload));

  app.register(async (r) => {
    r.addHook("preHandler", app.authenticate);

    r.post(
      "/v1/brands/:brandId/whatsapp/test-message",
      { schema: doc("whatsapp", "Request approval to send one test message to a registered test recipient", { params: BrandParams, body: TestMessage }) },
      async (req, reply) => {
        const { brandId } = parse(BrandParams, req.params);
        const body = parse(TestMessage, req.body);
        const p = authorize(req, brandId, "approvals.request");
        const payload: TestSendPayload = { to: normaliseTestRecipient(body.to), template_id: body.template_id ?? null, text: body.text ?? null, components: body.components ?? [] };
        const approval = await db.brand(brandId, async (tx) => {
          const { phone } = await checkTestSend(tx, payload);
          return requestApproval(tx, deps, {
            brandId,
            action: TEST_SEND_ACTION,
            title: `Send one WhatsApp test ${payload.template_id ? "template" : "text"} message to ${maskPhone(payload.to)}`,
            payload: { ...payload },
            requestedBy: p,
            justification: body.justification,
            targetType: "whatsapp_phone",
            targetId: phone.id,
          });
        });
        return reply.status(202).send({ approval_required: true, approval: approvalSummary(approval) });
      },
    );

    r.get("/v1/brands/:brandId/whatsapp/status", { schema: doc("whatsapp", "WhatsApp summary: numbers, windows, failures, templates, opt-outs", { params: BrandParams }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      authorize(req, brandId, "analytics.read");
      return db.brand(brandId, (tx) => whatsappStatus(tx, deps));
    });
  });
}
