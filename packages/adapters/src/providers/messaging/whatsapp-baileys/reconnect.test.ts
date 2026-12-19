import { DisconnectReason } from "@whiskeysockets/baileys";
import { describe, expect, it } from "vitest";
import {
  classifyWhatsappDisconnect,
  extractDisconnectStatusCode,
  nextReconnectDelayMs,
} from "./reconnect.js";

describe("whatsapp-baileys reconnect", () => {
  it("extracts Boom-style status codes and classifies permanent vs recoverable disconnects", () => {
    const loggedOutErr = { output: { statusCode: DisconnectReason.loggedOut } };
    expect(extractDisconnectStatusCode(loggedOutErr)).toBe(401);
    expect(classifyWhatsappDisconnect(loggedOutErr).action).toBe("logged_out");

    const forbiddenErr = { output: { statusCode: DisconnectReason.forbidden } };
    expect(classifyWhatsappDisconnect(forbiddenErr).action).toBe("logged_out");

    const replacedErr = { output: { statusCode: DisconnectReason.connectionReplaced } };
    expect(classifyWhatsappDisconnect(replacedErr).action).toBe("replaced");

    const restartErr = { output: { statusCode: DisconnectReason.restartRequired } };
    expect(classifyWhatsappDisconnect(restartErr).action).toBe("reconnect");

    const networkErr = new Error("socket hang up");
    expect(classifyWhatsappDisconnect(networkErr)).toMatchObject({
      action: "reconnect",
      statusCode: null,
    });
  });

  it("uses fast post-pairing restart delay for 515 and exponential backoff with cap", () => {
    expect(nextReconnectDelayMs(0, DisconnectReason.restartRequired)).toBe(500);
    expect(nextReconnectDelayMs(0, 428, { baseDelayMs: 1_000, maxDelayMs: 10_000 })).toBe(1_000);
    expect(nextReconnectDelayMs(1, 428, { baseDelayMs: 1_000, maxDelayMs: 10_000 })).toBe(2_000);
    expect(nextReconnectDelayMs(4, 428, { baseDelayMs: 1_000, maxDelayMs: 10_000 })).toBe(10_000);
    expect(nextReconnectDelayMs(3, 428, { maxAttempts: 3 })).toBeNull();
  });
});
