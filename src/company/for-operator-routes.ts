/**
 * `GET /api/company/for-operator[?counts=1]` and `POST /api/company/for-operator/act` — the operator's
 * one list across every workspace (src/company/for-operator.ts). His hand only: the admin token from
 * this Mac, `x-mc-operator: 1`, no agent header. Robert, a Lead, a workspace token and the admin token
 * without the operator header are all 403 — no agent ever sees another workspace's rows through here.
 */
import type express from "express";
import { z } from "zod";
import { operatorHand } from "../ledger-routes.js";
import { validate } from "../validation.js";
import { act, forOperator } from "./for-operator.js";

const ActSchema = z.object({
  ref: z.string().min(3).max(200),
  action: z.string().min(1).max(60),
  note: z.string().max(1800).optional(),
});

const hand: express.RequestHandler = (req, res, next) => {
  if (operatorHand(req, res)) next();
};

export function mountForOperatorRoutes(api: express.Router): void {
  api.get("/company/for-operator", hand, (req, res) => {
    const out = forOperator();
    if (req.query.counts === "1") return res.json({ counts: out.counts });
    res.json(out);
  });
  api.post("/company/for-operator/act", hand, validate(ActSchema), (req, res) => {
    const r = act(req.body.ref, req.body.action, req.body.note ?? null);
    if (!r.ok) return res.status(r.status).json({ error: r.error });
    res.json({ ok: true, already: r.already, ref: r.ref, counts: forOperator().counts });
  });
}
