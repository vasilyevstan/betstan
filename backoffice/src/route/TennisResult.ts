import { Router } from "express";
import { EventStatus, messengerWrapper, parseTennisResultRequest } from "@betstan/common";
import { Event } from "../model/Event";
import { TennisReceipt } from "../model/TennisReceipt";
import { cashBackAuthorityWritable } from "../service/CashBackSourceService";
import { getBackofficePublicationService } from "../service/BackofficePublicationService";

export const TennisResult = Router();

TennisResult.post("/api/backoffice/result", async (req, res, next) => {
  if (req.body?.sport !== "TENNIS") return next();
  let command;
  try {
    if ("receivedAt" in req.body) throw new Error("Receipt time is server-owned");
    command = parseTennisResultRequest({ ...req.body, receivedAt: new Date().toISOString() });
  } catch {
    res.status(400).send({ message: "Invalid tennis result request" }); return;
  }
  const { eventId, requestId, sets, expectedRevision } = command;
  try {
    const stored = await Event.findOne({ eventId }).select("+tennisReceipts +cashBackHold +newEventPublicationPending");
    if (!stored) { res.status(404).send({ message: "Event not found" }); return; }
    const prior = stored.tennisReceipts?.[0];
    let history = await TennisReceipt.findById(requestId).lean();
    const available = stored.sport === "TENNIS" && stored.status === EventStatus.NO_RESULT &&
      !stored.newEventPublicationPending && !stored.cashBackHold && (!prior || ["STALE", "REJECTED"].includes(prior.disposition));
    if (!history && available) {
      history = await TennisReceipt.findOneAndUpdate({ _id: requestId }, {
        $setOnInsert: { request: command, __v: 0 },
      }, { upsert: true, new: true }).lean();
    }
    if (!history || history.request.eventId !== eventId || history.request.expectedRevision !== expectedRevision ||
        JSON.stringify(history.request.sets) !== JSON.stringify(sets)) {
      res.status(409).send({ message: "Conflicting request or unavailable tennis fixture" }); return;
    }
    if (history.decision) { res.send({ resultRequest: { ...history.request, ...history.decision } }); return; }
    let receipt = prior?.requestId === requestId ? prior : undefined;
    if (!receipt && available) {
      // Only replace the observed completed slot, never a later decision or
      // an in-flight command. Its immutable decision is already in history.
      const updated = await Event.findOneAndUpdate({
        eventId, sport: "TENNIS", status: EventStatus.NO_RESULT, newEventPublicationPending: { $ne: true },
        "tennisReceipts.requestId": prior ? prior.requestId : { $exists: false },
        "tennisReceipts.disposition": { $nin: ["PENDING", "ACCEPTED"] }, $and: [cashBackAuthorityWritable],
      }, { $set: { tennisReceipts: [{ ...history.request, disposition: "PENDING", publicationPending: true }] },
        $inc: { cashBackAuthorityRevision: 1 }, $currentDate: { cashBackAuthorityAt: true } }, { new: true }).select("+tennisReceipts");
      receipt = (updated ?? await Event.findOne({ eventId }).select("+tennisReceipts"))?.tennisReceipts?.find(r => r.requestId === requestId);
    }
    if (!receipt) { res.status(409).send({ message: "Tennis fixture is unavailable" }); return; }
    if (receipt.publicationPending) {
      await getBackofficePublicationService(messengerWrapper.connection).publishTennisNow(eventId, requestId);
    }
    const { publicationPending, ...resultRequest } = receipt;
    res.status(receipt.disposition === "PENDING" ? 202 : 200).send({ resultRequest });
  } catch (error) { next(error); }
});

TennisResult.get("/api/backoffice/result/:eventId/:requestId", async (req, res, next) => {
  try {
    const event = await Event.findOne({ eventId: req.params.eventId }).select("+tennisReceipts");
    const receipt = event?.tennisReceipts?.find(r => r.requestId === req.params.requestId);
    if (!receipt) {
      const history = await TennisReceipt.findOne({ _id: req.params.requestId, "request.eventId": req.params.eventId,
        decision: { $exists: true } }).lean();
      if (!history) { res.sendStatus(404); return; }
      res.send({ resultRequest: { ...history.request, ...history.decision } }); return;
    }
    const { publicationPending, ...resultRequest } = receipt;
    res.send({ resultRequest });
  } catch (error) { next(error); }
});
