import {
  APublisher,
  SportLiveUpdateEvent,
  QueueNames,
} from "@betstan/common";

class LiveEventUpdatePublisher extends APublisher<SportLiveUpdateEvent> {
  serviceName: string = "gamemaster_live_event_update";
  queue: QueueNames.LIVE_EVENT_UPDATE = QueueNames.LIVE_EVENT_UPDATE;

  async init(): Promise<void> {
    await super.init();
  }

  async initConfirmChannel(): Promise<void> {
    await super.initConfirmChannel();
  }

  async publishWithConfirm(data: SportLiveUpdateEvent): Promise<void> {
    await super.publishWithConfirm(data);
  }
}

export default LiveEventUpdatePublisher;
