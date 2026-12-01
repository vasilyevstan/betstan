import express from "express";
import mongoose from "mongoose";
import { json } from "body-parser";
import { currentUser, errorHandler } from "@betstan/common";
import { ShowSlip } from "./route/ShowSlip";
import cookieSession from "cookie-session";
import { DeleteSlipRow } from "./route/DeleteSlipRow";
import { CleanSlip } from "./route/CleanSlip";
import { PlaceBet } from "./route/PlaceBet";
import { MarketSelection } from "./route/MarketSelection";
import { PlacementReceipt } from "./route/PlacementReceipt";

const cors = require("cors");
const app = express();
export const runtimeHealth = { ready: false, brokerConnected: false };
app.get("/health", (_req, res) => {
  const ready = runtimeHealth.ready && runtimeHealth.brokerConnected
    && mongoose.connection.readyState === 1;
  res.set("Cache-Control", "no-store").status(ready ? 200 : 503)
    .send({ status: ready ? "green" : "red" });
});

app.use(cors());
app.use(json());
app.use(PlacementReceipt);
app.use(
  cookieSession({
    signed: false,
    secure: false,
    // secure: process.env.NODE_ENV !== "test",
  })
);
app.use(currentUser);

app.use(ShowSlip);
app.use(DeleteSlipRow);
app.use(CleanSlip);
app.use(PlaceBet);
app.use(MarketSelection);

app.use(errorHandler);

export { app };
