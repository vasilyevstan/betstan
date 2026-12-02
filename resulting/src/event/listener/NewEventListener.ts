import { QueueNames, SportNewEvent } from "@betstan/common";
import { registerTennisFixture } from "../../service/tennisAuthority";
import RetriableResultingListener from "./RetriableResultingListener";

export default class NewEventListener extends RetriableResultingListener<SportNewEvent> {
  serviceName = "resulting_new_event";
  queue = QueueNames.NEW_EVENT;
  protected readonly failureLogMessage = "Error recording fixture authority:";
  protected buildRetryDescriptor(event: SportNewEvent) {
    return { kind: "NEW_EVENT" as const, identity: event.data.id, listenerServiceName: this.serviceName, payload: event };
  }
  protected async handleEvent(event: SportNewEvent) { await registerTennisFixture(event); }
}
