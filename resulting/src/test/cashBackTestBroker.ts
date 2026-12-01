/** Existing CI loopback service or one disposable, named local proof vhost.
 * Never point the transport actors at an application user/vhost. */
export function isolatedCashBackBroker(value?: string): value is string {
  return typeof value === "string" && (
    /^amqp:\/\/cashback_test:cashback_test@127\.0\.0\.1:\d+$/.test(value) ||
    /^amqp:\/\/(cashback_it_[a-f0-9]{32}):[a-f0-9]{48}@127\.0\.0\.1:\d+\/\1$/.test(value)
  );
}
