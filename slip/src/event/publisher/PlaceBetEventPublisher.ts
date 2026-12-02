import { APublisher, SportPlaceBetEvent, QueueNames } from "@betstan/common";

class PlaceBetEventPublisher extends APublisher<SportPlaceBetEvent> {
  serviceName: string = "slip_place_bet";
  queue: QueueNames.SLIP_BET = QueueNames.SLIP_BET;
}

export default PlaceBetEventPublisher;
