import http from "http";
import { EventEmitter } from "events";
import { verifySlipReceipt } from "../SlipReceiptVerifier";

const originalUrl = process.env.SLIP_SERVICE_URL;
afterEach(() => {
  jest.restoreAllMocks();
  if (originalUrl === undefined) delete process.env.SLIP_SERVICE_URL;
  else process.env.SLIP_SERVICE_URL = originalUrl;
});

it.each([204, 409, 200, 503, 302, 0])("uses only the private digest contract (status %i)", async statusCode => {
  delete process.env.SLIP_SERVICE_URL;
  const hash = "1".repeat(64);
  const end = jest.fn();
  jest.spyOn(http, "request").mockImplementation(((url: URL, options: http.RequestOptions, respond: Function) => {
    expect(url.href).toBe("http://gaming-slip-srv:3000/internal/placement-receipts/verify");
    expect(options.method).toBe("POST");
    const request = Object.assign(new EventEmitter(), { end });
    end.mockImplementation(() => process.nextTick(() => statusCode
      ? respond({ statusCode, destroy: jest.fn() }) : request.emit("error", new Error("offline"))));
    return request;
  }) as unknown as typeof http.request);
  const result = verifySlipReceipt("slip-id", hash);
  if (statusCode === 204 || statusCode === 409) await expect(result).resolves.toBe(statusCode === 204);
  else await expect(result).rejects.toThrow();
  expect(end).toHaveBeenCalledWith(JSON.stringify({ slipId: "slip-id", fingerprint: hash }));
});
