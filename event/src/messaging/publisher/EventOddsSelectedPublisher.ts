import {
  APublisher,
  SportOddsSelectedEvent,
  QueueNames,
} from "@betstan/common";

class EventOddsSelectedPublisher extends APublisher<SportOddsSelectedEvent> {
  serviceName: string = "event_odds_selected";
  queue: QueueNames.EVENT_ODDS_SELECTED = QueueNames.EVENT_ODDS_SELECTED;
}

export default EventOddsSelectedPublisher;
