import { ConsumeMessage } from "amqplib";
import {
  AListener,
  SportPlaceBetEvent,
  QueueNames,
} from "@betstan/common";
import { requestPendingBetUpdateReplay } from "../../service/PendingBetUpdateWorker";
import { upsertPlaceBet } from "../../service/betHistory";

class PlaceBetListener extends AListener<SportPlaceBetEvent> {
  serviceName: string = "bet_place_bet";
  queue: QueueNames.SLIP_BET = QueueNames.SLIP_BET;

  async init() {
    await super.init();
    await this.channel.prefetch(1);
  }

  async onMessage(event: SportPlaceBetEvent, msg: ConsumeMessage) {
    await upsertPlaceBet(event);
    await requestPendingBetUpdateReplay(event.data.slipId);

    this.channel.ack(msg);
  }
}

export default PlaceBetListener;
