import { ConsumeMessage } from "amqplib";
import {
  AListener,
  SportSettleSlipRowEvent,
  QueueNames,
} from "@betstan/common";
import { PendingBetUpdateKind } from "../../model/PendingBetUpdate";
import {
  applyBetEventWithRetry,
  applySettleSlipRow,
  parkPendingBetUpdate,
} from "../../service/betHistory";

class SettleSlipRowListener extends AListener<SportSettleSlipRowEvent> {
  serviceName: string = "bet_settle_slip_row";
  queue: QueueNames.SETTLE_SLIP_ROW = QueueNames.SETTLE_SLIP_ROW;

  async init() {
    await super.init();
    await this.channel.prefetch(1);
  }

  async onMessage(event: SportSettleSlipRowEvent, msg: ConsumeMessage) {
    const { data } = event;

    // Loads, applies and saves under optimistic-concurrency retry so a
    // concurrent moderation decision or a redelivered duplicate of this
    // same event can never be silently overwritten by a stale save.
    const bet = await applyBetEventWithRetry(
      data.slipId,
      applySettleSlipRow,
      event
    );

    if (!bet) {
      await parkPendingBetUpdate(PendingBetUpdateKind.SETTLE_SLIP_ROW, event);
    }

    this.channel.ack(msg);
  }
}

export default SettleSlipRowListener;
